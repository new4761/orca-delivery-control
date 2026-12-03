"""Issue #2: recover a native launch after restart without a second effect."""

from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

from delivery_control import native_reconciler as native, supervisor_cli
from delivery_control.native_reconciler import NativeRefusal, UncertainMutation
from delivery_control.reconciler import Journal, Profile, Supervisor, Task, View
from delivery_control.store import Hold
from tests.test_reconciler import OrcaFixture

REQUEST = "6f1c2a8e-0b7d-4c55-9a3e-2d4f6b8c1e90"


class Binding:
    def __init__(self, task):
        self.task = task


class LaunchRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.clock = 1000
        self.orca = OrcaFixture()
        self.profiles = (Profile("P1", "agent-P1", "model", None, "P1"),)
        self.task = Task("task", "preset", self.profiles, cooldown=10, poll=5)
        self.open()
        self.addCleanup(lambda: self.journal.close())

    def open(self):
        self.journal = Journal(self.path)
        self.controller = Supervisor(self.journal, self.orca, lambda: self.clock)

    def restart(self):
        self.journal.close()
        self.open()

    def tick(self, n=1):
        for _ in range(n):
            result = self.controller.reconcile(self.task)
            self.clock += 5
        return result

    def starts(self):
        return [value for kind, value in self.orca.effects if kind == "start"]

    def start_with(self, behaviour):
        original = self.orca.start

        def start(*args):
            return behaviour(original, *args)
        self.orca.start = start

    def test_failure_before_native_admission_holds_until_operator_readback(self):
        def refuse_locally(original, *args):
            raise Hold("Orca did not return a verified local receipt")
        self.start_with(refuse_locally)
        intent = self.tick()["pending"]
        self.assertEqual((intent["action"], intent["host"]), ("start", "local"))
        self.assertRegex(intent["fingerprint"], r"^[0-9a-f]{64}$")
        self.restart()
        result = self.tick(5)
        self.assertEqual(result["status"], "handoff_in_progress")
        self.assertEqual(result["resolution"], "awaiting_native_readback")
        self.assertEqual(self.starts(), [])  # The local failure never reached the fake Orca.

        report = supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock)
        self.assertTrue(report["unchanged"])
        self.assertFalse(report["cleared"])
        self.assertEqual(report["fingerprint"], intent["fingerprint"])
        self.assertIsNotNone(self.journal.get("task", "task")["pending"])  # Readback alone writes nothing.

        report = supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock,
                                                clear=True)
        self.assertTrue(report["cleared"])
        state = self.journal.get("task", "task")
        self.assertEqual((state["pending"], state["reason"]), (None, "operator_cleared_after_readback"))
        self.assertEqual(state["cleared"]["operation_id"], intent["operation_id"])

    def test_accepted_launch_with_lost_reply_is_adopted_after_restart(self):
        self.orca.lost_start = True  # Orca admits the start; the reply is lost.
        self.tick()
        self.restart()
        result = self.tick(3)
        self.assertEqual((result["status"], result["profile"]), ("running", "P1"))
        self.assertEqual(self.starts(), ["P1"])
        # A start intent cannot be cleared while Orca shows a live owner for it.
        self.journal.save("task", "task", dict(self.journal.get("task", "task"),
                                               pending={"action": "start", "source": None}))
        with self.assertRaisesRegex(Hold, "does not prove"):
            supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock,
                                           clear=True)

    def test_receipt_persisted_before_settlement_is_adopted_without_relaunch(self):
        self.tick()  # The receipt is recorded with the intent in the same pass.
        state = self.journal.get("task", "task")
        self.assertEqual(state["start_receipt"]["dispatch"], "dispatch-1")
        self.restart()
        self.assertEqual(self.tick(3)["owner"], "dispatch-1")
        self.assertEqual(self.starts(), ["P1"])

    def test_replayable_native_request_id_adopts_the_exact_attempt(self):
        receipts = {}

        def uncertain(original, *args):
            receipts[REQUEST] = original(*args)
            raise UncertainMutation(REQUEST)
        self.start_with(uncertain)
        self.orca.recorded_receipt = lambda action, key: dict(receipts[key], request_id=key)
        intent = self.tick()["pending"]
        self.assertEqual(intent["request_id"], REQUEST)
        self.restart()
        result = self.tick()
        self.assertEqual(result["start_receipt"]["request_id"], REQUEST)
        self.assertEqual(self.tick()["owner"], receipts[REQUEST]["dispatch"])
        self.assertEqual(self.starts(), ["P1"])

    def test_admitted_request_without_readback_cannot_be_cleared(self):
        def uncertain_without_visible_effect(original, *args):
            raise UncertainMutation(REQUEST)
        self.start_with(uncertain_without_visible_effect)
        self.orca.recorded_receipt = lambda action, key: None  # Orca has not reported on it yet.
        self.tick()
        report = supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock)
        self.assertTrue(report["admitted_request_unresolved"])
        self.assertFalse(report["unchanged"])
        with self.assertRaisesRegex(Hold, "does not prove"):
            supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock,
                                           clear=True)
        self.assertEqual(self.journal.get("task", "task")["pending"]["request_id"], REQUEST)

    def test_refusal_is_cleared_once_readback_resolves_the_intent(self):
        def refused_but_started(original, *args):
            original(*args)  # Readback later shows the exact successor anyway.
            raise NativeRefusal("Orca orchestration worker-start: conflict", "conflict")
        self.start_with(refused_but_started)
        self.assertEqual(self.tick()["refusal"], "conflict")
        result = self.tick(2)
        self.assertEqual(result["status"], "running")
        self.assertIsNone(result["refusal"])

    def test_expired_or_unknown_native_id_stays_held(self):
        def uncertain_without_effect(original, *args):
            raise UncertainMutation(REQUEST)
        self.start_with(uncertain_without_effect)

        def expired(action, key):
            raise Hold("Orca orchestration request-show: request_not_found")
        self.orca.recorded_receipt = expired
        self.tick()
        self.restart()
        result = self.tick(4)
        self.assertEqual(result["status"], "handoff_in_progress")
        self.assertEqual(result["pending"]["request_id"], REQUEST)
        self.assertEqual(self.starts(), [])

    def test_exact_known_refusal_is_visible_and_never_reissued(self):
        def refused(original, *args):
            raise NativeRefusal("Orca orchestration worker-start: task_not_ready", "task_not_ready")
        self.start_with(refused)
        first = self.tick()
        self.assertEqual(first["refusal"], "task_not_ready")
        self.restart()
        result = self.tick(4)
        self.assertEqual((result["status"], result["reason"], result["resolution"]),
                         ("failed", "native_refused", "operator_review"))
        self.assertEqual(self.starts(), [])
        report = supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock,
                                                clear=True)
        self.assertEqual((report["refusal"], report["cleared"]), ("task_not_ready", True))

    def test_ambiguous_native_candidates_hold_without_effects(self):
        self.orca.drop_start = True
        self.tick()
        self.restart()

        def ambiguous(task):
            raise Hold("Orca returned ambiguous dispatch history")
        self.orca.inspect = ambiguous
        self.assertEqual(self.tick(3)["reason"], "native_ownership_unverified")
        with self.assertRaisesRegex(Hold, "ambiguous"):
            supervisor_cli.resolve_pending(self.journal, self.orca, Binding(self.task), lambda: self.clock,
                                           clear=True)
        self.assertEqual(self.starts(), ["P1"])


