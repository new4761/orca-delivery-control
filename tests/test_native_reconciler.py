import json
from dataclasses import replace
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from delivery_control import native_reconciler as native
from delivery_control import supervisor_cli
from delivery_control.reconciler import Profile, Task
from delivery_control.store import Hold


class NativeAdapterTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "tree"
        self.root.mkdir()
        self.dir = self.root.parent / "checkpoint"
        self.dir.mkdir(mode=0o700)
        self.profile = Profile("p1", "codex", "gpt-6.1-terra", "high", "local/codex/default/base")
        self.other = Profile("p2", "muse", "muse-spark-1.3", "high", "local/muse/default/base")
        self.task = Task("task", "Teams", (self.profile, self.other))
        self.binding = native.Binding(self.task, "run", "tree", self.root, self.dir, "Add a README",
                                      ("coordinator-tab", "coordinator-leaf"))
        self.native = native.NativeOrca((self.binding,))
        self.rows = [dict(id="task", run_id="run", spec=self.binding.spec, status="dispatched",
                          dispatch_id="dispatch")]
        self.history = ["dispatch"]
        launch = dict(agent="codex", model="gpt-6.1-terra", effort="high")
        self.record = dict(
            dispatch=dict(id="dispatch", taskId="task", runId="run", status="dispatched",
                          hostScope={"kind": "local", "hostId": "local"}, retryOfDispatchId=None),
            worker=dict(dispatchId="dispatch", worktreeId="tree", residualResources=[],
                        startOptions=dict(worktree=f"path:{self.root}", resolvedWorktreeId="tree",
                                          launch=dict(requested=dict(launch), effective=dict(launch)))),
            observation=dict(status="live", exactWorker=True, addressable=True),
            terminalResource=dict(ownerDispatchId="dispatch", ownershipState="owned"),
            projection=dict(stage=dict(activity="done"), evidence=dict(liveStatus="fresh"),
                            liveness=dict(verdict="live", source="execution_host")),
        )
        self.commands = []
        self.tree = "a" * 64
        patches = [patch.object(native, "orca_command", side_effect=self.read),
                   patch.object(native, "worktree_fingerprint", side_effect=lambda _: self.tree)]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        payload = dict(objective="Add a README", progress="One change", completed=["file added"],
                       pending=["check formatting"], tests=["readme check"], blockers=[],
                       next_action="Check formatting", uncommitted=["README.md"])
        self.digest = native.publish(self.binding, self.dir, "dispatch", payload, None)
        self.record["dispatch"]["progressNote"] = "odc checkpoint " + self.digest

    def read(self, *args, **kwargs):
        self.commands.append(args)
        if args[:3] == ("bot", "item", "show"):
            return {"item": {"number": 41, "owner": {"botId": "bot"},
                             "links": [{"kind": "dispatch", "ref": "dispatch"}]}}, "runtime"
        if args[:2] == ("orchestration", "gate-list"):
            return {"runId": "run", "gates": []}, "runtime"
        if args[0] == "worktree":
            return {"worktree": {"id": "tree", "path": str(self.root), "hostId": "local"}}, "runtime"
        if args == ("account", "list"):
            return {"codex": {"activeAccountId": None, "activeAccountIdsByRuntime": {"host": None},
                              "systemDefault": {"hasAuth": True, "authKind": "oauth"}}}, "runtime"
        if args[:2] == ("terminal", "list"):
            return {"terminals": [dict(tabId="coordinator-tab", leafId="coordinator-leaf", handle="coordinator",
                                       title=native.COORDINATOR_TITLE, worktreeId="tree",
                                       writable=True, connected=True)]}, "runtime"
        command = args[1]
        if command == "task-list":
            return {"tasks": self.rows}, "runtime"
        if command == "worker-show":
            return self.record, "runtime"
        if command == "worker-list":
            return dict(scope={"run": "run"}, warnings=[], page={"hasMore": False},
                        workers=[dict(dispatchId=k, taskId="task", runId="run", terminalState="released",
                                      dispatchStatus="failed") for k in self.history]), "runtime"
        if command in ("worker-stop", "worker-start"):
            return {}, "runtime"
        raise AssertionError(args)

    def test_needs_exact_checkpoint_fresh_activity_and_unchanged_worktree(self):
        view = self.native.inspect(self.task)
        self.assertTrue(view.safe)
        self.assertEqual(view.checkpoint, self.digest)
        self.record["projection"]["stage"]["activity"] = "working"
        self.assertFalse(self.native.inspect(self.task).safe)
        self.record["projection"]["stage"]["activity"] = "done"
        self.tree = "b" * 64
        self.assertIsNone(self.native.inspect(self.task).checkpoint)
        self.record["dispatch"]["progressNote"] = "odc checkpoint " + "b" * 64
        self.assertFalse(self.native.inspect(self.task).safe)

    def test_bot_stop_requires_revocation_release_and_no_other_created_resource(self):
        task = replace(self.task, source_dispatch="dispatch")
        adapter = native.NativeOrca((replace(self.binding, task=task, bot="bot", item=41),))
        self.rows[0].update(status="blocked", dispatch_id=None)
        self.record["dispatch"].update(status="failed", capabilityRevokedAt="now")
        terminal = dict(kind="terminal", role="agent", action="created", id="exact-terminal")
        self.record["worker"].update(state="stopped", agentTerminalHandle=terminal["id"],
                                     residualResources=[terminal])
        self.record["observation"].update(status="exited", addressable=False)
        self.record["terminalResource"].update(ownershipState="released", releaseState="released",
                                               terminalHandle=terminal["id"])
        view = adapter.inspect(task)
        self.assertTrue(view.safe)
        self.assertEqual((view.owner, view.checkpoint), (None, self.digest))
        with self.subTest("extra helper"):
            self.record["worker"]["residualResources"].append(dict(terminal, role="helper"))
            with self.assertRaises(Hold):
                adapter.inspect(task)
            self.record["worker"]["residualResources"].pop()
        with self.subTest("mismatched identity"):
            self.record["terminalResource"]["terminalHandle"] = "other"
            with self.assertRaises(Hold):
                adapter.inspect(task)

    def test_durable_operation_accepts_only_its_completed_native_method(self):
        key = "f6ad009c-6c7b-4cf2-a919-b38691c46dc8"
        original = dict(dispatchId="dispatch", state="stopped", processAction="closed_agent_terminal",
                        mutation={"requestId": key})
        reply = dict(requestId=key, state="completed", method="orchestration.workerStop", receipt=original)
        with patch.object(native, "orca_command", return_value=(reply, "runtime")) as read:
            value = self.native.recorded_receipt("stop", key)
            self.assertEqual((value["request_id"], value["dispatch"], value["helpers_clear"]), (key, "dispatch", True))
            read.assert_called_once_with("orchestration", "request-show", "--request", key, current_caller=True)
            self.assertIsNone(self.native.recorded_receipt("start", key))
            reply["state"] = "pending"
            self.assertIsNone(self.native.recorded_receipt("stop", key))

    def test_stop_receipt_distinguishes_omitted_helpers_from_failed_cleanup(self):
        receipt = dict(dispatchId="dispatch", state="stopped", processAction="closed_agent_terminal")
        self.assertEqual(native.stop_evidence(receipt), dict(dispatch="dispatch", state="stopped",
                         helpers_clear=True, process_action="closed_agent_terminal"))
        for fields in ({"helpers": ["helper"]}, {"helpers": None}, {"helperWarning": "retained"}):
            self.assertFalse(native.stop_evidence(dict(receipt, **fields))["helpers_clear"])

    def test_worker_can_publish_exact_objective_with_separate_preset_instructions(self):
        binding = replace(self.binding, instructions="Read only")
        self.rows[0]["spec"] = binding.spec
        checkpoint = json.loads((self.dir / (self.digest + ".json")).read_bytes())
        path = self.dir / "input.json"
        path.touch(mode=0o600)
        path.write_text(json.dumps({k: checkpoint[k] for k in native.CHECKPOINT_FIELDS}))
        args = SimpleNamespace(checkpoint_directory=str(self.dir), file=path, dispatch="dispatch", adopted=None)
        with patch.object(supervisor_cli, "orca_command", side_effect=self.read):
            self.assertEqual(supervisor_cli.make_checkpoint(args), {"checkpoint": self.digest})

    def test_copied_bot_enrollment_cannot_create_another_mutation_owner(self):
        ledger = self.dir.parent / "ledger"
        supervisor_cli.bind_bot_ledger(self.dir, ledger)
        supervisor_cli.bind_bot_ledger(self.dir, ledger)
        with self.assertRaises(Hold):
            supervisor_cli.bind_bot_ledger(self.dir, self.dir.parent / "copy" / "ledger")

    def test_revalidates_native_ownership_before_effects(self):
        with self.assertRaises(Hold):
            self.native.stop(self.task, "dispatch", "0" * 64)
        self.native.stop(self.task, "dispatch", self.digest)
        self.assertIn(("orchestration", "worker-stop", "--dispatch", "dispatch"), self.commands)
        self.record["observation"]["exactWorker"] = False
        with self.assertRaises(Hold):
            self.native.stop(self.task, "dispatch", self.digest)
        self.assertEqual(sum(args[:2] == ("orchestration", "worker-stop") for args in self.commands), 1)

    def test_native_retry_uses_same_task_exact_profile_and_released_source(self):
        self.rows[0].update(status="failed", dispatch_id=None)
        self.record["dispatch"].update(status="failed", capabilityRevokedAt="now")
        self.record["worker"]["state"] = "stopped"
        self.record["observation"].update(status="exited", addressable=False)
        self.record["terminalResource"].update(ownershipState="released", releaseState="released")
        self.native.start(self.task, self.other, "dispatch", self.digest)
        self.assertIn(("orchestration", "worker-start", "--run", "run", "--task", "task", "--worktree",
                       f"path:{self.root}", "--agent", "muse", "--model", "muse-spark-1.3",
                       "--effort", "high", "--retry-of", "dispatch", "--from", "coordinator"), self.commands)
        self.record["worker"]["residualResources"] = ["still running"]
        with self.assertRaises(Hold):
            self.native.start(self.task, self.other, "dispatch", self.digest)

    def test_stale_or_another_tasks_checkpoint_cannot_be_adopted(self):
        payload = json.loads((self.dir / (self.digest + ".json")).read_bytes())
        payload.pop("dispatch")
        payload.pop("worktree")
        payload.pop("worktree_fingerprint")
        payload.pop("adopted")
        digest = native.publish(self.binding, self.dir, "some-other-dispatch", payload, self.digest)
        self.record["dispatch"].update(progressNote="odc checkpoint " + digest)
        self.assertIsNone(self.native.inspect(self.task).checkpoint)

    def test_mismatched_preset_model_and_unexpected_history_fail_closed(self):
        self.record["worker"]["startOptions"]["launch"]["effective"]["model"] = "unexpected"
        with self.assertRaises(Hold):
            self.native.inspect(self.task)
        self.record["worker"]["startOptions"]["launch"]["effective"]["model"] = "gpt-6.1-terra"
        self.history.append("another")
        with self.assertRaises(Hold):
            self.native.inspect(self.task)


class WorktreeFingerprintTests(unittest.TestCase):
    def test_content_change_in_untracked_and_staged_files_invalidates_checkpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            tree = Path(directory).resolve()
            subprocess.run(["git", "-C", str(tree), "init", "-q"], check=True)
            file = tree / "README.md"
            file.write_text("First")
            initial = native.worktree_fingerprint(tree)
            self.assertEqual(native.worktree_fingerprint(tree), initial)
            file.write_text("Other")
            untracked = native.worktree_fingerprint(tree)
            self.assertNotEqual(untracked, initial)
            subprocess.run(["git", "-C", str(tree), "add", "README.md"], check=True)
            staged = native.worktree_fingerprint(tree)
            self.assertNotEqual(staged, untracked)
            file.write_text("Draft")
            self.assertNotEqual(native.worktree_fingerprint(tree), staged)
