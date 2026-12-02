"""Build Bot-supervisor enrollments from a saved leader+worker workflow.

Failover only: a Bot (or Orca) still starts the worker. This module scans
local Bot items, checks each dispatched worker against the workflow's worker
route, and writes a dry-run enrollment that the existing Python supervisor
can validate. It never writes to the live Orca profile; installing the
enrollment there is a separate, owner-approved step.
"""

import hashlib
import json
from pathlib import Path
import re

from .native_reconciler import orca_command, task_spec
from .store import Hold
from .supervised import private_directory, task_attempts, write_new

DISPATCH_REF = re.compile(r"ctx_[a-z0-9]+")
CHECKPOINT_LINE = re.compile(r"^Checkpoint directory: (.+)$", re.MULTILINE)
SPEC_MARKER = "\n\nThis is an enrolled Delivery Control task."
LOCAL = {"kind": "local", "hostId": "local"}
SUPPORTED_GROUPS = {
    ("muse", "system"): "local/muse/system/subscription",
    ("codex", "system"): "local/codex/default/base",
}
GROUP_SHAPE = re.compile(r"^local/[^/\s]+/[^/\s]+/[^/\s]+$")
PROBE_VERIFIED_GROUPS = {"local/muse/system/subscription", "local/codex/default/base"}


def group_for(agent, account):
    """Quota group for a stage's account. Changing the account changes the group."""
    account = account or "system"
    if agent == "muse":
        return f"local/muse/{account}/subscription"
    if agent == "codex":
        return f"local/codex/{'default' if account == 'system' else account}/base"
    return None


def parse_group_overrides(values):
    """Parse repeatable --group agent/account=local/<agent>/<account>/<bucket>."""
    overrides = {}
    for value in values or []:
        key, _, group = value.partition("=")
        agent, _, account = key.partition("/")
        if not agent or not account or not GROUP_SHAPE.fullmatch(group or ""):
            raise Hold("--group must look like codex/system=local/codex/default/base")
        overrides[(agent, account)] = group
    return overrides


def unwrap_config(payload):
    """Accept a sessions.read reply, a {config:...} object, or a bare config."""
    seen = set()
    while isinstance(payload, dict) and id(payload) not in seen:
        seen.add(id(payload))
        if isinstance(payload.get("workflows"), list):
            return payload
        payload = payload.get("config") or payload.get("result")
    raise Hold("The config file does not contain a Delivery Control workflow config")


def _latest(rows):
    latest = {}
    for row in rows or []:
        if isinstance(row, dict) and row.get("id"):
            if row["id"] not in latest or row.get("revision", 0) > latest[row["id"]].get("revision", 0):
                latest[row["id"]] = row
    return [row for row in latest.values() if not row.get("archived")]


def _find_revision(rows, key, revision):
    matches = [r for r in rows or [] if r.get("id") == key and r.get("revision") == revision]
    return matches[0] if len(matches) == 1 else None


def _stage(config, candidate):
    """Mirror the panel's stageOf: candidate native, else deployment native/model."""
    native = candidate.get("native")
    if isinstance(native, dict):
        return native
    deployment = _find_revision(config.get("deployments"), candidate.get("deployment"),
                                candidate.get("revision"))
    if deployment is None:
        return {}
    if isinstance(deployment.get("native"), dict):
        return deployment["native"]
    account = next((a for a in config.get("accounts") or [] if a.get("id") == deployment.get("account")), {})
    return {"agent": candidate.get("agent") or account.get("provider") or "",
            "account": "system", "model": deployment.get("model"),
            "effort": candidate.get("effort"), "surface": candidate.get("surface")}


