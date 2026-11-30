"""Official Orca CLI adapter and checkpoint contract for supervised tasks."""

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile
from typing import Optional

from . import live, orca_source, supervised
from .reconciler import Observation, Task, View
from .store import Hold


FINGERPRINT = re.compile(r"[0-9a-f]{64}")
CHECKPOINT_FIELDS = {"objective", "progress", "completed", "pending", "tests", "blockers",
                     "next_action", "uncommitted"}
MAX_CHECKPOINT = 65_536
COORDINATOR_TITLE = "Delivery Control Coordinator"


@dataclass(frozen=True)
class Binding:
    task: Task
    run: str
    worktree_id: str
    worktree: Path
    directory: Path
    objective: str
    coordinator: Optional[tuple] = None

    @property
    def spec(self):
        return task_spec(self.objective, self.directory)


def task_spec(objective, directory):
    source = shlex.quote(str(Path(__file__).resolve().parents[1]))
    return "\n".join((
        objective.strip(),
        "",
        "This is an enrolled Delivery Control task. Use only the assigned worktree.",
        "Do not leave background processes, helpers, queued input, tool calls or external writes active.",
        f"Checkpoint directory: {directory}",
        "On retry, use Orca worker-show for your assigned dispatch and read its retryOfDispatchId. "
        "Read that predecessor's progressNote, which must be 'odc checkpoint <sha256>', "
        "and read and verify the matching <sha256>.json file in the checkpoint directory.",
        "Before editing on retry, report 'odc adopted <sha256>' through your Orca task-update --note. "
        "Preserve the original objective and continue from the checkpoint's next_action.",
        "At a safe boundary, finish all operations, create a 0600 JSON checkpoint input, and publish it using "
        f"rtk env PYTHONPATH={source} python3 -B -m delivery_control supervised-checkpoint "
        f"--checkpoint-directory {shlex.quote(str(directory))} --dispatch <exact dispatch> --file <private input>. "
        "Report 'odc checkpoint <sha256>' "
        "through your Orca task-update --note and end the turn without any further actions.",
        "The input JSON requires objective (exact original text), progress and next_action (strings), "
        "plus completed, pending, tests, blockers and uncommitted (arrays of strings). "
        "Keep secrets out of the checkpoint. Include the predecessor fingerprint as --adopted after a retry.",
        "When finished, complete the original Orca task and do not yield it for a retry.",
    ))


def orca_command(*args, timeout=12):
    # The controller runs as the local coordinator without adopting an agent's capability.
    selector = () if args == ("account", "list") else ("--environment", "local")
    args = (*args, *selector, "--json")
    if args[0] == "orchestration":
        args = (*args, "--full")
    env = {k: v for k, v in os.environ.items() if not k.startswith("ORCA_") or k == "ORCA_USER_DATA_PATH"}
    try:
        proc = subprocess.run(["orca", *args], cwd=tempfile.gettempdir(), env=env,
                              capture_output=True, check=True, timeout=timeout)
        reply = json.loads(proc.stdout)
        runtime = reply["_meta"]["runtimeId"]
        if reply["ok"] is True and isinstance(runtime, str) and runtime and isinstance(reply["result"], dict):
            return reply["result"], runtime
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        pass
    raise Hold("Orca did not return a verified local receipt")


def git(path, *args):
    try:
        return subprocess.run(["git", "--no-optional-locks", "-C", str(path), *args], check=True,
                              capture_output=True, timeout=8).stdout
    except (OSError, subprocess.SubprocessError):
        raise Hold("Could not verify the enrolled Git worktree") from None