class NativeEnvelopeTests(unittest.TestCase):
    """The Orca CLI adapter distinguishes refusals from mutations that need readback."""

    def reply(self, payload, code=1):
        return type("Proc", (), {"stdout": json.dumps(payload).encode(), "returncode": code})()

    def test_classification(self):
        cases = [
            ({"ok": False, "error": {"code": "task_not_ready"}}, NativeRefusal),
            ({"ok": False, "error": {"code": "timeout", "data": {"orchestrationRequestId": REQUEST}}},
             UncertainMutation),
            ({"ok": False, "result": {"failedStage": "agent_launch"}}, Hold),
        ]
        for payload, kind in cases:
            with self.subTest(kind=kind.__name__), patch.object(native.subprocess, "run",
                                                                return_value=self.reply(payload)):
                with self.assertRaises(kind) as raised:
                    native.orca_command("orchestration", "worker-start", "--run", "r")
                if kind is Hold:
                    self.assertNotIsInstance(raised.exception, NativeRefusal)
                    self.assertNotIsInstance(raised.exception, UncertainMutation)
        with patch.object(native.subprocess, "run",
                          return_value=self.reply({"ok": False, "error": {"code": "task_not_ready"}})):
            with self.assertRaises(Hold) as raised:
                native.orca_command("orchestration", "task-list", "--run", "r")
            self.assertNotIsInstance(raised.exception, NativeRefusal)

    def test_non_bot_start_returns_its_native_receipt(self):
        profile = Profile("p1", "codex", "gpt-6.1-terra", "high", "local/codex/default/base")
        task = Task("task", "preset", (profile,))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            binding = native.Binding(task, "run", "tree", root, root, "Objective", ("tab", "leaf"))
            adapter = native.NativeOrca((binding,))
            calls = []

            def command(*args, **kwargs):
                calls.append(args)
                if args[:2] == ("orchestration", "worker-start"):
                    return {"dispatchId": "d1", "state": "ready", "mutation": {"requestId": REQUEST}}, "rt"
                return {}, "rt"
            with patch.object(adapter, "inspect", return_value=View("ready")), \
                    patch.object(adapter, "coordinator", return_value=("handle", "rt")), \
                    patch.object(adapter, "read", return_value=({}, "rt")), \
                    patch.object(native, "orca_command", side_effect=command):
                receipt = adapter.start(task, profile, None, None)
        self.assertEqual(receipt, {"dispatch": "d1", "state": "ready", "request_id": REQUEST})
        self.assertEqual(sum(1 for call in calls if call[:2] == ("orchestration", "worker-start")), 1)


if __name__ == "__main__":
    unittest.main()