def resolve_worker_profiles(config, query="Bot team", group_overrides=None):
    """Resolve a leader+worker workflow's enabled worker stages to profiles."""
    workflows = [w for w in _latest(config.get("workflows"))
                 if query in (w.get("id"), w.get("label"))]
    if len(workflows) != 1:
        raise Hold("Expected exactly one saved workflow matching the Bot team query")
    workflow = workflows[0]
    if workflow.get("mode") != "leader_worker" or not isinstance(workflow.get("worker"), dict):
        raise Hold("The Bot team workflow is not a leader + one worker workflow")
    ref = workflow["worker"]
    route = _find_revision(config.get("routes"), ref.get("route"), ref.get("revision"))
    if route is None or route.get("archived"):
        raise Hold("The Bot team worker route revision is unavailable")
    profiles, problems = [], []
    for index, candidate in enumerate(route.get("candidates") or []):
        if not candidate.get("enabled", True):
            continue
        stage = _stage(config, candidate)
        agent, model, effort = stage.get("agent"), stage.get("model"), stage.get("effort")
        account = stage.get("account") or "system"
        profile_id = f"worker-{len(profiles) + 1}"
        if not agent or not model or not effort:
            problems.append(f"stage_{index + 1}_native_model_or_effort_unverified")
            continue
        overrides = group_overrides or {}
        group = overrides.get((agent, account)) or overrides.get((agent, "*")) or group_for(agent, account)
        if group is None:
            problems.append(f"stage_{index + 1}_agent_unsupported:{agent}/{account}")
            continue
        profiles.append({"id": profile_id, "agent": agent, "model": model,
                         "effort": effort, "group": group,
                         "group_source": "override" if group in overrides.values() else "route_account",
                         "probe_verified_group": group in PROBE_VERIFIED_GROUPS})
    if len(profiles) < 1:
        problems.append("worker_route_has_no_supported_fallback")
    info = {"id": workflow.get("id"), "label": workflow.get("label"),
            "revision": workflow.get("revision"), "worker_route": ref.get("route"),
            "worker_revision": ref.get("revision")}
    return info, profiles, problems


def parse_task_spec(spec):
    """Split an enrolled task spec into objective, instructions, checkpoint dir."""
    if not isinstance(spec, str) or SPEC_MARKER not in spec:
        raise Hold("task_spec_is_not_a_delivery_control_spec")
    head = spec.partition(SPEC_MARKER)[0]
    objective, _, instructions = head.partition("\n\nPreset instructions:\n")
    match = CHECKPOINT_LINE.search(spec)
    if not objective.strip() or not match:
        raise Hold("task_spec_is_not_a_delivery_control_spec")
    return objective.strip(), instructions.strip(), match.group(1).strip()


def _launch(record):
    launch = ((record.get("worker") or {}).get("startOptions") or {}).get("launch") or {}
    result = {}
    for kind in ("requested", "effective"):
        row = launch.get(kind)
        if not isinstance(row, dict) or set(row) - {"agent", "model", "effort"}:
            return None
        result[kind] = (row.get("agent"), row.get("model"), row.get("effort"))
    return result


def effective_profiles(candidate, profiles, group_overrides=None):
    """Prepend the worker that already started, then the Bot team fallbacks.

    The supervisor requires profile #1 to be the source dispatch, and real
    Bots start their own agent, so the Bot team chain can only act as the
    ordered fallback set after that source. The source billing group is not
    in the worker receipt, so the system group for its agent is assumed and
    reported; the supervisor probe still has to verify it before any start.
    """
    launch = candidate.get("source_launch") or {}
    requested, actual = launch.get("requested"), launch.get("effective")
    if not actual or requested != actual or any(value is None for value in actual):
        return [], ["source_launch_unverified"], []
    overrides = group_overrides or {}
    overridden = overrides.get((actual[0], "source")) or overrides.get((actual[0], "*"))
    group = overridden or group_for(actual[0], "system")
    if group is None:
        return [], [f"source_agent_unsupported:{actual[0]}"], []
    source = {"agent": actual[0], "model": actual[1], "effort": actual[2], "group": group,
              "group_source": "override" if overridden else "assumed_system",
              "probe_verified_group": group in PROBE_VERIFIED_GROUPS}
    chain, seen = [source], {actual}
    for profile in profiles:
        key = (profile["agent"], profile["model"], profile["effort"])
        if key not in seen:
            chain.append(dict(profile))
            seen.add(key)
    if len(chain) < 2:
        return [], ["no_distinct_bot_team_fallback_after_source"], []
    for index, profile in enumerate(chain):
        profile["id"] = f"worker-{index + 1}"
    warning = ("source_group_from_override" if overridden else "source_group_assumed_system")
    return chain, [], [f"{warning}:{actual[0]}:{group}"]


