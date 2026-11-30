"""Enrollment, checkpoint publication and the local supervisor service entry point."""

import hashlib
import json
from pathlib import Path
import re
import sys
import time

from .native_reconciler import Binding, NativeOrca, orca_command, publish, task_spec
from .reconciler import Journal, Profile, Supervisor, Task, encoded
from .store import Hold
from .supervised import private_directory, read_private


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


def read_enrollment(path):
    payload = json.loads(read_private(path, 262_144))
    if not isinstance(payload, dict) or payload.get("schema") != 1 or not payload.get("tasks"):
        raise Hold("Expected a nonempty schema 1 enrollment")
    bindings = []
    for item in payload["tasks"]:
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
        pin = hashlib.sha256(encoded(item).encode()).hexdigest()
        task = Task(label(item["task"]), label(item["preset"]), profiles,
                    delay(item.get("cooldown_seconds", 120), 0, 3600),
                    delay(item.get("poll_seconds", 60), 15, 3600), pin)
        pane = item.get("coordinator")
        identity = (label(pane["tab_id"]), label(pane["leaf_id"])) if pane is not None else None
        bindings.append(Binding(task, label(item["run"]), label(item["worktree_id"]), tree, directory,
                                objective, identity))
    for values in ([b.task.key for b in bindings], [b.directory for b in bindings]):
        if len(set(values)) != len(values):
            raise Hold("Each task and checkpoint directory must be enrolled only once")
    return tuple(bindings)


def add_commands(commands):
    spec = commands.add_parser("supervised-spec", help="Print an Orca task spec for the checkpointed supervisor")
    spec.add_argument("--objective-file", type=Path, required=True)
    spec.add_argument("--checkpoint-directory", required=True)
    checkpoint = commands.add_parser("supervised-checkpoint", help="Publish a private content-addressed checkpoint")
    checkpoint.add_argument("--checkpoint-directory", required=True)
    checkpoint.add_argument("--dispatch", required=True)
    checkpoint.add_argument("--file", type=Path, required=True)
    checkpoint.add_argument("--adopted")
    serve = commands.add_parser("supervised-serve", help="Run the local controller for enrolled Orca tasks")
    serve.add_argument("--enrollment", type=Path, required=True)
    serve.add_argument("--once", action="store_true")
    serve.add_argument("--report", action="store_true", help="Emit one JSON snapshot with --once")
    serve.add_argument("--apply", action="store_true", help="Authorize native starts and stops for this enrollment")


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
    binding = Binding(task, label(dispatch.get("runId")), label(worker.get("worktreeId")), tree, directory,
                      label(payload.get("objective")))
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


def public_state(task, result):
    return {"preset": task.preset, **{key: result[key] for key in
            ("status", "profile", "desired", "reason") if key in result}}


def run(args, emit):
    if args.command == "supervised-spec":
        objective = args.objective_file.read_text().strip()
        sys.stdout.write(task_spec(label(objective), checkpoint_directory(args.checkpoint_directory)))
        return
    if args.command == "supervised-checkpoint":
        emit(make_checkpoint(args))
        return
    if args.report and not args.once:
        raise Hold("--report requires --once")
    bindings = read_enrollment(args.enrollment)
    adapter = NativeOrca(bindings)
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
    if any(binding.coordinator is None for binding in bindings):
        raise Hold("Applied enrollments require a dedicated coordinator pane for each task")
    ledger = Journal(args.state)
    controller = Supervisor(ledger, adapter, time.time)
    last = {}
    try:
        while True:
            tasks = []
            for binding in bindings:
                task = binding.task
                result = public_state(task, controller.reconcile(task))
                if args.report:
                    tasks.append(result)
                elif result != last.get(task.key):
                    emit(result)
                    sys.stdout.flush()
                    last[task.key] = result
            if args.once:
                if args.report:
                    emit({"tasks": tasks})
                return
            time.sleep(5)
    finally:
        ledger.close()