def worktree_fingerprint(path):
    if Path(os.fsdecode(git(path, "rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve() != path:
        raise Hold("Checkpoint requires the root of the enrolled Git worktree")
    index = git(path, "ls-files", "--stage", "-z").split(b"\0")
    if any(entry.startswith(b"160000 ") for entry in index):
        raise Hold("Automatic checkpoints require a worktree without submodules")
    branch = git(path, "status", "--porcelain=v2", "--branch", "--untracked-files=no", "-z")
    patch = ("diff", "--no-ext-diff", "--no-textconv", "--binary")
    digest = hashlib.sha256()

    def add(value):
        digest.update(len(value).to_bytes(8, "big"))
        digest.update(value)

    for value in (branch, git(path, *patch, "--cached"), git(path, *patch)):
        add(value)
    untracked = git(path, "ls-files", "--others", "--exclude-standard", "-z").split(b"\0")
    for name in sorted(filter(None, untracked)):
        add(name)
        file = path / os.fsdecode(name)
        try:
            if not file.parent.resolve().is_relative_to(path):
                raise Hold("Untracked path changed during checkpoint inspection")
            info = file.lstat()
            add(str(stat.S_IMODE(info.st_mode)).encode())
            if stat.S_ISLNK(info.st_mode):
                add(b"link")
                add(os.fsencode(os.readlink(file)))
            elif stat.S_ISREG(info.st_mode):
                fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, "rb") as stream:
                    opened = os.fstat(stream.fileno())
                    if not stat.S_ISREG(opened.st_mode) or opened.st_ino != info.st_ino:
                        raise Hold("Untracked file changed during checkpoint inspection")
                    content = hashlib.sha256()
                    for chunk in iter(lambda: stream.read(131_072), b""):
                        content.update(chunk)
                    add(content.digest())
            else:
                raise Hold("Checkpoint contains an untracked special file or nested repository")
        except OSError:
            raise Hold("Untracked state could not be verified") from None
    return digest.hexdigest()


def validate_payload(payload, objective):
    if any(not isinstance(payload.get(key), str) or not payload[key].strip()
           for key in ("objective", "progress", "next_action")) or payload["objective"].strip() != objective.strip():
        raise Hold("Checkpoint objective and handoff text are missing or invalid")
    for key in CHECKPOINT_FIELDS - {"objective", "progress", "next_action"}:
        if not isinstance(payload.get(key), list) or any(not isinstance(item, str) for item in payload[key]):
            raise Hold("Checkpoint work, tests and changes must be lists of text")


def publish(binding, directory, dispatch, payload, adopted):
    if not isinstance(payload, dict) or set(payload) != CHECKPOINT_FIELDS or not dispatch:
        raise Hold("Invalid checkpoint document")
    validate_payload(payload, binding.objective)
    directory = supervised.private_directory(directory)
    if directory != binding.directory or directory.is_relative_to(binding.worktree):
        raise Hold("Use the enrolled checkpoint directory outside the Git worktree")
    if adopted is not None and not checkpoint_file(binding, adopted):
        raise Hold("The adopted checkpoint is not present in this task")
    payload = dict(payload, dispatch=dispatch, worktree=binding.worktree_id,
                   worktree_fingerprint=worktree_fingerprint(binding.worktree), adopted=adopted)
    body = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    if len(body.encode()) > MAX_CHECKPOINT:
        raise Hold("Checkpoint is too large")
    digest = hashlib.sha256(body.encode()).hexdigest()
    path = directory / (digest + ".json")
    try:
        supervised.write_new(path, body)
    except FileExistsError:
        if supervised.read_private(path, MAX_CHECKPOINT) != body.encode():
            raise Hold("Checkpoint file already has unexpected contents") from None
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return digest


def checkpoint_file(binding, digest):
    if not isinstance(digest, str) or not FINGERPRINT.fullmatch(digest):
        return None
    try:
        directory = supervised.private_directory(binding.directory)
        raw = supervised.read_private(directory / (digest + ".json"), MAX_CHECKPOINT)
        data = json.loads(raw)
        if (hashlib.sha256(raw).hexdigest() != digest or not isinstance(data, dict)
                or data.get("worktree") != binding.worktree_id):
            return None
        validate_payload(data, binding.objective)
        return data
    except (OSError, ValueError, TypeError, Hold):
        return None


class NativeOrca:
    def __init__(self, bindings):
        self.bindings = {binding.task.key: binding for binding in bindings}

    def read(self, binding):
        current, runtime = orca_command("worktree", "show", "--worktree", f"path:{binding.worktree}")
        tree = current.get("worktree") or {}
        if (tree.get("id") != binding.worktree_id or tree.get("path") != str(binding.worktree)
                or tree.get("hostId") != "local" or tree.get("isArchived") or tree.get("isBare")):
            raise Hold("The enrolled worktree is no longer the exact local worktree")

        tasks, task_runtime = orca_command("orchestration", "task-list", "--run", binding.run)
        matches = [row for row in tasks.get("tasks", []) if row.get("id") == binding.task.key]
        if (task_runtime != runtime or len(matches) != 1 or matches[0].get("run_id") != binding.run
                or matches[0].get("spec") != binding.spec):
            raise Hold("The enrolled native task or task spec changed")
        return matches[0], runtime

    def inspect(self, task):
        binding = self.bindings[task.key]
        native, runtime = self.read(binding)
        status = native.get("status")
        if status == "completed":
            return View("completed")
        if status == "pending":
            ready, ready_runtime = orca_command("orchestration", "task-list", "--run", binding.run, "--ready")
            if ready_runtime != runtime:
                raise Hold("Orca restarted during ownership readback")
            status = "ready" if any(row.get("id") == task.key for row in ready.get("tasks", [])) else "pending"
        with_reader = lambda command, *args: orca_command("orchestration", command, *args)
        attempts = supervised.task_attempts(binding.run, task.key, runtime, reader=with_reader, verify_older=True)
        if len(set(attempts)) != len(attempts) or not all(isinstance(row, str) and row for row in attempts):
            raise Hold("Orca returned ambiguous dispatch history")
        if not attempts:
            if native.get("dispatch_id") is not None or status in {"dispatched", "failed"}:
                raise Hold("Orca has no matching dispatch")
            return View(status)
        dispatch_id = attempts[0]
        if native.get("dispatch_id") not in (None, dispatch_id):
            raise Hold("Task and worker history disagree on ownership")
        previous = attempts[1] if len(attempts) > 1 else None
        record, worker_runtime = with_reader("worker-show", "--dispatch", dispatch_id)
        dispatch, worker = record.get("dispatch") or {}, record.get("worker") or {}
        options = worker.get("startOptions") or {}
        if (worker_runtime != runtime or dispatch_id != dispatch.get("id") or dispatch_id != worker.get("dispatchId")
                or binding.run != dispatch.get("runId") or task.key != dispatch.get("taskId")
                or dispatch.get("hostScope") != supervised.LOCAL or dispatch.get("retryOfDispatchId") != previous
                or worker.get("worktreeId") != binding.worktree_id
                or options.get("resolvedWorktreeId") != binding.worktree_id
                or options.get("worktree") != f"path:{binding.worktree}"):
            raise Hold("Native worker identity or predecessor could not be verified")
        launch = options.get("launch") or {}
        profiles = [p for p in task.profiles if all(
            (launch.get(kind) or {}).get(field) == value
            for kind in ("requested", "effective")
            for field, value in (("agent", p.agent), ("model", p.model), ("effort", p.effort))
        )]
        if len(profiles) != 1:
            raise Hold("Native worker does not match an exact pinned profile")
        profile = profiles[0]
        action, _, candidate = (dispatch.get("progressNote") or "").rpartition(" ")
        item = checkpoint_file(binding, candidate)
        digest, adopted = None, None
        if action == "odc checkpoint" and item and item.get("dispatch") == dispatch_id:
            if item.get("worktree_fingerprint") == worktree_fingerprint(binding.worktree):
                digest = candidate
            adopted = item.get("adopted")
        elif action == "odc adopted" and previous and item and item.get("dispatch") == previous:
            adopted = candidate
        if adopted:
            source = checkpoint_file(binding, adopted)
            if not previous or not source or source.get("dispatch") != previous:
                adopted = None
        if status == "failed" and dispatch.get("status") == "failed":
            orca_source.verify_exit(record, dispatch_id, profile.agent)
            return View("failed", last=dispatch_id, profile=profile.id, predecessor=previous,
                        checkpoint=digest, safe=bool(digest), adopted=adopted)
        resource = record.get("terminalResource") or {}
        if not (status == "dispatched" and native.get("dispatch_id") == dispatch_id and supervised.running(record)
                and resource.get("ownerDispatchId") == dispatch_id and resource.get("ownershipState") == "owned"
                and not record.get("handedOnTo")):
            raise Hold("Orca did not prove an exclusive live owner")
        projection = record.get("projection") or {}
        stage, liveness = projection.get("stage") or {}, projection.get("liveness") or {}
        safe = (bool(digest) and stage.get("activity") == "done" and not stage.get("backgroundWait")
                and (projection.get("evidence") or {}).get("liveStatus") == "fresh"
                and liveness.get("verdict") == "live" and liveness.get("source") == "execution_host"
                and worker.get("residualResources") == [])
        return View("dispatched", dispatch_id, dispatch_id, profile.id, previous, digest, safe, adopted)

    def coordinator(self, binding):
        reply, runtime = orca_command("terminal", "list", "--worktree", f"path:{binding.worktree}")
        if not binding.coordinator or reply.get("truncated"):
            raise Hold("The dedicated coordinator pane could not be verified")
        matches = [row for row in reply.get("terminals", []) if
                   (row.get("tabId"), row.get("leafId")) == binding.coordinator]
        if len(matches) != 1:
            raise Hold("The dedicated coordinator pane is missing or ambiguous")
        row = matches[0]
        if (row.get("title") != COORDINATOR_TITLE or row.get("worktreeId") != binding.worktree_id
                or row.get("connected") is not True or row.get("writable") is not True
                or row.get("orphaned") or not row.get("handle")):
            raise Hold("The dedicated coordinator pane is unavailable")
        return row["handle"], runtime

    def preflight(self, task):
        binding = self.bindings[task.key]
        _, coordinator_runtime = self.coordinator(binding)
        _, task_runtime = self.read(binding)
        if task_runtime != coordinator_runtime:
            raise Hold("Orca restarted before dispatch")

    def stop(self, task, dispatch, checkpoint):
        current = self.inspect(task)
        if current.owner != dispatch or not current.safe or current.checkpoint != checkpoint:
            raise Hold("Exact source ownership or checkpoint changed before stopping")
        orca_command("orchestration", "worker-stop", "--dispatch", dispatch, timeout=60)

    def start(self, task, profile, previous, checkpoint):
        binding = self.bindings[task.key]
        current = self.inspect(task)
        if previous:
            if (current.status != "failed" or current.last != previous or current.checkpoint != checkpoint
                    or not current.safe or current.owner is not None):
                raise Hold("Exact source did not exit with the expected worktree and checkpoint")
        elif current.status != "ready" or current.last is not None or current.owner is not None:
            raise Hold("Initial task is no longer ready and unassigned")
        args = ["--run", binding.run, "--task", task.key, "--worktree", f"path:{binding.worktree}",
                "--agent", profile.agent, "--model", profile.model]
        if profile.effort:
            args += ["--effort", profile.effort]
        if previous:
            args += ["--retry-of", previous]
        coordinator, coordinator_runtime = self.coordinator(binding)
        _, task_runtime = self.read(binding)
        if task_runtime != coordinator_runtime:
            raise Hold("Orca restarted before dispatch")
        args += ["--from", coordinator]
        orca_command("orchestration", "worker-start", *args, timeout=90)

    def probe(self, profile):
        policy = {"five_hour": "failover", "weekly": "failover"}
        if profile.agent == "codex" and (profile.model, profile.effort, profile.group) == (
                live.MODELS["codex"], live.CODEX_EFFORT, "local/codex/default/base"):
            accounts, _ = orca_command("account", "list")
            account = accounts.get("codex") or {}
            system = account.get("systemDefault") or {}
            if (account.get("activeAccountId") is not None
                    or (account.get("activeAccountIdsByRuntime") or {}).get("host") is not None):
                return Observation("unknown")
            if system.get("hasAuth") is not True:
                return Observation("authentication_required")
            if system.get("authKind") != "oauth":
                return Observation("unknown")
        elif profile.agent == "muse" and (profile.model, profile.group) == (
                live.MODELS["muse"], "local/muse/default/base"):
            # The current native allowance read does not prove account and billing scope.
            return Observation("unknown")
        else:
            return Observation("unknown")
        with tempfile.TemporaryDirectory() as cwd:
            signal = live.observe(profile.agent, cwd, policy)
        if signal["status"] == "ready":
            return Observation("healthy")
        if signal["status"] == "failover" and signal.get("exhausted"):
            return Observation("quota_exhausted", signal.get("recheck_at"))
        return Observation("unknown")
