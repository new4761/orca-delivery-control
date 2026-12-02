"""Opt-in, local subscription runner for checkpointed text tasks."""

import contextlib
import json
import os
import subprocess
import tempfile
import time

from . import __version__, muse, orca_source
from .policy import canonical, digest, finite
from .stdio import connect
from .store import Hold, Store


MODELS = {"codex": "gpt-6.1-terra", "muse": "muse-spark-1.3"}
WINDOWS = {300: "five_hour", 10080: "weekly"}
CODEX_ROUTE = ("-c", 'model_provider="openai"')
CODEX_EFFORT = "high"


def subscription_env():
    env = os.environ.copy()
    for key in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "META_API_KEY", "MUSE_API_KEY", "MODEL_API_KEY"):
        env.pop(key, None)
    return env


def codex_observation(cwd, policy, model=None, effort=None):
    """Verify included capacity and the requested model without starting a model turn."""
    model = MODELS["codex"] if model is None else model
    effort = CODEX_EFFORT if effort is None else effort
    command = ["codex", "app-server", "--stdio", *CODEX_ROUTE]
    with connect(command, cwd, subscription_env(), 12) as rpc:
        rpc.call("initialize", {"clientInfo": {"name": "delivery_control", "version": __version__}})
        rpc.notify("initialized")
        account = rpc.call("account/read", {"refreshToken": False}).get("account") or {}
        if account.get("type") != "chatgpt":
            return {"status": "hold", "reason": "subscription_unverified"}
        decision = codex_quota(rpc.call("account/rateLimits/read"), policy, time.time())
        if decision["status"] != "ready":
            return decision
        cursor, seen = None, set()
        while True:
            page = rpc.call("model/list", {"limit": 100, "includeHidden": False,
                                           **({"cursor": cursor} if cursor else {})})
            for entry in page["data"]:
                if (entry.get("model") == model and entry.get("hidden") is False
                        and any(e.get("reasoningEffort") == effort
                                for e in entry["supportedReasoningEfforts"])):
                    return decision
            cursor = page.get("nextCursor")
            if not cursor or cursor in seen:
                break
            seen.add(cursor)
        return dict(decision, status="hold", reason="model_or_effort_unverified")


def quota_decision(windows, allowed, policy, now):
    observed = {}
    for row in windows:
        duration, percent, reset = (row.get(key) for key in ("minutes", "used", "reset"))
        name = WINDOWS.get(duration)
        if (name is None or name in observed or not finite(percent)
                or percent < 0 or type(reset) is not int or reset <= now):
            return {"status": "hold", "reason": "unknown_quota"}
        observed[name] = {"used_percent": percent, "reset_at": reset}
    exhausted = [name for name in ("weekly", "five_hour")
                 if observed.get(name, {}).get("used_percent", 0) >= 100]
    if exhausted:
        # If both are exhausted, a five-hour reset cannot restore weekly allowance.
        controlling = exhausted[0]
        return {"status": policy[controlling], "reason": controlling, "exhausted": exhausted,
                "windows": observed, "recheck_at": observed[controlling]["reset_at"]}
    if allowed is True and observed:
        return {"status": "ready", "windows": observed}
    return {"status": "hold", "reason": "unknown_quota", "windows": observed}


def codex_quota(body, policy, now):
    # Only the base Codex bucket belongs to the standard worker model here.
    buckets = body.get("rateLimitsByLimitId")
    bucket = buckets.get("codex") if isinstance(buckets, dict) else body.get("rateLimits")
    if (not isinstance(bucket, dict) or bucket.get("limitId") != "codex"
            or bucket.get("spendControlReached") is True
            or bucket.get("rateLimitReachedType") not in (None, "rate_limit_reached")):
        return {"status": "hold", "reason": "unknown_or_spend_control"}
    windows = [{"minutes": row.get("windowDurationMins"), "used": row.get("usedPercent"),
                "reset": row.get("resetsAt")}
               for row in (bucket.get("primary"), bucket.get("secondary")) if isinstance(row, dict)]
    allowed = body.get("ordinaryUsageAllowed") if bucket.get("rateLimitReachedType") is None else False
    return quota_decision(windows, allowed, policy, now)


