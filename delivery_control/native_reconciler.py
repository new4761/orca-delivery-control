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
import time
from typing import Optional

from . import live, muse, orca_source, supervised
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
    bot: Optional[str] = None
    item: Optional[int] = None
    instructions: str = ""
    preset_revision: Optional[int] = None

    @property
    def spec(self):
        return task_spec(self.objective, self.directory, self.instructions)


def task_spec(objective, directory, instructions=""):
    if instructions:
        objective = objective.strip() + "\n\nPreset instructions:\n" + instructions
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


def request_id(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", value):
        return value
    return None


class UncertainMutation(Hold):
    def __init__(self, id_):
        super().__init__("Native mutation outcome requires readback")
        self.request_id = id_


class NativeRefusal(Hold):
    """Orca rejected a worker mutation with an error code and no admitted request ID.

    The intent is still kept: only native readback or an operator can resolve it.
    """
    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


def orca_command(*args, timeout=12, current_caller=False):
    # The controller runs as the local coordinator without adopting an agent's capability.
    selector = () if args == ("account", "list") else ("--environment", "local")
    args = (*args, *selector, "--json")
    if args[0] == "orchestration":
        args = (*args, "--full")
    env = None if current_caller else {k: v for k, v in os.environ.items()
                                       if not k.startswith("ORCA_") or k == "ORCA_USER_DATA_PATH"}
    try:
        proc = subprocess.run([os.environ.get("ORCA_CLI_COMMAND") or "orca", *args], cwd=tempfile.gettempdir(), env=env,
                              capture_output=True, timeout=timeout)
        reply = json.loads(proc.stdout)
        if proc.returncode or reply.get("ok") is not True:
            code = (reply.get("error") or {}).get("code") or (reply.get("result") or {}).get("failedStage")
            data = (reply.get("error") or {}).get("data") or {}
            native_id = request_id(data.get("orchestrationRequestId"))
            if native_id and args[:2] in (("orchestration", "worker-stop"), ("orchestration", "worker-start")):
                raise UncertainMutation(native_id)
            if isinstance(code, str) and re.fullmatch(r"[a-zA-Z_]{1,60}", code):
                refused = (args[:2] in (("orchestration", "worker-stop"), ("orchestration", "worker-start"))
                           and (reply.get("error") or {}).get("code") == code)
                if refused:
                    raise NativeRefusal(f"Orca {args[0]} {args[1]}: {code}", code)
                raise Hold(f"Orca {args[0]} {args[1]}: {code}")
            raise Hold("Orca did not confirm the native operation")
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
    with tempfile.NamedTemporaryFile(dir=directory, mode="wb") as temp:
        temp.write(body.encode())
        temp.flush()
        os.fsync(temp.fileno())
        try:
            os.link(temp.name, path)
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


def structured_yield(record, binding, runtime, profile):
    """Check the managed chat's native state when there is no terminal wait probe."""
    worker = record["worker"]
    resources = worker.get("residualResources") or []
    if (len(resources) != 1 or not isinstance(resources[0], dict)
            or (worker["startOptions"].get("mode") or {}).get("mode") != "structured"
            or not isinstance(resources[0].get("sessionId"), str)):
        return False
    sid = resources[0]["sessionId"]
    selector = "orca_session_id:" + sid
    history, h_runtime = orca_command("agent", "read", selector, "--limit", "1")
    places, p_runtime = orca_command("agent", "show", selector)
    rows = places.get("places") or []
    entries = history.get("entries") or []
    return (runtime == h_runtime == p_runtime and history.get("orcaSessionId") == places.get("orcaSessionId") == sid
            and history.get("kind") == places.get("kind") == "chat" and history.get("source") == "chat"
            and history.get("agent") == profile.agent and history.get("state") == "done"
            and len(entries) == 1 and entries[0].get("kind") == "message" and entries[0].get("role") == "assistant"
            and len(rows) == 1 and rows[0].get("orcaSessionId") == sid and rows[0].get("hostId") == "local"
            and rows[0].get("worktreeId") == binding.worktree_id and rows[0].get("agent") == profile.agent
            and rows[0].get("state") == "done")


def stop_evidence(receipt):
    # The local worker-stop contract omits helpers when the list is empty.
    return {"dispatch": receipt.get("dispatchId"), "process_action": receipt.get("processAction"),
            "state": receipt.get("state"), "helpers_clear": receipt.get("helpers", []) == []
            and not any(receipt.get(k) for k in ("helperWarning", "helperStopError", "lastError"))}


def native_receipt(action, result, request=None):
    receipt = stop_evidence(result) if action == "stop" else {
        "dispatch": result.get("dispatchId"), "state": result.get("state")}
    native_id = request_id((result.get("mutation") or {}).get("requestId")) or request
    if native_id:
        receipt["request_id"] = native_id
    return receipt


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
        if status == "completed" and not binding.bot:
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
        if binding.bot:
            item, item_runtime = orca_command("bot", "item", "show", str(binding.item))
            item = item.get("item") or {}
            links = {link.get("ref") for link in item.get("links", []) if link.get("kind") == "dispatch"}
            if (item_runtime != runtime or item.get("number") != binding.item
                    or (item.get("owner") or {}).get("botId") != binding.bot
                    or attempts[-1] != task.source_dispatch or not set(attempts).issubset(links)):
                raise Hold("Native Bot/item and enrolled dispatch lineage could not be verified")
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
        if binding.bot and any(not isinstance(launch.get(kind), dict)
                               or set(launch[kind]) - {"agent", "model", "effort"}
                               for kind in ("requested", "effective")):
            raise Hold("The worker has launch settings outside the pinned Bot profile")
        profiles = [p for p in task.profiles if all(
            (launch.get(kind) or {}).get(field) == value
            for kind in ("requested", "effective")
            for field, value in (("agent", p.agent), ("model", p.model), ("effort", p.effort))
        )]
        if len(profiles) != 1:
            raise Hold("Native worker does not match an exact pinned profile")
        profile = profiles[0]
        mode = options.get("mode")
        surface = {"structured": "Chat", "terminal": "Terminal"}.get(mode.get("mode")) if isinstance(mode, dict) else None
        if binding.bot:
            gates, gate_runtime = orca_command("orchestration", "gate-list", "--task", task.key, "--run", binding.run)
            if (gate_runtime != runtime or gates.get("runId") != binding.run
                    or not isinstance(gates.get("gates"), list)
                    or any(g.get("status") != "resolved" for g in gates["gates"])):
                raise Hold("The enrolled task has unverified decision gates")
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
        if status == "completed":
            if dispatch.get("status") != "completed" or not dispatch.get("completedAt"):
                raise Hold("Native completion lacks a matching dispatch receipt")
            return View("completed", last=dispatch_id, profile=profile.id, predecessor=previous,
                        adopted=adopted, surface=surface)
        stopped_task = (binding.bot and status == "blocked" and not native.get("dispatch_id")
                        and not native.get("assignee_handle") and worker.get("state") == "stopped")
        if (status == "failed" or stopped_task) and dispatch.get("status") == "failed":
            orca_source.verify_exit(record, dispatch_id, profile.agent,
                                    allow_released_terminal_record=bool(binding.bot))
            return View("failed", last=dispatch_id, profile=profile.id, predecessor=previous,
                        checkpoint=digest, safe=bool(digest), adopted=adopted, surface=surface)
        resource = record.get("terminalResource") or {}
        if not (status == "dispatched" and native.get("dispatch_id") == dispatch_id and supervised.running(record)
                and resource.get("ownerDispatchId") == dispatch_id and resource.get("ownershipState") == "owned"
                and not record.get("handedOnTo")):
            raise Hold("Orca did not prove an exclusive live owner")
        projection = record.get("projection") or {}
        stage, liveness = projection.get("stage") or {}, projection.get("liveness") or {}
        clean = worker.get("residualResources") == [] or (binding.bot and orca_source.only_agent_terminal(worker, resource))
        safe = (bool(digest) and stage.get("activity") == "done" and not stage.get("backgroundWait")
                and (projection.get("evidence") or {}).get("liveStatus") == "fresh"
                and liveness.get("verdict") == "live" and liveness.get("source") == "execution_host"
                and clean)
        if binding.bot:
            observation = record.get("observation") or {}
            attention = projection.get("attention") or {}
            safe = (safe and attention.get("requiresAction") is False and attention.get("categories") == []
                    and (observation["agentWait"] is None if "agentWait" in observation else
                         structured_yield(record, binding, runtime, profile)))
        return View("dispatched", dispatch_id, dispatch_id, profile.id, previous, digest, safe, adopted, surface)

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
        if binding.bot:
            # Use only the real caller supplied by Orca, never a borrowed --from handle.
            reply, runtime = orca_command("orchestration", "run-current", current_caller=True)
            if (reply.get("run") or {}).get("id") != binding.run:
                raise Hold("Caller is not the enrolled run coordinator")
            cursor, seen = None, set()
            while True:
                more = ("--cursor", cursor) if cursor else ()
                here, here_runtime = orca_command("bot", "item", "list", "--here", "--limit", "100", *more,
                                                  current_caller=True)
                if here_runtime != runtime or here.get("botId") != binding.bot:
                    raise Hold("Caller does not own the enrolled Bot item in this chat")
                if any(row.get("number") == binding.item for row in here.get("items", [])):
                    break
                cursor = here.get("nextCursor")
                if not isinstance(cursor, str) or not cursor or cursor in seen:
                    raise Hold("Caller does not own the enrolled Bot item in this chat")
                seen.add(cursor)
            _, task_runtime = self.read(binding)
            if task_runtime != runtime:
                raise Hold("Orca restarted during coordinator preflight")
            return
        _, coordinator_runtime = self.coordinator(binding)
        _, task_runtime = self.read(binding)
        if task_runtime != coordinator_runtime:
            raise Hold("Orca restarted before dispatch")

    def recorded_receipt(self, action, request):
        if not request_id(request):
            return None
        result, _ = orca_command("orchestration", "request-show", "--request", request, current_caller=True)
        method = {"stop": "orchestration.workerStop", "start": "orchestration.workerStart"}[action]
        receipt = result.get("receipt")
        if (result.get("requestId") == request and result.get("state") == "completed"
                and result.get("method") == method and isinstance(receipt, dict)
                and isinstance(receipt.get("dispatchId"), str) and receipt["dispatchId"]
                and ((receipt.get("mutation") or {}).get("requestId") in (None, request))):
            return native_receipt(action, receipt, request)
        return None

    def stop(self, task, dispatch, checkpoint):
        current = self.inspect(task)
        if current.owner != dispatch or not current.safe or current.checkpoint != checkpoint:
            raise Hold("Exact source ownership or checkpoint changed before stopping")
        if task.source_dispatch:
            self.preflight(task)
        receipt, _ = orca_command("orchestration", "worker-stop", "--dispatch", dispatch, timeout=60,
                                  current_caller=bool(task.source_dispatch))
        return native_receipt("stop", receipt)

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
        if binding.bot:
            self.preflight(task)
            if not previous or self.probe(profile).status != "healthy":
                raise Hold("Native retry needs a fenced predecessor and fresh target allowance")
            args += ["--item", str(binding.item)]
            receipt, _ = orca_command("orchestration", "worker-start", *args, timeout=90, current_caller=True)
            return native_receipt("start", receipt)
        coordinator, coordinator_runtime = self.coordinator(binding)
        _, task_runtime = self.read(binding)
        if task_runtime != coordinator_runtime:
            raise Hold("Orca restarted before dispatch")
        args += ["--from", coordinator]
        receipt, _ = orca_command("orchestration", "worker-start", *args, timeout=90)
        return native_receipt("start", receipt)

    def probe(self, profile):
        policy = {"five_hour": "failover", "weekly": "failover"}
        if (profile.agent == "muse" and profile.group == "local/muse/system/subscription"
                and any(profile in b.task.profiles for b in self.bindings.values())):
            try:
                with tempfile.TemporaryDirectory() as cwd:
                    env = live.subscription_env()
                    payload = muse.read_allowance(cwd, env)
                    allowance = payload.get("allowance") or {}
                    if allowance.get("source") != "mint" or not allowance.get("tier"):
                        return Observation("unknown")
                    decision = live.muse_cli_quota(payload, policy, time.time())
                    if decision["status"] == "ready" and muse.supports_subscription_profile(
                            cwd, env, profile.model, profile.effort):
                        return Observation("healthy")
                    if decision["status"] == "failover" and decision.get("exhausted"):
                        return Observation("quota_exhausted", decision.get("recheck_at"))
            except (ValueError, KeyError, TypeError, AttributeError, OSError, Hold, subprocess.SubprocessError):
                pass
            return Observation("unknown")
        if profile.agent == "codex" and profile.group == "local/codex/default/base":
            if not profile.model or not profile.effort:
                return Observation("unknown")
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
            with tempfile.TemporaryDirectory() as cwd:
                signal = live.codex_observation(cwd, policy, profile.model, profile.effort)
        elif profile.agent == "muse" and (profile.model, profile.group) == (
                live.MODELS["muse"], "local/muse/default/base"):
            # The current native allowance read does not prove account and billing scope.
            return Observation("unknown")
        else:
            return Observation("unknown")
        if signal["status"] == "ready":
            return Observation("healthy")
        if signal["status"] == "failover" and signal.get("exhausted"):
            return Observation("quota_exhausted", signal.get("recheck_at"))
        return Observation("unknown")
