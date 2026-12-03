"""Enrollment, checkpoint publication and the local supervisor service entry point."""

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time

from . import reservation
from .native_reconciler import COORDINATOR_TITLE, Binding, NativeOrca, orca_command, publish, task_spec
from .reconciler import Journal, Profile, Supervisor, Task, encoded
from .store import Hold
from .supervised import private_directory, read_private, write_new


def absolute(value):
    path = Path(value)
    if not path.is_absolute() or path != path.resolve(strict=True):
        raise Hold("Use the canonical absolute path for each enrollment directory")
    return path


def label(value):
    if not isinstance(value, str) or not value.strip():
        raise Hold("An enrollment field is empty or malformed")
    return value


def checkpoint_directory(value):
    return private_directory(absolute(value))


def delay(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise Hold("An enrollment timing setting is outside its supported range")
    return value


def read_enrollment(path, *, hold_conflicts=False):
    """Parse an enrollment. A worktree enrolled for two tasks is rejected unless the caller
    asks to hold those rows itself (the serving loop does, so existing ledgers keep working)."""
    payload = json.loads(read_private(path, 262_144))
    if not isinstance(payload, dict) or payload.get("schema") not in (1, 2) or not payload.get("tasks"):
        raise Hold("Expected a nonempty supervisor enrollment")
    selected = payload["schema"] == 2
    bindings = []
    for item in payload["tasks"]:
        if not selected and any(key in item for key in ("bot", "item", "source_dispatch")):
            raise Hold("Use schema 2 for a Bot-owned worker")
        if selected:
            fields = {"bot", "item", "task", "run", "source_dispatch", "worktree_id", "worktree",
                      "objective", "instructions", "spec_sha256", "checkpoint_directory", "preset",
                      "preset_revision", "profiles", "poll_seconds", "failback", "handoff_budget"}
            if (set(item) - fields or type(item["item"]) is not int or item["item"] < 1
                    or type(item["preset_revision"]) is not int or item["preset_revision"] < 1
                    or any(set(p) != {"id", "agent", "model", "effort", "group"} for p in item["profiles"])):
                raise Hold("Unsupported Bot enrollment or requested launch setting")
        profiles = tuple(Profile(label(p["id"]), label(p["agent"]), label(p["model"]),
                                 label(p["effort"]) if p.get("effort") is not None else None,
                                 label(p["group"])) for p in item["profiles"])
        if (not profiles or len({p.id for p in profiles}) != len(profiles)
                or len({(p.agent, p.model, p.effort) for p in profiles}) != len(profiles)
                or any(not re.fullmatch(r"local/" + re.escape(p.agent) + r"/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+",
                                        p.group) for p in profiles)):
            raise Hold("Each task needs unique profiles and explicit local agent, account and quota groups")
        objective = label(item["objective"]).strip()
        tree = absolute(item["worktree"])
        directory = checkpoint_directory(item["checkpoint_directory"])
        if not tree.is_dir() or directory.is_relative_to(tree):
            raise Hold("The private checkpoint directory must be outside the enrolled worktree")
        failback = item.get("failback", "next_task" if selected else "safe_checkpoint")
        if failback not in ("never", "next_task", "safe_checkpoint"):
            raise Hold("An enrollment failback policy is unsupported")
        budget = item.get("handoff_budget", 3 if selected else -1)
        if type(budget) is not int or not -1 <= budget <= 20:
            raise Hold("An enrollment handoff budget is unsupported")
        pin = hashlib.sha256(encoded(item).encode()).hexdigest()
        task = Task(label(item["task"]), label(item["preset"]), profiles,
                    delay(item.get("cooldown_seconds", 120), 0, 3600),
                    delay(item.get("poll_seconds", 60), 15, 3600), pin,
                    label(item["source_dispatch"]) if selected else None, failback, budget)
        pane = item.get("coordinator")
        identity = (label(pane["tab_id"]), label(pane["leaf_id"])) if pane is not None else None
        binding = Binding(task, label(item["run"]), label(item["worktree_id"]), tree, directory,
                          objective, identity, label(item["bot"]) if selected else None,
                          item["item"] if selected else None, label(item["instructions"]) if selected else "",
                          item["preset_revision"] if selected else None)
        if selected and hashlib.sha256(binding.spec.encode()).hexdigest() != item["spec_sha256"]:
            raise Hold("Bot enrollment does not match the original task specification")
        bindings.append(binding)
    for values in ([b.task.key for b in bindings], [b.directory for b in bindings]):
        if len(set(values)) != len(values):
            raise Hold("Each task and checkpoint directory must be enrolled only once")
    if not hold_conflicts and reservation.worktree_conflicts(bindings):
        raise Hold("Each worktree must be enrolled for only one task")
    return tuple(bindings)


HELD_REASONS = {"worktree_enrolled_twice", "worktree_reserved_by_other_writer", "worktree_reservation_unverified"}


def reconcile_reserved(controller, ledger, binding, conflicts):
    """Reconcile one task only while it is its worktree's single unresolved writer.

    Returns (state, reconciled). A held row performs no inspection or native effect and
    writes nothing to the ledger; an operator reviews the overlap without stopping anyone.
    """
    task = binding.task
    if task.key in conflicts:
        return {"status": "paused", "reason": "worktree_enrolled_twice"}, False
    recorded = controller.journal.get("task", task.key) or {}
    if recorded.get("status") != "completed":
        try:
            reservation.claim(binding, ledger)
        except reservation.ReservedByOther:
            return {"status": "paused", "reason": "worktree_reserved_by_other_writer"}, False
        except (Hold, OSError):
            # Git directory unavailable or an unreadable marker: never treat as free.
            return {"status": "paused", "reason": "worktree_reservation_unverified"}, False
    reconciled = controller.reconcile(task)
    if reconciled.get("status") == "completed":
        try:
            reservation.release(binding, ledger)
        except Hold:
            pass  # A later pass retries; completion never re-admits another writer early.
    return reconciled, True


def open_conflicts(ledger, bindings):
    """Worktree conflicts among the tasks this ledger has not recorded as completed."""
    return reservation.worktree_conflicts(
        [b for b in bindings if (ledger.get("task", b.task.key) or {}).get("status") != "completed"])


def held_report(binding, state):
    task = binding.task
    return {**public_state(task, state), "task": task.key, "run": binding.run, "worktree_id": binding.worktree_id,
            "bot": binding.bot, "item": binding.item, "preset_revision": binding.preset_revision,
            "failback": task.failback, "authority": "unverified", "owner": None, "history": []}


def add_commands(commands):
    spec = commands.add_parser("supervised-spec", help="Print an Orca task spec for the checkpointed supervisor")
    spec.add_argument("--objective-file", type=Path, required=True)
    spec.add_argument("--instructions-file", type=Path, help="Pinned Bot preset instructions")
    spec.add_argument("--checkpoint-directory", required=True)
    checkpoint = commands.add_parser("supervised-checkpoint", help="Publish a private content-addressed checkpoint")
    checkpoint.add_argument("--checkpoint-directory", required=True)
    checkpoint.add_argument("--dispatch", required=True)
    checkpoint.add_argument("--file", type=Path, required=True)
    checkpoint.add_argument("--adopted")
    commands.add_parser("supervised-history", help="Read recent transitions from an existing private supervisor ledger")
    resolve = commands.add_parser("supervised-resolve",
                                  help="Read back one task's unresolved native intent; optionally clear it")
    resolve.add_argument("--enrollment", type=Path, required=True)
    resolve.add_argument("--task", required=True)
    resolve.add_argument("--clear", action="store_true",
                         help="Clear the intent only if native readback proves Orca is unchanged")
    serve = commands.add_parser("supervised-serve", help="Run the local controller for enrolled Orca tasks")
    serve.add_argument("--enrollment", type=Path, required=True)
    serve.add_argument("--once", action="store_true")
    serve.add_argument("--report", action="store_true", help="Emit one JSON snapshot with --once")
    serve.add_argument("--apply", action="store_true", help="Authorize native starts and stops for this enrollment")
    serve.add_argument("--bot-only", action="store_true", help="Require an explicitly enrolled Bot dispatch")
    enroll = commands.add_parser("supervised-enroll",
                                 help="Create a plugin-coordinated Orca Run and enroll it for unattended failover")
    enroll.add_argument("--worktree", type=Path, required=True, help="Canonical local Git worktree path")
    objective_group = enroll.add_mutually_exclusive_group(required=True)
    objective_group.add_argument("--objective", help="Task objective text")
    objective_group.add_argument("--objective-file", type=Path, help="File containing the task objective")
    enroll.add_argument("--preset", default="codex-to-wonder", help="Preset label to record on the enrollment")
    enroll.add_argument("--profiles-json", type=Path, help="Optional JSON file containing ordered profile objects")
    enroll.add_argument("--failback", choices=("never", "next_task", "safe_checkpoint"), default="safe_checkpoint")
    enroll.add_argument("--cooldown-seconds", type=int, default=120)
    enroll.add_argument("--poll-seconds", type=int, default=60)
    enroll.add_argument("--profile-dir", type=Path, help="Orca profile directory (defaults to ORCA_USER_DATA_PATH)")
    enroll.add_argument("--dry-run", action="store_true", help="Print the enrollment plan without mutating Orca")


def make_checkpoint(args):
    directory = checkpoint_directory(args.checkpoint_directory)
    payload = json.loads(read_private(args.file, 65_536))
    source, runtime = orca_command("orchestration", "worker-show", "--dispatch", args.dispatch)
    dispatch, worker = source.get("dispatch") or {}, source.get("worker") or {}
    path = (worker.get("startOptions") or {}).get("worktree") or ""
    if (not path.startswith("path:") or dispatch.get("id") != args.dispatch
            or worker.get("dispatchId") != args.dispatch or dispatch.get("status") != "dispatched"
            or dispatch.get("hostScope") != {"kind": "local", "hostId": "local"}):
        raise Hold("The checkpoint publisher has no exact local running dispatch")
    tree = absolute(path[5:])
    task = Task(label(dispatch.get("taskId")), "checkpoint", ())
    run_id = label(dispatch.get("runId"))
    objective = label(payload.get("objective"))
    tasks, spec_runtime = orca_command("orchestration", "task-list", "--run", run_id)
    matches = [row for row in tasks.get("tasks", []) if row.get("id") == task.key]
    if runtime != spec_runtime or len(matches) != 1:
        raise Hold("The checkpoint publisher could not verify the original task")
    spec_head = label(matches[0].get("spec")).partition("\n\nThis is an enrolled Delivery Control task.")[0]
    original, _, instructions = spec_head.partition("\n\nPreset instructions:\n")
    # Accept the objective alone or the older combined objective. read() still compares the entire spec.
    binding = Binding(task, run_id, label(worker.get("worktreeId")), tree, directory, objective,
                      instructions=instructions if objective == original else "")
    task_row, current_runtime = NativeOrca((binding,)).read(binding)
    if runtime != current_runtime or task_row.get("dispatch_id") != args.dispatch:
        raise Hold("The checkpoint publisher is no longer the current native owner")
    predecessor = dispatch.get("retryOfDispatchId")
    if bool(args.adopted) != bool(predecessor):
        raise Hold("Supply the adopted checkpoint exactly when publishing from a successor")
    if predecessor:
        source, current_runtime = orca_command("orchestration", "worker-show", "--dispatch", predecessor)
        previous_dispatch = source.get("dispatch") or {}
        if (runtime != current_runtime or previous_dispatch.get("id") != predecessor
                or previous_dispatch.get("taskId") != task.key
                or previous_dispatch.get("progressNote") != "odc checkpoint " + args.adopted):
            raise Hold("Could not verify the exact predecessor checkpoint")
    return {"checkpoint": publish(binding, directory, args.dispatch, payload, args.adopted)}


def resolve_pending(ledger, adapter, binding, clock, clear=False):
    """Operator readback for an unresolved intent. Never issues a native effect.

    Clearing is allowed only when Orca still shows exactly the pre-intent ownership and no
    receipt records a native dispatch for the intent. The next supervisor pass decides again.
    """
    task = binding.task
    state = ledger.get("task", task.key)
    pending = (state or {}).get("pending")
    if not pending:
        return {"task": task.key, "status": (state or {}).get("status"), "pending": None}
    view = adapter.inspect(task)
    if pending["action"] == "start":
        unchanged = view.owner is None and view.last == pending.get("source") and view.status in ("ready", "failed")
    else:
        unchanged = view.status == "dispatched" and view.owner == pending.get("source") == view.last
    receipt = state.get(pending["action"] + "_receipt") or {}
    # Orca admitted a request it has not yet reported on: the effect may still land.
    admitted = bool(pending.get("request_id")) and not receipt
    report = {"task": task.key, "status": state.get("status"), "reason": state.get("reason"),
              "action": pending["action"], "operation": pending.get("operation_id"),
              "request": pending.get("request_id"), "fingerprint": pending.get("fingerprint"),
              "pending_since": pending.get("created_at"), "refusal": state.get("refusal"),
              "receipt_dispatch": receipt.get("dispatch"),
              "readback": {"status": view.status, "owner": view.owner, "last": view.last, "profile": view.profile},
              "admitted_request_unresolved": admitted,
              "unchanged": unchanged and not receipt.get("dispatch") and not admitted, "cleared": False}
    if clear:
        if not report["unchanged"]:
            raise Hold("Native readback does not prove the intent left Orca unchanged")
        ledger.save("task", task.key, dict(state, pending=None, status="paused", refusal=None,
                                           reason="operator_cleared_after_readback", cleared=pending), clock())
        report["cleared"] = True
    return report


def public_state(task, result):
    return {"preset": task.preset, **{key: result[key] for key in
            ("status", "profile", "desired", "reason") if key in result}}


class ReportingOrca(NativeOrca):
    """Retain the exact read used by the existing controller for this pass."""
    def inspect(self, task):
        self.last_view = None
        self.last_view = super().inspect(task)
        return self.last_view


def recent_events(db, task=None):
    where, args = ("WHERE task=?", (task,)) if task else ("", ())
    rows = db.execute(f"SELECT seq,task,at,state FROM transition {where} ORDER BY seq DESC LIMIT 25", args)
    events = []
    for seq, key, at, data in rows:
        state = json.loads(data)
        pending = state.get("pending") or {}
        action = pending.get("action")
        receipt = state.get(str(action) + "_receipt") or {}
        events.append({"schema": "delivery-control.events.v1",
                       "seq": seq, "task": key, "at": round(at * 1000), "status": state["status"],
                       "reason": state.get("reason"), "action": action, "operation": pending.get("operation_id"),
                       "request": receipt.get("request_id") or pending.get("request_id"),
                       "dispatch": receipt.get("dispatch"), "owner": state.get("owner"), "target": state.get("desired")})
    return events


def bot_report(binding, state, view, ledger, authority):
    task = binding.task
    profiles = {p.id: {"agent": p.agent, "model": p.model, "effort": p.effort, "group": p.group}
                for p in task.profiles}
    history = recent_events(ledger.db, task.key)
    selected_id = state.get("desired") or (state.get("standby") if state["status"] == "running" else None)
    selected = next((p for p in task.profiles if p.id == selected_id), None)
    target = None
    if selected and view and selected.id != view.profile and state.get("reason") != "fresh_quota_unverified":
        evidence = ledger.get("health", encoded(["selected", task.enrollment, vars(selected)])) or {}
        if evidence.get("status") == "healthy" and evidence["at"] <= time.time() < evidence["due"]:
            target = selected.id
    fenced = state.get("fenced") or {}
    started = state.get("start_receipt") or {}
    pending = state.get("pending") or {}
    return {**public_state(task, state), "bot": binding.bot, "item": binding.item, "run": binding.run,
            "failback": task.failback,
            "pending_since": pending.get("created_at"), "pending_age_seconds": state.get("pending_age_seconds"),
            "route_kind": pending.get("route_kind"),
            "task": task.key, "worktree_id": binding.worktree_id, "preset_revision": binding.preset_revision,
            "source": task.source_dispatch, "successor": started.get("dispatch"), "authority": authority,
            "checkpoint_ready": bool(view and view.safe and view.checkpoint),
            "owner": view.owner if view else None,
            "requested": profiles.get(view.profile) if view else None, "target_config": profiles.get(state.get("desired")),
            "effective": profiles.get(view.profile) if view else None, "surface": view.surface if view else None,
            "checkpoint": (view.checkpoint if view else None) or fenced.get("checkpoint"),
            "adopted": (view.adopted if view else None) or state.get("adopted"), "fenced": fenced.get("source"),
            "action": (state.get("pending") or {}).get("action"), "next_eligible": target,
            "refusal": state.get("refusal"), "pending_operation": pending.get("operation_id"),
            "pending_request": pending.get("request_id"), "history": history}


def bind_bot_ledger(directory, ledger):
    # Copying an enrollment must not give another ledger authority over the same checkpoint.
    marker = directory / ".supervisor-ledger"
    location = str(ledger.resolve())
    try:
        write_new(marker, location)
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except FileExistsError:
        if read_private(marker, 8192) != location.encode():
            raise Hold("These Bot checkpoints already belong to another supervisor ledger") from None


def default_supervised_profiles():
    return [
        {"id": "codex-primary", "agent": "codex", "model": "gpt-6.1-terra", "effort": "high",
         "group": "local/codex/default/base"},
        {"id": "muse-fallback", "agent": "muse", "model": "muse-spark-1.3", "effort": "max",
         "group": "local/muse/system/subscription"},
    ]


def ensure_private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return private_directory(path.resolve(strict=True))


def supervised_report(binding, state, view, ledger):
    task = binding.task
    profiles = {p.id: {"agent": p.agent, "model": p.model, "effort": p.effort, "group": p.group}
                for p in task.profiles}
    pending = state.get("pending") or {}
    return {**public_state(task, state), "run": binding.run, "task": task.key, "worktree_id": binding.worktree_id,
            "failback": task.failback, "authority": "dedicated_coordinator",
            "pending_since": pending.get("created_at"), "pending_age_seconds": state.get("pending_age_seconds"),
            "route_kind": pending.get("route_kind"),
            "checkpoint_ready": bool(view and view.safe and view.checkpoint),
            "owner": view.owner if view else None,
            "requested": profiles.get(view.profile) if view else None,
            "target_config": profiles.get(state.get("desired")),
            "effective": profiles.get(view.profile) if view else None,
            "surface": view.surface if view else None,
            "checkpoint": view.checkpoint if view else None,
            "adopted": (view.adopted if view else None) or state.get("adopted"),
            "action": pending.get("action"), "refusal": state.get("refusal"),
            "pending_operation": pending.get("operation_id"), "pending_request": pending.get("request_id"),
            "history": recent_events(ledger.db, task.key)}


def ledger_status(bucket, task):
    """Read one task's recorded status from a bucket's ledger without locking or writing it."""
    database = bucket / "ledger" / "supervisor.sqlite3"
    if not database.exists():
        return None
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as db:
        row = db.execute("SELECT state FROM task WHERE key=?", (task,)).fetchone()
    return json.loads(row[0]).get("status") if row else None


def enrolled_elsewhere(data_root, tree, worktree_id=None):
    """Return an unfinished task already enrolled for this worktree in either resident bucket."""
    for bucket in ("supervised", "bot-supervised"):
        path = data_root / bucket / "enrollment.json"
        if not path.exists():
            continue
        document = json.loads(read_private(path, 262_144))
        for item in document.get("tasks") or []:
            if not isinstance(item, dict) or not isinstance(item.get("worktree"), str):
                continue
            same = (os.path.realpath(item["worktree"]) == os.path.realpath(tree)
                    or (worktree_id is not None and item.get("worktree_id") == worktree_id))
            if same and ledger_status(data_root / bucket, item.get("task")) != "completed":
                return bucket, item.get("task")
    return None


def enroll_supervised(args):
    tree = absolute(args.worktree)
    if not tree.is_dir():
        raise Hold("The enrolled worktree path must be an existing directory")
    objective = label(args.objective_file.read_text(encoding="utf-8") if args.objective_file else args.objective).strip()
    profiles = json.loads(args.profiles_json.read_text(encoding="utf-8")) if args.profiles_json else default_supervised_profiles()
    if not isinstance(profiles, list) or not profiles:
        raise Hold("Expected a nonempty list of profiles for enrollment")
    profile_root = args.profile_dir or Path(os.environ.get("ORCA_USER_DATA_PATH") or Path.home() / "Library/Application Support/orca")
    supervised_dir = profile_root / "plugins-data" / "local.delivery-control" / "supervised"
    slug = hashlib.sha256(f"{tree}:{objective}:{time.time_ns()}".encode()).hexdigest()[:12]
    checkpoint_dir = supervised_dir / "checkpoints" / f"task-{slug}"
    if args.dry_run:
        return {
            "dry_run": True, "worktree": str(tree), "preset": args.preset, "failback": args.failback,
            "enrollment_path": str(supervised_dir / "enrollment.json"),
            "checkpoint_directory": str(checkpoint_dir), "profiles": profiles,
        }
    current, _ = orca_command("worktree", "show", "--worktree", f"path:{tree}")
    wt = current.get("worktree") or {}
    worktree_id = label(wt.get("id"))
    if wt.get("hostId") != "local" or wt.get("isArchived") or wt.get("isBare"):
        raise Hold("The worktree must be an active local Orca worktree")
    if enrolled_elsewhere(supervised_dir.parent, tree, worktree_id):
        raise Hold("This worktree already has an unfinished enrolled task. Finish or remove it before adding another")
    ensure_private_dir(supervised_dir)
    ensure_private_dir(supervised_dir / "checkpoints")
    checkpoint_dir = ensure_private_dir(checkpoint_dir)
    terminals, _ = orca_command("terminal", "list", "--worktree", f"path:{tree}")
    existing = [row for row in terminals.get("terminals", [])
                if row.get("title") == COORDINATOR_TITLE and row.get("worktreeId") == worktree_id
                and row.get("connected") is True and row.get("writable") is True and not row.get("orphaned")]
    if existing:
        coord = existing[0]
    else:
        created, _ = orca_command("terminal", "create", "--worktree", f"path:{tree}", "--title", COORDINATOR_TITLE)
        coord = created.get("terminal") or created
    handle = label(coord.get("handle"))
    tab_id = label(coord.get("tabId"))
    leaf_id = label(coord.get("leafId"))
    run_res, _ = orca_command("orchestration", "run-create", "--objective", objective, "--from", handle)
    run_id = label((run_res.get("run") or run_res).get("id"))
    spec_text = task_spec(objective, checkpoint_dir)
    task_res, _ = orca_command("orchestration", "task-create", "--run", run_id, "--spec", spec_text, "--from", handle)
    task_id = label((task_res.get("task") or task_res).get("id"))
    entry = {
        "task": task_id, "run": run_id, "worktree_id": worktree_id, "worktree": str(tree),
        "objective": objective, "checkpoint_directory": str(checkpoint_dir),
        "preset": label(args.preset), "profiles": profiles,
        "failback": args.failback, "cooldown_seconds": args.cooldown_seconds, "poll_seconds": args.poll_seconds,
        "coordinator": {"tab_id": tab_id, "leaf_id": leaf_id},
    }
    enrollment_path = supervised_dir / "enrollment.json"
    if enrollment_path.exists():
        existing_doc = json.loads(read_private(enrollment_path, 262_144))
        tasks = list(existing_doc.get("tasks") or [])
    else:
        tasks = []
    tasks.append(entry)
    doc = {"schema": 1, "tasks": tasks}
    fd = os.open(enrollment_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(doc, stream, indent=2)
        stream.write("\n")
    os.chmod(enrollment_path, 0o600)
    return {"enrolled": True, "enrollment_path": str(enrollment_path), "entry": entry}


def run(args, emit):
    if args.command == "supervised-enroll":
        emit(enroll_supervised(args))
        return
    if args.command == "supervised-history":
        if not args.state:
            raise Hold("Select the existing private supervisor state directory")
        database = private_directory(absolute(args.state)) / "supervisor.sqlite3"
        info = database.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Hold("Supervisor history requires a private regular ledger file")
        with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as db:
            emit(recent_events(db))
        return
    if args.command == "supervised-resolve":
        if not args.state:
            raise Hold("Select the existing private supervisor state directory")
        bindings = {b.task.key: b for b in read_enrollment(args.enrollment, hold_conflicts=True)}
        if args.task not in bindings:
            raise Hold("The task is not in this enrollment")
        ledger = Journal(args.state)
        try:
            emit(resolve_pending(ledger, NativeOrca(tuple(bindings.values())), bindings[args.task],
                                 time.time, args.clear))
        finally:
            ledger.close()
        return
    if args.command == "supervised-spec":
        objective = args.objective_file.read_text().strip()
        instructions = label(args.instructions_file.read_text().strip()) if args.instructions_file else ""
        sys.stdout.write(task_spec(label(objective), checkpoint_directory(args.checkpoint_directory), instructions))
        return
    if args.command == "supervised-checkpoint":
        emit(make_checkpoint(args))
        return
    if args.report and not args.once:
        raise Hold("--report requires --once")
    bindings = read_enrollment(args.enrollment, hold_conflicts=True)
    if args.bot_only and not all(b.bot for b in bindings):
        raise Hold("The Bot supervisor requires schema 2 dispatch enrollments")
    adapter = ReportingOrca(bindings) if args.report else NativeOrca(bindings)
    if not args.apply:
        tasks = []
        for binding in bindings:
            view = adapter.inspect(binding.task)
            tasks.append(public_state(binding.task, {"status": view.status, "profile": view.profile}))
        if args.report:
            emit({"tasks": tasks})
        else:
            for task in tasks:
                emit(task)
        return
    if args.state is None:
        raise Hold("Provide one private --state directory for this local supervisor")
    if any(b.bot for b in bindings) and args.state.resolve() != (args.enrollment.resolve().parent / "ledger"):
        raise Hold("Use the single ledger beside the Bot enrollment")
    if any(binding.coordinator is None and not binding.bot for binding in bindings):
        raise Hold("Applied enrollments require a dedicated coordinator pane for each task")
    ledger = Journal(args.state)
    controller = Supervisor(ledger, adapter, time.time)
    conflicts = open_conflicts(ledger, bindings)
    last = {}
    try:
        for binding in bindings:
            if binding.bot:
                bind_bot_ledger(binding.directory, args.state)
        while True:
            tasks = []
            for binding in bindings:
                task = binding.task
                if args.report:
                    adapter.last_view = None
                reconciled, admitted = reconcile_reserved(controller, args.state, binding, conflicts)
                result = public_state(task, reconciled)
                if not admitted:
                    result = held_report(binding, reconciled) if args.report else dict(
                        result, task=task.key, worktree_id=binding.worktree_id)
                elif binding.bot and args.report:
                    authority = "unverified"
                    if adapter.last_view and adapter.last_view.status != "completed":
                        try:
                            adapter.preflight(task)
                            authority = "owning_coordinator"
                        except Hold:
                            authority = "coordinator_required"
                    result = bot_report(binding, reconciled, adapter.last_view, ledger, authority)
                elif binding.bot:
                    result["worktree_id"] = binding.worktree_id
                elif args.report:
                    result = supervised_report(binding, reconciled, adapter.last_view, ledger)
                if args.report:
                    tasks.append(result)
                elif result != last.get(task.key):
                    emit(result)
                    sys.stdout.flush()
                    last[task.key] = result
            if args.once:
                if args.report:
                    emit({"tasks": tasks, "events": recent_events(ledger.db)})
                return
            time.sleep(5)
    finally:
        ledger.close()