def muse_cli_quota(payload, policy, now):
    if (not isinstance(payload, dict) or type(payload.get("schemaVersion")) is not int
            or payload["schemaVersion"] != 1 or "allowance" not in payload):
        return {"status": "hold", "reason": "quota_read_unavailable"}
    allowance = payload["allowance"]
    if allowance is None and payload.get("reason") == "server_sent_no_usage":
        return {"status": "hold", "reason": "server_sent_no_usage"}
    if not isinstance(allowance, dict) or payload.get("reason") is not None:
        return {"status": "hold", "reason": "unknown_quota"}
    updated = allowance.get("asOfMs")
    if type(updated) is not int or not 0 <= now - updated / 1000 <= 300:
        return {"status": "hold", "reason": "unknown_quota"}
    windows = []
    for key, minutes in (("window", 300), ("weekly", 10080)):
        row = allowance.get(key)
        if row is None:
            continue
        # Schema v1 identifies the windows by name and may omit the duration.
        if not isinstance(row, dict) or row.get("windowDurationMins", minutes) != minutes:
            return {"status": "hold", "reason": "unknown_quota"}
        reset, used = row.get("resetsAtMs"), row.get("usedPercent")
        # Muse can report usage above 100% after a turn crosses the allowance.
        if type(reset) is not int or reset <= now * 1000 or not finite(used) or used < 0:
            return {"status": "hold", "reason": "unknown_quota"}
        windows.append({"minutes": minutes, "used": used, "reset": (reset + 999) // 1000})
    # A partial snapshot can establish exhaustion but not included capacity.
    return quota_decision(windows, len(windows) == len(WINDOWS), policy, now)


def muse_turn_quota(usage, denied_reset, policy, now):
    if not isinstance(usage, dict):
        return None
    observed = usage.get("observedAtMs")
    if type(observed) is not int or not 0 <= now - observed / 1000 <= 300:
        return None
    windows = []
    for key in ("window", "weekly"):
        window = usage.get(key)
        if not isinstance(window, dict):
            continue
        reset = window.get("resetsAtMs")
        duration = 10080 if key == "weekly" else window.get("windowDurationMins")
        windows.append({"minutes": duration, "used": window.get("usedPercent"),
                        "reset": (reset + 999) // 1000 if type(reset) is int else None})
    # A terminal quota denial cannot become ready from a concurrent usage snapshot.
    decision = quota_decision(windows, False, policy, now)
    # usage/read may return an earlier observation. Tie it to the terminal reset.
    if any(decision["windows"][name]["reset_at"] == denied_reset for name in decision.get("exhausted", [])):
        return dict(decision, source="muse_protocol", observed_at=observed / 1000)
    return None


def observe(provider, cwd, policy):
    try:
        if provider == "codex":
            return dict(codex_observation(cwd, policy), source="codex_app_server")
        payload = muse.read_allowance(cwd, subscription_env())
        return dict(muse_cli_quota(payload, policy, time.time()), source="muse_cli")
    except (OSError, ValueError, TimeoutError, Hold, subprocess.SubprocessError, KeyError, TypeError,
            AttributeError):
        return {"status": "hold", "reason": "quota_read_unavailable"}


def decode_codex_turn(events, returncode):
    failures = [event.get("error", {}).get("codexErrorInfo") for event in events
                if event.get("type") == "turn.failed"]
    if failures == ["contextWindowExceeded"]:
        return {"status": "context_exhausted"}
    if failures == ["usageLimitExceeded"]:
        return {"status": "quota_denied"}
    answers = [event["item"].get("text") for event in events
               if event.get("type") == "item.completed"
               and event.get("item", {}).get("type") == "agent_message"]
    completed = sum(event.get("type") == "turn.completed" for event in events) == 1
    if returncode == 0 and completed and not failures and answers and valid_text(answers[-1]):
        return {"status": "completed", "text": answers[-1]}
    return {"status": "unverified"}


def turn(provider, cwd, prompt):
    try:
        if provider == "muse":
            return muse.run_turn(cwd, prompt, MODELS[provider], subscription_env(), valid_text)
        command = ["codex", "-a", "never", "exec", "--model", MODELS[provider],
                   *CODEX_ROUTE, "-c", f'model_reasoning_effort="{CODEX_EFFORT}"', "--sandbox", "read-only",
                   "--ignore-user-config", "--skip-git-repo-check", "--ephemeral", "--json", "-"]
        result = subprocess.run(command, input=prompt,
                                cwd=cwd, env=subscription_env(), capture_output=True,
                                encoding="utf-8", errors="replace", timeout=90)
        events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
        if not all(isinstance(event, dict) for event in events):
            return {"status": "unverified"}
        return decode_codex_turn(events, result.returncode)
    except (OSError, ValueError, AttributeError, TypeError, KeyError, Hold, subprocess.TimeoutExpired):
        return {"status": "unverified"}


def valid_text(value):
    return isinstance(value, str) and bool(value.strip()) and len(value.encode("utf-8")) <= 16000


def decide_route(current, reason, quota, *, single_worker=False):
    """Recheck priority at a safe boundary. A wait never opens another session."""
    if single_worker:
        if reason == "context_exhausted":
            return None
        observed = quota(current)
        return current if observed["status"] == "ready" and reason != "quota_denied" else None
    alternate = "muse" if current == "codex" else "codex"
    if reason == "context_exhausted":
        return alternate if quota(alternate)["status"] == "ready" else None
    if current == "muse" and reason == "safe_boundary":
        if quota("codex")["status"] == "ready":
            return "codex"
        if quota("muse")["status"] == "ready":
            return "muse"
        return None
    status = quota(current)["status"]
    if status == "ready" and reason != "quota_denied":
        return current
    if status == "failover":
        return alternate if quota(alternate)["status"] == "ready" else None
    return None


def muse_allowance_missing(observation):
    return observation == {"status": "hold", "reason": "server_sent_no_usage", "source": "muse_cli"}


def watch(run_once, seconds):
    """Recheck a documented quota wait within a caller-supplied time limit."""
    deadline = time.monotonic() + seconds
    result = run_once()
    while result["status"] == "waiting" and time.monotonic() < deadline:
        reset = result.get("retry_at")
        if reset is None:
            break
        now = time.time()
        quota = result["quota"].get(result["from_provider"], {})
        if not result.get("single_worker") and quota.get("status") == "failover" and reset > now:
            due = min(reset, now + 60)  # The destination may become ready before the source resets.
        else:
            due = reset if reset > now else now + 60
        while True:
            remaining = min(due - time.time(), deadline - time.monotonic())
            if remaining <= 0:
                break
            time.sleep(min(remaining, 60))
        if time.monotonic() >= deadline:
            break
        result = run_once()
    return result


def input_binding(state, task, checkpoint, policy, current, reason, source_dispatch):
    state.db.execute("CREATE TABLE IF NOT EXISTS live_input (key TEXT PRIMARY KEY, binding TEXT NOT NULL)")
    saved = state.one("SELECT * FROM live_input")
    if task is None:
        if saved is None:
            raise Hold("No saved checkpoint. Start or resume with the original task and checkpoint files")
        binding = json.loads(saved["binding"])
    else:
        if not valid_text(task) or not valid_text(checkpoint):
            raise Hold("Task and checkpoint must each be nonempty and at most 16 KB")
        binding = [task, checkpoint, policy, current, reason]
        if source_dispatch is not None:
            binding.append(source_dispatch)
    key = digest(binding)
    if saved is not None and (saved["key"] != key or saved["binding"] != canonical(binding)):
        raise Hold("This state directory belongs to a different checkpoint or its saved input changed")
    return key, binding


def run(directory, task=None, checkpoint=None, policy=None, current=None, reason=None, *, source_dispatch=None):
    """Advance an isolated text turn using the supplied or previously saved input."""
    with contextlib.closing(Store(directory)) as state, tempfile.TemporaryDirectory() as cwd:
        state.db.execute("CREATE TABLE IF NOT EXISTS live_run (key TEXT PRIMARY KEY, result TEXT NOT NULL)")
        key, binding = input_binding(state, task, checkpoint, policy, current, reason, source_dispatch)
        task, checkpoint, policy, current, reason = binding[:5]
        source_dispatch = binding[5] if len(binding) == 6 else None
        source_provider = current
        single_worker = policy.get("single_worker") is True
        muse_probe = current == "muse" and reason == "start" and policy.get("probe_muse") is True
        prior = state.one("SELECT * FROM live_run")
        if prior and prior["key"] != key:
            raise Hold("This state directory belongs to a different checkpoint")
        state.db.execute("INSERT OR IGNORE INTO live_input VALUES (?,?)", (key, canonical(binding)))
        if prior:
            result = json.loads(prior["result"])
            if result["status"] != "waiting":
                return result
            current, reason = result["from_provider"], result["reason"]
            attempts = result["attempts"]
            failures = result.get("failures", [])
            retry_at = result.get("retry_at")
        else:
            attempts = []
            failures = []
            retry_at = None

        def save(result):
            result["failures"] = failures
            if single_worker:
                result["single_worker"] = True
            state.db.execute("INSERT INTO live_run VALUES (?,?) ON CONFLICT(key) DO UPDATE SET result=excluded.result",
                             (key, canonical(result)))
            return result

        observations = {}
        previous_quotas = result.get("quota", {}) if prior else {}

        def quota(provider):
            if provider not in observations:
                observed = observe(provider, cwd, policy)
                now = time.time()
                previous_quota = previous_quotas.get(provider, {})
                if (provider == current and reason == "quota_denied" and observed["status"] == "hold"
                        and previous_quota.get("source") == "muse_protocol"
                        and 0 <= now - previous_quota["observed_at"] <= 300
                        and now < previous_quota["recheck_at"]):
                    observed = previous_quota
                observations[provider] = observed
            return observations[provider]

        def waiting():
            waiting_on = current
            if not single_worker and reason == "context_exhausted":
                waiting_on = "muse" if current == "codex" else "codex"
            quota_reset = observations.get(waiting_on, {}).get("recheck_at")
            resets = [value for value in (quota_reset, retry_at) if value is not None]
            reset = max(resets, default=None)
            return save({"status": "waiting", "quota": observations, "attempts": attempts,
                         "from_provider": current, "reason": reason, "retry_at": reset})

        blocked = set(attempts)
        probe_retry = False
        if reason == "quota_denied" and retry_at is not None and time.time() >= retry_at:
            observed = quota(current)
            probe_retry = (muse_probe and current == "muse" and attempts == ["muse"]
                           and failures[-1:] == [{"provider": "muse", "reason": "quota_denied"}]
                           and muse_allowance_missing(observed))
            if observed["status"] == "ready" or probe_retry:
                reason = "quota_reset"
                blocked.discard(current)
                retry_at = None
        selected = decide_route(current, reason, quota, single_worker=single_worker)
        if probe_retry or (muse_probe and reason == "start" and not attempts
                           and muse_allowance_missing(observations.get(current))):
            selected = "muse"
        if selected is None:
            return waiting()
        prompt = ("Continue the following read-only text task from the supplied checkpoint. "
                  "Return the remaining result in text. Do not run tools or perform external actions.\n"
                  + canonical({"task": task, "checkpoint": checkpoint}))
        while selected not in blocked:
            if source_dispatch is not None:
                orca_source.verify(source_dispatch, source_provider)
            blocked.add(selected)
            attempts.append(selected)
            save({"status": "needs_reconciliation", "attempts": attempts})
            result = turn(selected, cwd, prompt)
            if result["status"] == "completed":
                return save(dict(result, provider=selected, model=MODELS[selected], attempts=attempts))
            if result["status"] not in ("context_exhausted", "quota_denied"):
                return save({"status": "needs_reconciliation", "attempts": attempts})
            failures.append({"provider": selected, "reason": result["status"]})
            observations.clear()
            current, reason = selected, result["status"]
            retry_at = result.get("retry_at")
            if current == "muse" and reason == "quota_denied":
                measured = muse_turn_quota(result.get("usage"), retry_at, policy, time.time())
                if measured:
                    observations[current] = measured
            waiting()  # Recover this known stop even if the next quota check is interrupted.
            selected = decide_route(current, reason, quota, single_worker=single_worker)
            if selected is None:
                break
        return waiting()
