"""Persistent priority reconciliation for enrolled local Orca tasks."""

from dataclasses import asdict, dataclass
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import uuid
from typing import Optional

from .store import Hold, private_file
from .supervised import private_directory


BLOCKED = {"rate_limited", "quota_exhausted", "unavailable", "authentication_required"}
HEALTH = BLOCKED | {"healthy", "unknown", "recovering"}
MAX_RESET_DELAY = 8 * 24 * 3600


@dataclass(frozen=True)
class Profile:
    id: str
    agent: str
    model: str
    effort: Optional[str]
    group: str


FAILBACK_MODES = {"never", "next_task", "safe_checkpoint"}


@dataclass(frozen=True)
class Task:
    key: str
    preset: str
    profiles: tuple
    cooldown: int = 120
    poll: int = 60
    enrollment: str = ""
    source_dispatch: Optional[str] = None
    failback: str = "safe_checkpoint"
    handoff_budget: int = -1  # -1 disables; enrollments opt into a budget.
    handoff_window: int = 3600


@dataclass(frozen=True)
class Observation:
    status: str
    reset: Optional[float] = None


@dataclass(frozen=True)
class View:
    status: str
    owner: Optional[str] = None
    last: Optional[str] = None
    profile: Optional[str] = None
    predecessor: Optional[str] = None
    checkpoint: Optional[str] = None
    safe: bool = False
    adopted: Optional[str] = None
    surface: Optional[str] = None
    # Periodic resumable snapshot fingerprint. Never a substitute for the
    # quiesced handoff checkpoint (`checkpoint` with `safe` true).
    snapshot: Optional[str] = None


def plan_route(profiles, observations, current_id, failback, dwell_ok):
    """Pure route decision. Returns (target_profile, kind) or (None, "keep").

    kind is "start" (no current owner), "failover" (best healthy is the
    current profile or a lower priority), or "failback" (a higher-priority
    profile recovered). Failback requires mode "safe_checkpoint" and elapsed
    dwell; "never"/"next_task" never switch mid-task. No side effects.
    """
    healthy = [p for p in profiles if observations.get(p.id) == "healthy"]
    if not healthy:
        return None, "keep"
    best = healthy[0]
    if current_id is None:
        return best, "start"
    if best.id == current_id:
        return None, "keep"
    order = [p.id for p in profiles]
    if order.index(best.id) > order.index(current_id):
        return best, "failover"
    if failback != "safe_checkpoint" or not dwell_ok:
        return None, "keep"
    return best, "failback"


def encoded(value):
    return json.dumps(value, sort_keys=True, allow_nan=False)


def effect_fingerprint(task, action, subject, source, checkpoint):
    """Digest of the exact effect arguments, without prompt text, output or credentials."""
    subject = asdict(subject) if isinstance(subject, Profile) else subject
    return hashlib.sha256(encoded([action, task.key, task.enrollment, subject, source, checkpoint])
                          .encode()).hexdigest()


class Journal:
    def __init__(self, directory):
        directory = Path(directory)
        directory.mkdir(mode=0o700, exist_ok=True)
        directory = private_directory(directory)
        self.lock = private_file(directory / "supervisor.lock")
        self.db = None
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            path = directory / "supervisor.sqlite3"
            os.close(private_file(path))
            self.db = sqlite3.connect(path, isolation_level=None)
            self.db.executescript("""
                PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS task (key TEXT PRIMARY KEY, state TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS health (key TEXT PRIMARY KEY, state TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS transition (
                    seq INTEGER PRIMARY KEY, task TEXT NOT NULL, at REAL NOT NULL, state TEXT NOT NULL
                );
            """)
        except BlockingIOError as exc:
            self.close()
            raise Hold("Another supervisor owns this ledger") from exc
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.db is not None:
            self.db.close()
            self.db = None
        if self.lock is not None:
            os.close(self.lock)
            self.lock = None

    def get(self, table, key):
        result = self.db.execute(f"SELECT state FROM {table} WHERE key=?", (key,)).fetchone()
        return json.loads(result[0]) if result else None

    def save(self, table, key, value, at=None):
        payload = encoded(value)
        self.db.execute("BEGIN IMMEDIATE")
        try:
            self.db.execute(f"INSERT OR REPLACE INTO {table} VALUES (?, ?)", (key, payload))
            if at is not None:
                self.db.execute("INSERT INTO transition(task, at, state) VALUES (?, ?, ?)", (key, at, payload))
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise


class Supervisor:
    def __init__(self, journal, adapter, clock):
        self.journal, self.adapter, self.clock = journal, adapter, clock

    def health(self, profile, poll, now):
        model_key = encoded(["profile", profile.group, profile.agent, profile.model, profile.effort])
        group_key = encoded(["group", profile.group])
        model = self.journal.get("health", model_key)
        group = self.journal.get("health", group_key)
        breaker = group and group["status"] == "quota_exhausted"
        if breaker and group["at"] <= now < group["due"]:
            return "quota_exhausted"
        if not breaker and model and (not group or model["at"] >= group["at"]) and model["at"] <= now < model["due"]:
            return model["status"]
        # Verify the scope with the same adapter configuration that observed exhaustion.
        checked = Profile(**group["anchor"]) if breaker else profile
        try:
            signal = self.adapter.probe(checked)
        except Hold:
            signal = Observation("unknown")
        status = signal.status if signal.status in HEALTH else "unknown"
        reset = signal.reset
        delay = poll
        if status in BLOCKED:
            if type(reset) in (int, float) and math.isfinite(reset) and now < reset <= now + MAX_RESET_DELAY:
                delay = max(poll, reset - now)
        elif status in {"unknown", "recovering"} and breaker:
            delay = min(900, max(poll, group["due"] - group["at"]) * 2)
        # Only quota exhaustion discovered by a scoped adapter applies to peers.
        if status == "quota_exhausted" or (breaker and status != "healthy"):
            self.journal.save("health", group_key, dict(status="quota_exhausted", at=now, due=now + delay,
                                                        anchor=asdict(checked)))
            return "quota_exhausted"
        if breaker:
            self.journal.save("health", group_key, dict(status="healthy", at=now))
        checked_key = encoded(["profile", checked.group, checked.agent, checked.model, checked.effort])
        self.journal.save("health", checked_key, dict(status=status, at=now, due=now + delay))
        if checked_key != model_key:
            return self.health(profile, poll, now)
        return status

    def selected_health(self, task, profile, now):
        key = encoded(["selected", task.enrollment, asdict(profile)])
        # Verified identical scopes share one observation across enrollments;
        # the per-enrollment copy remains for per-task report readback.
        scope = encoded(["selected-scope", profile.group, profile.agent, profile.model, profile.effort])
        for candidate in (scope, key):
            cached = self.journal.get("health", candidate)
            if cached and cached["at"] <= now < cached["due"]:
                return cached["status"]
        try:
            status = self.adapter.probe(profile).status
        except Hold:
            status = "unknown"
        entry = dict(status=status, at=now, due=now + task.poll)
        self.journal.save("health", scope, entry)
        self.journal.save("health", key, entry)
        return status

    def handoffs_in_window(self, task, now):
        # One handoff cycle = a stop intent plus its successor start intent.
        try:
            rows = self.journal.db.execute(
                "SELECT COUNT(DISTINCT json_extract(state, '$.pending.operation_id')) "
                "FROM transition WHERE task=? AND at>? "
                "AND json_extract(state, '$.pending.operation_id') IS NOT NULL "
                "AND (json_extract(state, '$.pending.action') = 'stop' "
                "OR (json_extract(state, '$.pending.action') = 'start' "
                "AND json_extract(state, '$.pending.source') IS NOT NULL))",
                (task.key, now - task.handoff_window)).fetchone()
            return (rows[0] or 0) // 2
        except Exception:
            return 0

    def reconcile(self, task):
        now = self.clock()
        if task.failback not in FAILBACK_MODES:
            raise Hold("The enrolled task has an unsupported failback policy")
        pin = json.loads(encoded(asdict(task)))
        if not task.source_dispatch:
            pin.pop("source_dispatch")  # Preserve existing schema 1 ledger pins.
        if task.failback == "safe_checkpoint":
            pin.pop("failback", None)  # Legacy pins predate the failback field.
        if task.handoff_budget == -1 and task.handoff_window == 3600:
            pin.pop("handoff_budget", None)  # Legacy pins predate the budget fields.
            pin.pop("handoff_window", None)
        state = self.journal.get("task", task.key) or {"pin": pin, "status": "idle"}
        if state["pin"] != pin:
            migrated = dict(state["pin"])
            for field in ("failback", "handoff_budget", "handoff_window"):
                if field not in migrated and field in pin:
                    migrated[field] = pin[field]
            if migrated == pin:
                state = dict(state, pin=pin)  # One-time migration for new fields.
                self.journal.save("task", task.key, state, now)
        if state["pin"] != pin:
            raise Hold("The enrolled task's preset or policy has changed")

        def record(**changes):
            updated = dict(state, **changes)
            if updated != state:
                self.journal.save("task", task.key, updated, self.clock())
            return {k: v for k, v in updated.items() if k != "pin"}

        def pending_info():
            active = state.get("pending") or {}
            created = active.get("created_at")
            return {"pending_since": created,
                    "pending_age_seconds": (now - created) if isinstance(created, (int, float)) else None,
                    "resolution": "operator_review" if state.get("refusal") else "awaiting_native_readback"}

        def unresolved(reason):
            # The intent stays journaled. Nothing here issues another effect to clear it.
            if state.get("refusal"):
                return record(status="failed", reason="native_refused", **pending_info())
            return record(status="handoff_in_progress", reason=reason, **pending_info())

        record()
        if state["status"] == "completed":
            return record()
        try:
            view = self.adapter.inspect(task)
        except Hold:
            return record(reason="native_ownership_unverified")
        pending = state.get("pending")
        if pending and pending.get("request_id"):
            receipt_key = pending["action"] + "_receipt"
            if not state.get(receipt_key):
                try:
                    receipt = self.adapter.recorded_receipt(pending["action"], pending["request_id"])
                except Hold:
                    receipt = None
                if receipt:
                    return record(**{receipt_key: receipt})
        def start_readback():
            receipt = state.get("start_receipt") or {}
            if receipt.get("dispatch"):
                return receipt
            return {**receipt, "dispatch": view.last, "state": "observed",
                    "source": "worker-show", "retry_of": view.predecessor}

        if view.status == "completed" and task.source_dispatch:
            if pending:
                expected = (state.get("start_receipt") or {}).get("dispatch")
                if (pending["action"] != "start" or view.last is None or view.owner is not None
                        or view.predecessor != pending["source"] or view.profile != pending["target"]
                        or not pending["checkpoint"] or view.adopted != pending["checkpoint"]
                        or (expected and expected != view.last)):
                    return record(status="handoff_in_progress", reason="native_effect_or_adoption_unverified")
            elif view.last != (state.get("last") or task.source_dispatch):
                return record(status="handoff_in_progress", reason="native_effect_or_adoption_unverified")
        if view.status == "completed":
            return record(status="completed", profile=None, owner=None, desired=None, last=view.last or state.get("last"),
                          adopted=view.adopted or state.get("adopted"), pending=None, reason=None, refusal=None,
                          **({"start_receipt": start_readback()} if pending and task.source_dispatch else {}))

        if pending:
            if pending["action"] == "stop":
                receipt = state.get("stop_receipt") or {}
                if task.source_dispatch and (receipt.get("dispatch") != pending["source"]
                                             or receipt.get("state") != "stopped"
                                             or receipt.get("process_action") != "closed_agent_terminal"
                                             or receipt.get("helpers_clear") is not True):
                    return unresolved("stop_receipt_unverified")
                if (view.status == "failed" and view.owner is None and view.last == pending["source"]
                        and view.safe and view.checkpoint == pending["checkpoint"]):
                    return record(status="paused", pending=None, profile=None, owner=None, last=view.last,
                                  fenced=pending, reason=None, refusal=None)
            elif (view.status == "dispatched" and view.owner and view.owner == view.last
                    and view.predecessor == pending["source"] and view.profile == pending["target"]):
                started = state.get("start_receipt") or {}
                if started.get("dispatch") and view.owner != started["dispatch"]:
                    return record(status="handoff_in_progress", reason="native_start_receipt_mismatch")
                if pending["checkpoint"] is None or view.adopted == pending["checkpoint"]:
                    return record(status="running", profile=view.profile, owner=view.owner, last=view.last, pending=None,
                                  changed_at=now, adopted=view.adopted, reason=None, refusal=None,
                                  **({"start_receipt": start_readback()} if task.source_dispatch else {}))
            return unresolved("native_effect_or_adoption_unverified")

        profiles = {profile.id: profile for profile in task.profiles}
        if task.source_dispatch:
            if not state.get("last") and (view.owner != task.source_dispatch or view.predecessor
                                          or view.profile != task.profiles[0].id):
                return record(status="paused", reason="enrolled_source_unverified")
            if view.status == "failed":
                fence = state.get("fenced") or {}
                if (fence.get("source") != view.last or not view.safe
                        or fence.get("checkpoint") != view.checkpoint):
                    return record(status="paused", reason="source_fence_unverified")
        if view.status == "pending" and not view.owner and not view.last:
            return record(status="idle", reason="native_task_not_ready")
        if view.status not in {"ready", "dispatched", "failed"} or (
                view.owner and (view.owner != view.last or view.profile not in profiles)):
            return record(status="failed", reason="native_ownership_unverified")
        if state.get("last") and view.last != state["last"]:
            return record(status="failed", reason="native_owner_changed_outside_supervisor")
        if (task.source_dispatch and view.owner and state.get("owner") == view.owner
                and state.get("profile") and view.profile != state["profile"]):
            return record(status="paused", reason="native_profile_changed")
        if not state.get("last") and view.predecessor:
            return record(status="failed", reason="previous_handoff_not_enrolled")

        changed = state.get("changed_at", now)
        dwell_ok = now - min(now, changed) >= task.cooldown
        current = None
        if task.source_dispatch:
            if view.profile not in profiles:
                return record(status="paused", reason="enrolled_source_unverified")
            # Probe every profile, including the active last-priority one.
            # Only fresh selected-profile observations can authorize a Bot transfer.
            observations = {p.id: self.selected_health(task, p, now) for p in task.profiles}
            if view.owner:
                current = observations[view.profile]
            if view.owner and current == "quota_exhausted":
                # Confirmed exhaustion authorizes moving to the best healthy
                # profile in either direction without waiting for dwell.
                healthy = [p for p in task.profiles
                           if p.id != view.profile and observations[p.id] == "healthy"]
                target = healthy[0] if healthy else None
                route_kind = "failover" if target else "keep"
            elif view.owner:
                target, route_kind = plan_route(task.profiles, observations, view.profile,
                                                task.failback, dwell_ok)
            else:
                target, route_kind = plan_route(task.profiles, observations, None,
                                                task.failback, dwell_ok)
        else:
            observations = {profile.id: self.health(profile, task.poll, now) for profile in task.profiles}
            # A later observation in this cycle can open a breaker for earlier profiles.
            for profile in task.profiles:
                group = self.journal.get("health", encoded(["group", profile.group]))
                if group and group["status"] == "quota_exhausted" and group["at"] <= now < group["due"]:
                    observations[profile.id] = "quota_exhausted"
            target, route_kind = plan_route(task.profiles, observations,
                                            view.profile if view.owner else None,
                                            task.failback, dwell_ok)
            if view.owner and observations[view.profile] in BLOCKED and target is None:
                route_kind = "keep"
            if view.owner and observations[view.profile] in BLOCKED:
                # A blocked owner leaves for the best healthy profile directly.
                healthy = [p for p in task.profiles if observations[p.id] == "healthy"]
                target = healthy[0] if healthy else None
                route_kind = "failover" if target else "keep"
        desired = target.id if target else None

        if task.source_dispatch and view.owner and current != "quota_exhausted" and route_kind != "failback":
            standby = next((p.id for p in task.profiles
                            if p.id != view.profile and observations[p.id] == "healthy"), None)
            return record(status="running", profile=view.profile, owner=view.owner, last=view.last,
                          desired=None, standby=standby, changed_at=changed,
                          reason=None if current == "healthy" else "source_quota_unverified")

        if view.owner:
            unavailable = observations[view.profile] in BLOCKED
            if task.source_dispatch:
                unavailable = current == "quota_exhausted" or route_kind == "failback"
                if target is None and current == "quota_exhausted":
                    return record(status="paused", owner=view.owner, profile=view.profile, last=view.last,
                                  desired=None, reason="no_eligible_profile")
            if not unavailable and route_kind != "failback":
                return record(status="running", profile=view.profile, owner=view.owner, last=view.last, desired=desired,
                              changed_at=changed, reason=None)
            if not view.safe or not view.checkpoint:
                return record(status="waiting_for_checkpoint", profile=view.profile, owner=view.owner, last=view.last,
                              desired=desired, changed_at=changed, reason="safe_checkpoint_unverified")
            action = "stop"
        else:
            if view.status == "failed" and (not view.last or not view.safe or not view.checkpoint):
                return record(status="paused", owner=None, profile=None, last=view.last, desired=desired,
                              reason="source_exit_or_checkpoint_unverified")
            if view.status == "ready" and view.last:
                return record(status="failed", desired=desired, reason="unexpected_dispatch_history")
            if target is None:
                return record(status="paused", profile=None, owner=None, last=view.last, desired=None,
                              reason="no_eligible_profile")
            if not task.source_dispatch and self.health(target, task.poll, self.clock()) != "healthy":
                return record(status="paused", profile=None, owner=None, last=view.last, desired=None,
                              reason="target_health_changed")
            action = "start"

        if target is not None:
            try:
                self.adapter.preflight(task)
            except Hold:
                return record(status="waiting_for_checkpoint" if view.owner else "paused",
                              owner=view.owner, last=view.last, profile=view.profile if view.owner else None,
                              desired=desired, reason="native_coordinator_unavailable")
            if task.source_dispatch:
                try:
                    fresh_target = self.adapter.probe(target).status
                    fresh_current = (self.adapter.probe(profiles[view.profile]).status
                                     if view.owner else None)
                    if fresh_target != "healthy" or (
                            view.owner and route_kind != "failback"
                            and fresh_current != "quota_exhausted"):
                        raise Hold("Health changed before transition")
                except Hold:
                    return record(status="paused", owner=view.owner, last=view.last, profile=view.profile,
                                  desired=desired, reason="fresh_quota_unverified")
        if task.handoff_budget >= 0 and self.handoffs_in_window(task, now) >= task.handoff_budget:
            return record(status="paused", owner=view.owner, last=view.last,
                          profile=view.profile if view.owner else None, desired=desired,
                          reason="handoff_budget_exhausted")
        intent = dict(action=action, source=view.last, checkpoint=view.checkpoint, target=desired,
                      operation_id=str(uuid.uuid4()), created_at=now, route_kind=route_kind, host="local",
                      fingerprint=effect_fingerprint(task, action, view.owner if action == "stop" else target,
                                                     view.last, view.checkpoint))
        transition = dict(status="handoff_in_progress", owner=view.owner, last=view.last, desired=desired,
                          pending=intent, reason=None, refusal=None)
        receipt_key = action + "_receipt"
        transition.update({receipt_key: None, "effect_error": None})
        # The intent and its argument fingerprint are durable before the effect is attempted.
        result = record(**transition)
        try:
            if action == "stop":
                receipt = self.adapter.stop(task, view.owner, view.checkpoint)
            else:
                receipt = self.adapter.start(task, target, view.last, view.checkpoint)
            if receipt:
                transition[receipt_key] = receipt
                if native_id := receipt.get("request_id"):
                    transition["pending"] = dict(intent, request_id=native_id)
                result = record(**transition)
        except Hold as error:
            # The effect may already have reached Orca. Only readback can clear this intent.
            if native_id := getattr(error, "request_id", None):
                transition["pending"] = dict(intent, request_id=native_id)
            refusal = getattr(error, "code", None)
            result = record(**dict(transition, effect_error=str(error), refusal=refusal))
        return result
