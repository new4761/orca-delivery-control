"""Named, immutable fixture presets and durable logical-session assignments.

A session is a controller task (goal/slice/role/assignee/worktree), not an
Orca chat ID. A new provider context does not change its identity.
"""
import json
import re

from .policy import bind_fixture, canonical, digest, validate
from .store import Hold

DEFAULT_PRESET = "fixture-default"
PIN_KEYS = ("preset_id", "version", "policy_revision", "policy_hash")


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def pin(row):
    return {key: row[key] for key in PIN_KEYS} if row else None


def resolve(conn, task_id):
    """Read the exact immutable policy, or fail closed. Never use a pointer."""
    rows = conn.execute(
        "SELECT b.preset_id,b.version,b.policy_hash,v.policy_revision,p.name,p.archived,"
        " p.latest_version,s.body,s.hash,s.approved_at FROM session_binding b"
        " JOIN preset p ON p.id=b.preset_id"
        " JOIN preset_version v ON v.preset_id=b.preset_id AND v.version=b.version"
        " JOIN policy s ON s.revision=v.policy_revision WHERE b.task_id=?", (task_id,)
    ).fetchall()
    require(len(rows) == 1, "Missing or ambiguous session preset binding")
    record = dict(rows[0])
    require(not record["archived"] and record["approved_at"] is not None
            and record["version"] <= record["latest_version"],
            "Deleted or unapproved session preset")
    try:
        body = json.loads(record["body"])
        validate(body, require_mappings=True)
        require(body["revision"] == record["policy_revision"] and canonical(body) == record["body"]
                and digest(body) == record["hash"] == record["policy_hash"]
                and bind_fixture(body) == body, "Stale or corrupted session preset binding")
    except (ValueError, TypeError, KeyError) as exc:
        raise Hold("Invalid session preset policy") from exc
    record["body"] = body
    return record