def build_entry(candidate, workflow, profiles, group_overrides=None):
    """Return (enrollment task, reasons, warnings). Reasons empty = enrollable."""
    chain, reasons, warnings = effective_profiles(candidate, profiles, group_overrides)
    if chain:
        current = candidate.get("launch") or {}
        known = {(p["agent"], p["model"], p["effort"]) for p in chain}
        if not current or not set(current.values()) <= known:
            reasons.append("current_worker_does_not_match_the_enrollment_chain")
    try:
        objective, instructions, directory = parse_task_spec(candidate.get("spec"))
    except Hold as error:
        return None, reasons + [str(error)], warnings
    checkpoint = Path(directory)
    worktree = Path(candidate["worktree"]).resolve()
    if not checkpoint.is_absolute():
        reasons.append("checkpoint_directory_is_not_absolute")
        checkpoint = worktree / checkpoint
    if not checkpoint.exists():
        reasons.append("checkpoint_directory_missing")
    elif checkpoint.resolve().is_relative_to(worktree):
        reasons.append("checkpoint_directory_inside_worktree")
    rebuilt = task_spec(objective, checkpoint, instructions)
    if rebuilt != candidate.get("spec"):
        reasons.append("task_spec_does_not_rebuild_from_its_parts")
    if reasons:
        return None, reasons, warnings
    entry = {
        "bot": candidate["bot"], "item": candidate["item"], "task": candidate["task"],
        "run": candidate["run"], "source_dispatch": candidate["source_dispatch"],
        "worktree_id": candidate["worktree_id"], "worktree": str(worktree),
        "checkpoint_directory": str(checkpoint.resolve()),
        "objective": objective, "instructions": instructions,
        "spec_sha256": hashlib.sha256(rebuilt.encode()).hexdigest(),
        "preset": workflow["label"], "preset_revision": workflow["revision"],
        "profiles": [{key: profile[key] for key in ("id", "agent", "model", "effort", "group")}
                     for profile in chain],
        "poll_seconds": 60,
    }
    return entry, [], warnings


def scan_candidates(reader=orca_command):
    """Read every local Bot item and return dispatched worker candidates."""
    candidates, scanned = [], {"bots": 0, "items": 0, "dispatches": 0}
    runtime_box = []

    def read(*args):
        result, runtime = reader(*args)
        if runtime_box and runtime_box[0] != runtime:
            raise Hold("Orca restarted during the Bot scan")
        runtime_box[:] = [runtime]
        return result

    bots = (read("bot", "list").get("bots") or [])
    bots = [b for b in bots if isinstance(b.get("id"), str) and isinstance(b.get("name"), str)
            and not b.get("server") and not b.get("on") and not b.get("onClient")]
    scanned["bots"] = len(bots)
    for bot in bots:
        cursor, seen = None, set()
        while True:
            args = ("bot", "item", "list", "--bot", bot["name"], "--all", "--limit", "100")
            if cursor:
                args += ("--cursor", cursor)
            page = read(*args)
            if page.get("botId") != bot["id"] or not isinstance(page.get("items"), list):
                raise Hold("Bot ownership changed during the Bot scan")
            for row in page["items"]:
                if (row.get("owner") or {}).get("botId") != bot["id"] \
                        or not isinstance(row.get("number"), int):
                    continue
                scanned["items"] += 1
                item = (read("bot", "item", "show", str(row["number"])).get("item") or {})
                if item.get("number") != row["number"] or (item.get("owner") or {}).get("botId") != bot["id"]:
                    continue
                refs = [link["ref"] for link in item.get("links") or []
                        if link.get("kind") == "dispatch" and DISPATCH_REF.fullmatch(link.get("ref") or "")]
                for ref in refs:
                    record = read("orchestration", "worker-show", "--dispatch", ref)
                    dispatch, worker = record.get("dispatch") or {}, record.get("worker") or {}
                    options = worker.get("startOptions") or {}
                    scanned["dispatches"] += 1
                    if (dispatch.get("id") != ref or worker.get("dispatchId") != ref
                            or dispatch.get("status") != "dispatched"
                            or dispatch.get("hostScope") != LOCAL or not dispatch.get("runId")
                            or not dispatch.get("taskId") or not worker.get("worktreeId")
                            or worker.get("worktreeId") != options.get("resolvedWorktreeId")
                            or not (options.get("worktree") or "").startswith("path:")):
                        continue
                    tasks = read("orchestration", "task-list", "--run", dispatch["runId"])
                    match = [t for t in tasks.get("tasks") or [] if t.get("id") == dispatch["taskId"]]
                    if len(match) != 1:
                        continue
                    attempts = task_attempts(
                        dispatch["runId"], dispatch["taskId"], runtime_box[0],
                        reader=lambda command, *a: reader("orchestration", command, *a))
                    source_ref = attempts[-1] if attempts else ref
                    source_launch = _launch(record)
                    if source_ref != ref:
                        source_launch = _launch(read("orchestration", "worker-show",
                                                      "--dispatch", source_ref))
                    candidates.append({
                        "bot": bot["id"], "bot_name": bot["name"], "item": row["number"],
                        "dispatch": ref, "source_dispatch": source_ref,
                        "run": dispatch["runId"], "task": dispatch["taskId"],
                        "worktree_id": worker["worktreeId"], "worktree": options["worktree"][5:],
                        "launch": _launch(record), "source_launch": source_launch,
                        "spec": match[0].get("spec"),
                    })
            cursor = page.get("nextCursor")
            if not cursor or cursor in seen:
                break
            seen.add(cursor)
    return candidates, scanned


