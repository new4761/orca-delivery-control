"""Read-only, allowlisted fixture snapshots for the sidebar."""
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import stat

from .execution import TERMINAL
from .policy import ROLES, route
from .store import Hold
from .presets import pin, resolve


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="seconds")


def read_snapshot(state):
    db = Path(state) / "fixture-ledger.sqlite3"
    mode = db.lstat().st_mode
    if not stat.S_ISREG(mode) or mode & 0o077:
        raise Hold("Fixture ledger must be a private regular file")
    conn = sqlite3.connect(db.resolve().as_uri()+"?mode=ro", uri=True)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        return snapshot(conn)
    finally:
        conn.close()


def snapshot(conn):
    def rows(sql, *args):
        return [dict(row) for row in conn.execute(sql, args)]

    def one(sql, *args):
        found = rows(sql, *args)
        return found[0] if found else None

    schema = conn.execute("PRAGMA user_version").fetchone()[0]
    identity = one("SELECT id FROM ledger_identity") if schema == 2 else None
    versions = {row["name"]: row["value"] for row in rows("SELECT name,value FROM pointer")}
    active = one("SELECT body FROM policy WHERE revision=?", versions.get("active"))
    policy = json.loads(active["body"]) if active else None
    active_order = {role: {"models": [{"alias": row["alias"], "enabled": row["enabled"]}
                                      for row in policy["roles"][role]["models"]]} for role in ROLES} if policy else None
    catalog = {row["provider_model_id"]: row["alias"] for role in ROLES
               for row in policy["roles"][role]["models"]} if policy else {}
    goal = one("SELECT id,item,owner,scope,phase,status,item_version,paused,slice,pr,done_means FROM goal")
    wait = one("SELECT kind,target,reason,next_due,item_version FROM wait WHERE active=1"
               " ORDER BY (kind='quota'),rowid DESC LIMIT 1")
    latest = one("SELECT MAX(ts) AS timestamp FROM history")["timestamp"]
    poll = one("SELECT due,last_success,reason FROM poll WHERE name='fixture'")
    if poll and poll["last_success"] is not None:
        latest = max(latest or poll["last_success"], poll["last_success"])
    event_count = one("SELECT COUNT(*) AS total FROM history")["total"]
    if goal:
        pr = json.loads(goal.pop("pr")) if goal["pr"] else None
        goal.pop("pr", None)
        goal["target"] = pr["target"] + " · " + pr["head"] if pr else goal["scope"]
        goal["done_means"] = json.loads(goal["done_means"])
    history = rows("SELECT seq,ts,event,target,detail,digest FROM history ORDER BY seq DESC LIMIT 120")
    public = ("role", "bot", "model", "previous", "reason", "kind", "head", "base", "dispatch", "checkpoint", "task", "host")
    for item in history:
        detail = json.loads(item["detail"])
        item["detail"] = {key: detail[key] for key in public if isinstance(detail.get(key), str)}
    slots = rows("SELECT t.role,t.assignee AS bot,t.id AS task,t.worktree,t.branch,"
                 " d.model,d.acquired,d.state,d.epoch,d.context,d.id AS dispatch,d.binding,d.receipt,"
                 " d.policy_revision,(SELECT k.id FROM checkpoint k WHERE k.dispatch_id=d.id"
                 " ORDER BY k.rowid DESC LIMIT 1) AS checkpoint_id"
                 " FROM task t LEFT JOIN dispatch d ON d.id=(SELECT latest.id FROM dispatch latest"
                 " WHERE latest.task_id=t.id ORDER BY latest.epoch DESC LIMIT 1) WHERE t.active=1")
    observations = rows("SELECT body,observed,expires FROM observation ORDER BY observed DESC,rowid DESC LIMIT 90")
    observations_for_routing = [json.loads(row["body"]) for row in observations]
    for row in slots:
        binding = json.loads(row.pop("binding") or "{}")
        receipt = json.loads(row.pop("receipt") or "{}")
        change = one("SELECT detail FROM history WHERE target=? AND event='launch_intent'",
                     row["dispatch"])
        change = json.loads(change["detail"]) if change else {}
        row["last_switch"] = change.get("reason")
        row["launch_mode"] = change.get("mode")
        row["next_eligible"] = None
        row["preset_binding"] = None
        row["preset_state"] = "held"
        row["preset_reason"] = "Legacy ledger needs migration" if schema != 2 else None
        if schema == 2:
            try:
                pinned = resolve(conn, row["task"])
                row["preset_binding"] = dict(pin(pinned), name=pinned["name"])
                if row["dispatch"] and row["policy_revision"] != pinned["policy_revision"]:
                    raise Hold("Dispatch and session preset versions differ")
                if row["dispatch"]:
                    selected = next((m for m in pinned["body"]["roles"][row["role"]]["models"]
                                     if m["alias"] == row["model"]), None)
                    if not selected or not selected["enabled"] or selected != binding:
                        raise Hold("Dispatch model is not authorized by pinned preset")
                if row["dispatch"] and (not receipt or row["state"] in ("pending", "unknown")):
                    raise Hold("Dispatch receipt unresolved")
                row["preset_state"] = "fixture_verified" if row["dispatch"] else "fixture_configured"
                if latest is not None:
                    row["next_eligible"] = route(pinned["body"], row["role"], observations_for_routing, latest)["selected"]
            except Hold as exc:
                row["preset_reason"] = str(exc)
        row["provider"] = binding.get("provider_hint")
        row["effort"] = binding.get("effort")
        row["effective"] = receipt.get("model")
        row["account"] = "Fixture account" if binding else None
        if goal and goal["status"] in TERMINAL:
            row["state"] = "settled"
        elif row["state"] == "live" and goal and goal["status"] in ("NEEDS_OWNER", "WAITING_EXTERNAL"):
            row["state"] = "waiting"

    providers = []
    for name in ("codex", "muse", "claude"):
        provider = {"name": name, "models": [], "source": "Fixture observation", "account": "Fixture account"}
        seen = set()
        for row in observations:
            record = json.loads(row["body"])
            model = record.get("model") or record.get("bucket")
            if record.get("provider") == name and model not in seen:
                seen.add(model)
                provider["models"].append(dict(model=model, alias=catalog.get(model),
                                               scope=record.get("bucket") or "Specific model",
                                               status=record["status"], observed=row["observed"],
                                               expires=row["expires"], reset=record.get("retry_at")))
        providers.append(provider)
    held = rows("SELECT c.id,c.cause,c.checkpoint_id,d.context,d.task_id,k.phase"
                " FROM continuation c JOIN dispatch d ON d.id=c.dispatch_id"
                " JOIN checkpoint k ON k.id=c.checkpoint_id WHERE c.state='held'")
    pending = rows("SELECT id,kind,target,state FROM action WHERE state IN ('unknown','dispatching')")
    dispatches = rows("SELECT id,task_id,epoch,state FROM dispatch"
                      " WHERE state IN ('pending','unknown','fence_pending') ORDER BY rowid")
    return dict(schema_version=1, source="fixture", mode="dry_run",
                ledger_id=identity["id"] if identity else None,
                observed_at=utc(latest) if latest is not None else None, observed_ts=latest,
                goal=goal, wait=wait, evidence_count=event_count, slots=slots,
                active_revision=versions.get("active"), draft_revision=versions.get("draft"), active_order=active_order,
                providers=providers, history=history, pending_actions=pending, held_contexts=held,
                pending_dispatches=dispatches,
                poll=poll)
