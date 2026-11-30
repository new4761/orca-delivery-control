"""Persistent priority reconciliation for enrolled local Orca tasks."""

from dataclasses import asdict, dataclass
import fcntl
import json
import math
import os
from pathlib import Path
import sqlite3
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


@dataclass(frozen=True)
class Task:
    key: str
    preset: str
    profiles: tuple
    cooldown: int = 120
    poll: int = 60
    enrollment: str = ""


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


def encoded(value):
    return json.dumps(value, sort_keys=True, allow_nan=False)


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

    def reconcile(self, task):
        now = self.clock()
        pin = json.loads(encoded(asdict(task)))
        state = self.journal.get("task", task.key) or {"pin": pin, "status": "idle"}
        if state["pin"] != pin:
            raise Hold("The enrolled task's preset or policy has changed")

        def record(**changes):
            updated = dict(state, **changes)
            if updated != state:
                self.journal.save("task", task.key, updated, now)
            return {k: v for k, v in updated.items() if k != "pin"}

        record()
        if state["status"] == "completed":
            return record()
        try:
            view = self.adapter.inspect(task)
        except Hold:
            return record(reason="native_ownership_unverified")
        if view.status == "completed":
            return record(status="completed", profile=None, owner=None, desired=None, pending=None, reason=None)

        pending = state.get("pending")
        if pending:
            if pending["action"] == "stop":
                if (view.status == "failed" and view.owner is None and view.last == pending["source"]
                        and view.safe and view.checkpoint == pending["checkpoint"]):
                    return record(status="paused", pending=None, profile=None, owner=None, last=view.last, reason=None)
            elif (view.status == "dispatched" and view.owner and view.owner == view.last
                    and view.predecessor == pending["source"] and view.profile == pending["target"]):
                if pending["checkpoint"] is None or view.adopted == pending["checkpoint"]:
                    return record(status="running", profile=view.profile, owner=view.owner, last=view.last, pending=None,
                                  changed_at=now, reason=None)
            return record(status="handoff_in_progress", reason="native_effect_or_adoption_unverified")

        profiles = {profile.id: profile for profile in task.profiles}
        if view.status == "pending" and not view.owner and not view.last:
            return record(status="idle", reason="native_task_not_ready")
        if view.status not in {"ready", "dispatched", "failed"} or (
                view.owner and (view.owner != view.last or view.profile not in profiles)):
            return record(status="failed", reason="native_ownership_unverified")
        if state.get("last") and view.last != state["last"]:
            return record(status="failed", reason="native_owner_changed_outside_supervisor")
        if not state.get("last") and view.predecessor:
            return record(status="failed", reason="previous_handoff_not_enrolled")

        observations = {profile.id: self.health(profile, task.poll, now) for profile in task.profiles}
        # A later observation in this cycle can open a breaker for earlier profiles.
        for profile in task.profiles:
            group = self.journal.get("health", encoded(["group", profile.group]))
            if group and group["status"] == "quota_exhausted" and group["at"] <= now < group["due"]:
                observations[profile.id] = "quota_exhausted"
        target = next((profile for profile in task.profiles if observations[profile.id] == "healthy"), None)
        desired = target.id if target else None

        if view.owner:
            rank = list(profiles).index(view.profile)
            higher = target and list(profiles).index(target.id) < rank
            unavailable = observations[view.profile] in BLOCKED
            changed = state.get("changed_at", now)
            if not unavailable and (not higher or now - min(now, changed) < task.cooldown):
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
            if self.health(target, task.poll, self.clock()) != "healthy":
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
        intent = dict(action=action, source=view.last, checkpoint=view.checkpoint, target=desired)
        result = record(status="handoff_in_progress", owner=view.owner, last=view.last, desired=desired,
                        pending=intent, reason=None)
        try:
            if action == "stop":
                self.adapter.stop(task, view.owner, view.checkpoint)
            else:
                self.adapter.start(task, target, view.last, view.checkpoint)
        except Hold:
            # The effect may already have reached Orca. Only readback can clear this intent.
            pass
        return result