def make_plan(config, reader=orca_command, query="Bot team", group_overrides=None):
    workflow, profiles, problems = resolve_worker_profiles(config, query, group_overrides)
    candidates, scanned = scan_candidates(reader)
    tasks, ineligible = [], []
    warnings_by_task = {}
    for candidate in candidates:
        entry, reasons, warnings = build_entry(candidate, workflow, profiles, group_overrides)
        summary = {key: candidate[key] for key in ("bot", "item", "dispatch", "run", "task")}
        if entry:
            tasks.append(entry)
            warnings_by_task[entry["task"]] = warnings
        else:
            ineligible.append({**summary, "reasons": sorted(set(problems + reasons))})
    return {"workflow": workflow, "profiles": profiles, "route_problems": problems,
            "scanned": scanned, "tasks": tasks, "ineligible": ineligible,
            "warnings_by_task": warnings_by_task,
            "leader": "not enrolled: failover-only controls the worker slot",
            "mode": "dry_run"}


def write_plan(plan, output):
    """Write report.json and, when eligible tasks exist, enrollment.json."""
    output = Path(output)
    output.mkdir(mode=0o700)
    output = private_directory(output.resolve())
    report = {key: plan[key] for key in ("workflow", "profiles", "route_problems",
                                          "scanned", "ineligible", "leader", "mode")}
    report["eligible"] = [{key: task[key] for key in ("bot", "item", "task", "run", "source_dispatch")}
                           | {"chain": [f"{p['agent']}/{p['model']}/{p['effort']}@{p['group']}"
                                        for p in task["profiles"]],
                              "warnings": plan.get("warnings_by_task", {}).get(task["task"], [])}
                           for task in plan["tasks"]]
    write_new(output / "report.json", json.dumps(report, indent=2) + "\n")
    if plan["tasks"]:
        enrollment = {"schema": 2, "tasks": plan["tasks"]}
        path = output / "enrollment.json"
        write_new(path, json.dumps(enrollment, indent=2) + "\n")
        # Fail closed: the supervisor's own reader must accept what we wrote.
        from .supervisor_cli import read_enrollment
        read_enrollment(path)
    return report


def add_commands(commands):
    plan = commands.add_parser(
        "bot-team-plan",
        help="Scan local Bots and write a dry-run Bot team enrollment (no live writes)")
    plan.add_argument("--config", type=Path, required=True,
                      help="Exported Delivery Control config (sessions.read JSON)")
    plan.add_argument("--output", type=Path, required=True,
                      help="New private output directory for report.json and enrollment.json")
    plan.add_argument("--workflow", default="Bot team",
                      help="Saved workflow label or ID to resolve (default: Bot team)")
    plan.add_argument("--group", action="append", default=[], metavar="AGENT/ACCOUNT=GROUP",
                      help="Override a quota group, e.g. codex/system=local/codex/default/base or "
                           "codex/source=local/codex/team/base for the started worker. Repeatable.")


def run(args, emit):
    config = unwrap_config(json.loads(args.config.read_text(encoding="utf-8")))
    plan = make_plan(config, query=args.workflow,
                     group_overrides=parse_group_overrides(args.group))
    report = write_plan(plan, args.output)
    emit({"mode": "dry_run", "workflow": report["workflow"], "scanned": report["scanned"],
          "eligible": len(report["eligible"]), "eligible_tasks": report["eligible"],
          "ineligible": [{"item": row["item"], "reasons": row["reasons"]}
                         for row in report["ineligible"]],
          "route_problems": report["route_problems"],
          "output": str(Path(args.output).resolve())})