class Presets:
    def ledger_id(self):
        row = self.store.one("SELECT id FROM ledger_identity")
        require(row, "Missing fixture ledger identity")
        return row["id"]

    def next_policy_revision(self):
        return self.store.one("SELECT COALESCE(MAX(revision),0)+1 AS next FROM policy")["next"]

    def session_policy(self, task_id, dispatch=None):
        task = self.task(task_id)
        require(task and task["active"], "Unknown or inactive fixture session")
        record = resolve(self.db, task_id)
        if dispatch:
            require(dispatch["task_id"] == task_id
                    and dispatch["policy_revision"] == record["policy_revision"],
                    "Dispatch and session preset versions differ")
            binding = next((row for row in record["body"]["roles"][task["role"]]["models"]
                            if row["alias"] == dispatch["model"]), None)
            require(binding and binding["enabled"] and binding == dispatch["binding"],
                    "Dispatch model is not authorized by pinned preset")
        return record

    def default_pin(self):
        return self.store.one("SELECT latest_version AS version FROM preset WHERE id=? AND archived=0",
                              DEFAULT_PRESET)["version"]

    def _save_preset(self, preset_id, name, version, body):
        require(isinstance(preset_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,80}", preset_id)
                and preset_id != DEFAULT_PRESET, "Invalid or reserved preset ID")
        require(isinstance(name, str) and name == name.strip() and 0 < len(name) <= 80,
                "Preset name must contain 1–80 characters")
        require(type(version) is int and 0 < version < 2**31, "Invalid preset version")
        normalized = bind_fixture(body)
        normalized["revision"] = 1
        current = self.store.one("SELECT * FROM preset WHERE id=?", preset_id)
        same_name = self.store.one("SELECT id FROM preset WHERE name_key=?", name.casefold())
        require(not same_name or same_name["id"] == preset_id, "Ambiguous preset name")
        if current:
            require(not current["archived"] and current["name"] == name, "Deleted preset or changed identity")
            require(version >= current["latest_version"], "Stale preset version")
        existing = self.store.one("SELECT policy_revision FROM preset_version WHERE preset_id=? AND version=?",
                                  preset_id, version)
        if existing:
            old = self.policy(existing["policy_revision"])
            require(old and dict(old["body"], revision=1) == normalized
                    and digest(old["body"]) == old["hash"], "Preset version already contains different content")
            return existing["policy_revision"]
        revision = self.next_policy_revision()
        normalized["revision"] = revision
        if not current:
            self.db.execute("INSERT INTO preset VALUES(?,?,?,?,0)", (preset_id, name, name.casefold(), version))
        else:
            self.db.execute("UPDATE preset SET latest_version=? WHERE id=?", (version, preset_id))
        self.db.execute("INSERT INTO policy VALUES(?,?,?,?)",
                        (revision, canonical(normalized), digest(normalized), self.clock()))
        self.db.execute("INSERT INTO preset_version VALUES(?,?,?)", (preset_id, version, revision))
        self.audit("fixture_preset_saved", preset_id, version=str(version))
        return revision

    def save_preset(self, owner, preset_id, name, version, body):
        self.require_owner(owner)
        with self.store.transaction():
            return self._save_preset(preset_id, name, version, body)

    def _assign_preset(self, task_id, preset_id, version, expected):
        task = self.task(task_id)
        goal = self.goal(active=True)
        require(task and task["active"] and task["goal_id"] == goal["id"],
                "Unknown or inactive fixture session")
        require(not self.last_dispatch(task_id), "Started sessions retain their pinned preset; no reassignment")
        old = self.store.one("SELECT b.*,v.policy_revision FROM session_binding b"
                             " JOIN preset_version v ON v.preset_id=b.preset_id AND v.version=b.version"
                             " WHERE b.task_id=?", task_id)
        raw = self.store.one("SELECT task_id FROM session_binding WHERE task_id=?", task_id)
        require(not raw or old, "Corrupt session binding; reconcile before changing")
        if old:
            self.session_policy(task_id)
        require(canonical(pin(old)) == canonical(expected), "Stale session assignment; refresh controller status")
        require(type(version) is int, "Invalid assignment version")
        row = self.store.one("SELECT p.archived,p.latest_version,v.policy_revision,s.hash,s.approved_at"
                             " FROM preset p JOIN preset_version v ON v.preset_id=p.id"
                             " JOIN policy s ON s.revision=v.policy_revision WHERE p.id=? AND v.version=?",
                             preset_id, version)
        require(row and not row["archived"] and row["latest_version"] == version
                and row["approved_at"] is not None, "Missing, deleted or stale preset version")
        self.db.execute("INSERT INTO session_binding VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET"
                        " preset_id=excluded.preset_id,version=excluded.version,policy_hash=excluded.policy_hash",
                        (task_id, preset_id, version, row["hash"]))
        bound = self.session_policy(task_id)
        self.audit("fixture_session_assigned", task_id, preset=preset_id, version=str(version))
        return pin(bound)

    def assign_preset(self, owner, task_id, preset_id, version, *, expected=None):
        self.require_owner(owner)
        with self.store.transaction():
            return self._assign_preset(task_id, preset_id, version, expected)

    def apply_preset(self, owner, bundle):
        """Apply exactly one exported UI assignment atomically to a private fixture ledger."""
        self.require_owner(owner)
        require(isinstance(bundle, dict) and set(bundle) == {
            "schema_version", "mode", "ledger_id", "goal_id", "item_version", "task_id",
            "expected_binding", "preset"} and type(bundle["schema_version"]) is int
            and bundle["schema_version"] == 1 and bundle["mode"] == "fixture", "Invalid fixture assignment bundle")
        with self.store.transaction():
            goal = self.goal(active=True)
            require(bundle["ledger_id"] == self.ledger_id() and bundle["goal_id"] == goal["id"]
                    and type(bundle["item_version"]) is int and bundle["item_version"] == goal["item_version"],
                    "Assignment targets a different or stale fixture ledger")
            preset = bundle["preset"]
            require(isinstance(preset, dict) and set(preset) == {"id","name","version","policy"},
                    "Invalid preset payload")
            self._save_preset(preset["id"], preset["name"], preset["version"], preset["policy"])
            return self._assign_preset(bundle["task_id"], preset["id"], preset["version"],
                                       bundle["expected_binding"])

    def inherit_preset(self, old_task_id, new_task_id, dispatch):
        """The owner-approved release handoff carries the exact version, even if newer exists."""
        bound = resolve(self.db, old_task_id)
        require(bound["policy_revision"] == dispatch["policy_revision"], "Release handoff preset changed")
        self.db.execute("INSERT INTO session_binding VALUES(?,?,?,?)",
                        (new_task_id, bound["preset_id"], bound["version"], bound["policy_hash"]))
        self.audit("fixture_session_inherited", new_task_id, preset=bound["preset_id"],
                   version=str(bound["version"]))
