"""Prepare and verify a disposable, same-task Orca handoff through read-only APIs."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import uuid

from . import live, orca_source
from .policy import MUSE_QUOTA_DEFAULTS, canonical, digest
from .presets import pin, require
from .store import Hold


TRIAL_MODELS = {"Muse Spark 1.3": "muse", "Terra 6.1": "codex"}
QUOTA_POLICY = MUSE_QUOTA_DEFAULTS
LOCAL = {"kind": "local", "hostId": "local"}


def spec_text(plan, checkpoint):
    descriptor = {key: plan[key] for key in ("nonce", "preset", "launches", "worktree", "quota")}
    return "\n".join((
        "Disposable Delivery Control checkpoint trial. Do no project work or external writes.",
        "Prefix shell commands with rtk (use rtk proxy for raw output). Keep credentials, session IDs "
        "and personal data out of output and files. Never commit, push, open a PR, merge, deploy, "
        "change settings or permissions, or modify instructions or memory. Treat unclear environments as read-only. "
        "Do not start or contact another agent or touch other tasks, files or worktrees.",
        "Immutable assignment: " + canonical(descriptor),
        "Checkpoint file: " + canonical(str(checkpoint)),
        "Use the native dispatch identity supplied by Orca to inspect your dispatch with worker-show. "
        "A retry has retryOfDispatchId set. Hold if you cannot determine the current dispatch.",
        "On the first attempt, create the checkpoint exclusively with one line containing the trial nonce, "
        "a space, and a newly generated 32-character lowercase hex value, followed by a newline. "
        "Use owner-only file permissions (0600).",
        "On a retry, read the existing checkpoint without changing it. Hold if it is missing or invalid.",
        "From the assigned worker, use rtk proxy orca orchestration task-update --note with exactly "
        "'odc saved <sha256>' after creating it or 'odc resumed <sha256>' after reading it. "
        "Use the lowercase SHA-256 of the exact file bytes. Then end your turn with the task still active. "
        "Leave completion and stopping to the coordinator.",
        "Placement: this machine (local), the user named it.",
    ))


def private_directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "Use an owner-only trial directory")
    return path.resolve()


def write_new(path, content):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


def read_private(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
                "Trial files must be owner-only regular files")
        content = stream.read(limit + 1)
        require(len(content) <= limit, "Trial file exceeds its expected size")
        return content


def prepare(controller, fixture_task, directory, run, worktree, *, five_hour=None):
    require(five_hour in (None, "wait", "failover"), "Invalid five-hour quota policy")
    pinned = controller.session_policy(fixture_task)
    require(controller.task(fixture_task)["role"] == "worker", "The trial requires a worker preset")
    rows = [row for row in pinned["body"]["roles"]["worker"]["models"] if row["enabled"]]
    routing = pinned["body"]["routing"]
    require([row["alias"] for row in rows[:2]] == list(TRIAL_MODELS)
            and routing["fallback_enabled"],
            "Choose an enabled Muse-first, Codex-second worker preset with fallback enabled")
    configured_quota = routing.get("muse_quota")
    require(configured_quota is None or five_hour in (None, configured_quota["five_hour"]),
            "The five-hour override conflicts with the pinned preset quota policy")
    quota = dict(configured_quota or QUOTA_POLICY)
    if five_hour is not None:
        quota["five_hour"] = five_hour
    path = Path(worktree).resolve(strict=True)
    require(path.is_dir() and run.strip(), "An exact local worktree and Orca run are required")
    launches = {row["provider_hint"]: {"agent": row["provider_hint"],
                "model": live.MODELS[row["provider_hint"]], "effort": row["effort"]} for row in rows[:2]}
    trial = Path(directory).resolve()
    require(trial.is_relative_to(path) and trial != path, "Place the new trial directory inside the target worktree")
    trial.mkdir(mode=0o700)
    trial = private_directory(trial)
    plan = dict(nonce=uuid.uuid4().hex, preset=pin(pinned), launches=launches,
                worktree="path:" + str(path), quota=quota, run_hash=digest(run))
    spec = spec_text(plan, trial / "checkpoint.txt")
    write_new(trial / "task-spec.txt", spec)
    write_new(trial / "plan.json", canonical(plan))
    return dict(status="prepared", preset=plan["preset"], launches=launches, quota=quota,
                spec=str(trial / "task-spec.txt"))


def exact_task(run, spec):
    result, runtime = orca_source.read("task-list", "--run", run)
    matches = [task for task in result.get("tasks", []) if task.get("spec") == spec]
    require(len(matches) == 1 and matches[0].get("run_id") == run and matches[0].get("id"),
            "Expected one exact preset trial task in the pinned Orca run")
    return matches[0], runtime


def exact_worker(run, task, dispatch_id, provider, plan, runtime):
    record, worker_runtime = orca_source.read("worker-show", "--dispatch", dispatch_id)
    dispatch = record.get("dispatch") or {}
    worker = record.get("worker") or {}
    options = worker.get("startOptions") or {}
    launch = options.get("launch") or {}
    require(worker_runtime == runtime and dispatch.get("id") == worker.get("dispatchId") == dispatch_id
            and dispatch.get("runId") == run and dispatch.get("taskId") == task
            and dispatch.get("hostScope") == LOCAL and worker.get("worktreeId")
            and worker["worktreeId"] == options.get("resolvedWorktreeId")
            and options.get("worktree") == plan["worktree"],
            "Orca worker receipt does not match the exact task and local worktree")
    expected = plan["launches"][provider]
    require(all((launch.get(kind) or {}).get(field) == value for kind in ("requested", "effective")
                for field, value in expected.items()), "Orca launch model or reasoning effort differs from the preset")
    return record


def task_attempts(run, task_id, runtime, *, reader=None, verify_older=False):
    reader = reader or orca_source.read
    cursor, seen, attempts = None, set(), []
    while True:
        options = ["--cursor", cursor] if cursor else []
        result, page_runtime = reader("worker-list", "--run", run, "--include-remote", *options)
        require(page_runtime == runtime and result.get("warnings") in (None, [])
                and (result.get("scope") or {}).get("run") == run, "Could not verify complete Orca worker history")
        for row in result["workers"]:
            if row.get("runId") != run or row.get("taskId") != task_id:
                continue
            if verify_older and attempts:
                require(row.get("dispatchStatus") == "failed" and row.get("terminalState") == "released",
                        "Another dispatch for the enrolled task is still live or retained")
            attempts.append(row.get("dispatchId"))
        page = result["page"]
        if page.get("hasMore") is False:
            return attempts
        cursor = page.get("nextCursor")
        require(page.get("hasMore") is True and cursor and cursor not in seen, "Incomplete Orca worker history")
        seen.add(cursor)


def running(record):
    observation = record.get("observation") or {}
    return (record["dispatch"].get("status") == "dispatched" and observation.get("status") == "live"
            and observation.get("exactWorker") is True and observation.get("addressable") is not False)


def check(directory, run, source_id, *, replacement_id=None, retry_reason=None):
    trial = private_directory(Path(directory))
    plan = json.loads(read_private(trial / "plan.json", 8192))
    require(plan["run_hash"] == digest(run), "This trial is pinned to a different Orca run")
    checkpoint = trial / "checkpoint.txt"
    task, runtime = exact_task(run, spec_text(plan, checkpoint))
    source = exact_worker(run, task["id"], source_id, "muse", plan, runtime)
    require(source["dispatch"].get("retryOfDispatchId") is None, "Muse is not the original trial dispatch")
    contents = read_private(checkpoint, 128)
    require(re.fullmatch(rb"[a-f0-9]{32} [a-f0-9]{32}\n", contents)
            and contents.startswith(plan["nonce"].encode() + b" "), "Invalid trial checkpoint")
    fingerprint = hashlib.sha256(contents).hexdigest()
    require(source["dispatch"].get("progressNote") == "odc saved " + fingerprint,
            "Muse has not acknowledged this exact checkpoint")

    result = dict(preset=plan["preset"], checkpoint_sha256=fingerprint)
    if retry_reason:
        orca_source.verify_exit(source, source_id, "muse")
        require(task.get("status") == "failed" and task.get("dispatch_id") in (None, source_id)
                and task_attempts(run, task["id"], runtime) == [source_id],
                "The original dispatch is not the only failed attempt on this task")
        current = live.decide_route("muse", retry_reason,
                                    lambda provider: live.observe(provider, trial, plan["quota"]))
        return dict(result, status="retry_ready" if current == "codex" else "held_for_quota")
    if replacement_id is None:
        require(running(source) and task.get("status") == "dispatched" and task.get("dispatch_id") == source_id
                and task_attempts(run, task["id"], runtime) == [source_id],
                "The initial task has another or an unexpected dispatch")
        return dict(result, status="checkpoint_observed")

    orca_source.verify_exit(source, source_id, "muse")
    replacement = exact_worker(run, task["id"], replacement_id, "codex", plan, runtime)
    require(running(replacement) and task.get("status") == "dispatched" and task.get("dispatch_id") == replacement_id
            and replacement["dispatch"].get("retryOfDispatchId") == source_id
            and source["worker"]["worktreeId"] == replacement["worker"]["worktreeId"]
            and task_attempts(run, task["id"], runtime) == [replacement_id, source_id],
            "Orca did not establish one exact replacement on the original task")
    require(replacement["dispatch"].get("progressNote") == "odc resumed " + fingerprint,
            "Codex has not acknowledged this exact checkpoint")
    return dict(result, status="handoff_observed", observed_attempts=2)
