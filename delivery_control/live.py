"""Opt-in, local subscription runner for checkpointed text tasks."""

import contextlib
import json
import os
import subprocess
import tempfile
import time

from . import muse, orca_source
from .policy import canonical, digest
from .stdio import connect
from .store import Hold, Store


MODELS = {"codex": "gpt-6.1-terra", "muse": "muse-spark-1.3"}
WINDOWS = {300: "five_hour", 10080: "weekly"}


def subscription_env():
    env = os.environ.copy()
    for key in ("OPENAI_API_KEY", "CODEX_API_KEY", "META_API_KEY", "MUSE_API_KEY"):
        env.pop(key, None)
    return env


def codex_rpc(cwd):
    """Read the installed Codex protocol without starting a model turn."""
    command = ["codex", "app-server", "--stdio"]
    with connect(command, cwd, subscription_env(), 12) as rpc:
        rpc.call("initialize", {"clientInfo": {"name": "delivery_control", "version": "0.1.0"}})
        rpc.notify("initialized")
        account = rpc.call("account/read", {"refreshToken": False}).get("account") or {}
        if account.get("type") != "chatgpt":
            return {}
        return rpc.call("account/rateLimits/read")


def quota_decision(windows, allowed, policy, now):
    observed = {}
    for row in windows:
        duration, percent, reset = (row.get(key) for key in ("minutes", "used", "reset"))
        name = WINDOWS.get(duration)
        if (name is None or name in observed or type(percent) is not int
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


def tracked_muse_quota(pool, policy, now):
    updated = pool.get("updatedAt")
    if (pool.get("status") != "ok" or type(updated) is not int
            or not 0 <= now - updated / 1000 <= 300
            or (pool.get("usageMetadata") or {}).get("source") != "cli"):
        return {"status": "hold", "reason": "unknown_quota"}
    windows = []
    for key, minutes in (("session", 300), ("weekly", 10080)):
        row = pool.get(key)
        if not isinstance(row, dict) or row.get("windowMinutes") != minutes:
            continue
        reset = row.get("resetsAt")
        windows.append({"minutes": minutes, "used": row.get("usedPercent"),
                        "reset": reset // 1000 if type(reset) is int else None})
    # A partial snapshot can establish exhaustion but not included capacity.
    return quota_decision(windows, len(windows) == len(WINDOWS), policy, now)


def muse_turn_quota(usage, policy, now):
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
    if decision["status"] != "hold":
        return dict(decision, source="muse_protocol", observed_at=observed / 1000)
    return None


def observe(provider, cwd, policy):
    try:
        if provider == "codex":
            return dict(codex_quota(codex_rpc(cwd), policy, time.time()), source="codex_app_server")
        raw = subprocess.run(["orca", "account", "list", "--json"], env=subscription_env(),
                             capture_output=True, text=True, timeout=12, check=True)
        pools = json.loads(raw.stdout)["result"]["rateLimits"]
        return dict(tracked_muse_quota(pools["muse"], policy, time.time()), source="orca_account_tracker")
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
                   "-c", 'model_reasoning_effort="high"', "--sandbox", "read-only",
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


def decide_route(current, reason, quota):
    """Recheck priority at a safe boundary. A wait never opens another session."""
    if current == "muse" and reason in ("context_exhausted", "safe_boundary"):
        if quota("codex")["status"] == "ready":
            return "codex"
        return "muse" if quota("muse")["status"] == "ready" else None
    status = quota(current)["status"]
    if status == "ready" and reason != "quota_denied":
        return current
    if status == "failover":
        alternate = "muse" if current == "codex" else "codex"
        return alternate if quota(alternate)["status"] == "ready" else None
    return None


def run(directory, task, checkpoint, policy, current, reason, *, source_dispatch=None):
    """Own a new text turn or resume after an explicit stopped-source boundary."""
    if not valid_text(task) or not valid_text(checkpoint):
        raise Hold("Task and checkpoint must each be nonempty and at most 16 KB")
    binding = [task, checkpoint, policy, current, reason]
    if source_dispatch is not None:
        binding.append(source_dispatch)
    key = digest(binding)
    source_provider = current
    with contextlib.closing(Store(directory)) as state, tempfile.TemporaryDirectory() as cwd:
        state.db.execute("CREATE TABLE IF NOT EXISTS live_run (key TEXT PRIMARY KEY, result TEXT NOT NULL)")
        prior = state.one("SELECT * FROM live_run")
        if prior:
            if prior["key"] != key:
                raise Hold("This state directory belongs to a different checkpoint")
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
            source = observations.get(current, {})
            resets = [value for value in (source.get("recheck_at"), retry_at) if value is not None]
            reset = max(resets, default=None)
            return save({"status": "waiting", "quota": observations, "attempts": attempts,
                         "from_provider": current, "reason": reason, "retry_at": reset})

        blocked = set(attempts)
        if reason == "quota_denied" and retry_at is not None and time.time() >= retry_at:
            if quota(current)["status"] == "ready":
                reason = "quota_reset"
                blocked.discard(current)
                retry_at = None
        selected = decide_route(current, reason, quota)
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
                measured = muse_turn_quota(result.get("usage"), policy, time.time())
                if measured:
                    observations[current] = measured
            waiting()  # Recover this known stop even if the next quota check is interrupted.
            selected = decide_route(current, reason, quota)
            if selected is None:
                break
        return waiting()
