import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from delivery_control import supervised
from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import defaults
from delivery_control.store import Hold


class SupervisedTrialTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        fx = FixtureAdapters()
        controller = Controller(root / "ledger", fx, ManualClock())
        self.addCleanup(controller.close)
        controller.install_policy(defaults())
        controller.admit(fx.owner, "goal", "item", "fixture", ["accepted"])
        controller.prepare_slice(fx.owner, "slice", "issue", "worker", "tree", "branch", "env")
        body = defaults()
        rows = body["roles"]["worker"]["models"]
        rows[0], rows[1] = rows[1], rows[0]
        for rank, row in enumerate(rows, 1):
            row["rank"] = rank
        self.controller, self.owner, self.body = controller, fx.owner, body
        controller.save_preset(fx.owner, "trial", "Trial", 1, body)
        self.pin = controller.assign_preset(fx.owner, "slice:worker", "trial", 1)
        self.worktree = root / "tree"
        self.worktree.mkdir()
        self.prepare_trial("trial")
        reader = patch.object(supervised.orca_source, "read", side_effect=self.read)
        reader.start()
        self.addCleanup(reader.stop)

    def prepare_trial(self, name, *, five_hour=None):
        self.trial = self.worktree / name
        supervised.prepare(self.controller, "slice:worker", self.trial, "run", self.worktree, five_hour=five_hour)
        self.plan = json.loads((self.trial / "plan.json").read_text())
        self.task = dict(id="task", run_id="run", spec=(self.trial / "task-spec.txt").read_text(),
                         status="dispatched", dispatch_id="retry")
        self.checkpoint = self.trial / "checkpoint.txt"
        payload = self.plan["nonce"] + " " + "a" * 32 + "\n"
        supervised.write_new(self.checkpoint, payload)
        fingerprint = hashlib.sha256(payload.encode()).hexdigest()
        self.source = self.worker("source", "muse", "failed", "odc saved " + fingerprint)
        self.source.update(
            observation=dict(status="exited", exactWorker=True, addressable=False),
            terminalResource=dict(ownerDispatchId="source", ownershipState="released", releaseState="released"),
        )
        self.source["dispatch"]["capabilityRevokedAt"] = "timestamp"
        self.retry = self.worker("retry", "codex", "dispatched", "odc resumed " + fingerprint)
        self.retry["dispatch"]["retryOfDispatchId"] = "source"
        self.retry["observation"] = dict(status="live", exactWorker=True, addressable=True)
        self.attempts = ["retry", "source"]

    def worker(self, identity, provider, state, note):
        launch = self.plan["launches"][provider]
        return {
            "dispatch": dict(id=identity, taskId="task", runId="run", status=state,
                             hostScope=supervised.LOCAL, progressNote=note),
            "worker": dict(dispatchId=identity, worktreeId="tree", state=state, residualResources=[],
                           startOptions=dict(worktree=self.plan["worktree"], resolvedWorktreeId="tree",
                                             launch=dict(requested=dict(launch), effective=dict(launch)))),
        }

    def read(self, command, *args):
        if command == "task-list":
            return {"tasks": [self.task]}, "runtime"
        if command == "worker-show":
            return {"source": self.source, "retry": self.retry}[args[1]], "runtime"
        self.assertEqual(command, "worker-list")
        return {"scope": {"run": "run"}, "warnings": [], "page": {"hasMore": False},
                "workers": [dict(dispatchId=key, runId="run", taskId="task") for key in self.attempts]}, "runtime"

    def test_exact_checkpoint_and_models_survive_preset_edit(self):
        self.controller.save_preset(self.owner, "trial", "Trial", 2, defaults())
        result = supervised.check(self.trial, "run", "source", replacement_id="retry")
        self.assertEqual(result["status"], "handoff_observed")
        self.assertEqual(result["preset"], self.pin)
        self.assertEqual(result["observed_attempts"], 2)

    def test_mismatched_runtime_evidence_and_duplicate_attempt_hold(self):
        cases = (
            (self.retry["worker"]["startOptions"]["launch"]["effective"], "effort", "low", "reasoning effort"),
            (self.source["observation"], "addressable", True, "worker exited"),
            (self.retry["dispatch"], "retryOfDispatchId", "different", "one exact replacement"),
            (self.retry["dispatch"], "progressNote", "odc resumed other", "exact checkpoint"),
        )
        for target, key, value, message in cases:
            with self.subTest(key=key), patch.dict(target, {key: value}), self.assertRaisesRegex(Hold, message):
                supervised.check(self.trial, "run", "source", replacement_id="retry")
        self.attempts.insert(0, "duplicate")
        with self.assertRaisesRegex(Hold, "one exact replacement"):
            supervised.check(self.trial, "run", "source", replacement_id="retry")

    def test_initial_checkpoint_then_failed_task_without_dispatch_pointer(self):
        self.task.update(status="dispatched", dispatch_id="source")
        self.attempts = ["source"]
        with patch.dict(self.source["dispatch"], {"status": "dispatched"}), patch.dict(
            self.source, {"observation": dict(status="live", exactWorker=True)}
        ):
            self.assertEqual(supervised.check(self.trial, "run", "source")["status"], "checkpoint_observed")
            self.source["observation"]["addressable"] = False
            with self.assertRaises(Hold):
                supervised.check(self.trial, "run", "source")
        self.task.update(status="failed", dispatch_id=None)
        with patch.object(supervised.live, "observe", return_value={"status": "ready"}) as quota:
            result = supervised.check(self.trial, "run", "source", retry_reason="safe_boundary")
            self.assertEqual(result["status"], "retry_ready")
            quota.assert_called_once_with("codex", self.trial.resolve(), supervised.QUOTA_POLICY)

    def test_five_hour_and_unknown_hold_without_checking_codex(self):
        self.task.update(status="failed", dispatch_id=None)
        self.attempts = ["source"]
        for decision in ({"status": "wait", "reason": "five_hour"}, {"status": "hold", "reason": "unknown_quota"}):
            with self.subTest(decision=decision), patch.object(supervised.live, "observe", return_value=decision) as quota:
                result = supervised.check(self.trial, "run", "source", retry_reason="quota_denied")
                self.assertEqual(result["status"], "held_for_quota")
                quota.assert_called_once_with("muse", self.trial.resolve(), supervised.QUOTA_POLICY)
        decisions = {"muse": {"status": "failover", "reason": "weekly"}, "codex": {"status": "ready"}}
        with patch.object(supervised.live, "observe", side_effect=lambda provider, *_: decisions[provider]):
            self.assertEqual(supervised.check(self.trial, "run", "source", retry_reason="quota_denied")["status"],
                             "retry_ready")

    def test_five_hour_override_requires_confirmed_limit_and_codex_capacity(self):
        self.prepare_trial("five-hour-failover", five_hour="failover")
        self.task.update(status="failed", dispatch_id=None)
        self.attempts = ["source"]
        codex_status = "ready"

        def observe(provider, _directory, policy):
            if provider == "codex":
                return {"status": codex_status}
            return supervised.live.quota_decision([{"minutes": 300, "used": 100, "reset": 200}], False, policy, 100)

        with patch.object(supervised.live, "observe", side_effect=observe) as quota:
            result = supervised.check(self.trial, "run", "source", retry_reason="quota_denied")
            self.assertEqual(result["status"], "retry_ready")
            self.assertEqual([call.args[0] for call in quota.call_args_list], ["muse", "codex"])
            codex_status = "hold"
            self.assertEqual(supervised.check(self.trial, "run", "source", retry_reason="quota_denied")["status"],
                             "held_for_quota")
        with patch.object(supervised.live, "observe", return_value={"status": "hold", "reason": "unknown_quota"}) as quota:
            result = supervised.check(self.trial, "run", "source", retry_reason="quota_denied")
            self.assertEqual(result["status"], "held_for_quota")
            quota.assert_called_once_with("muse", self.trial.resolve(), {"five_hour": "failover", "weekly": "failover"})

    def test_preset_quota_applies_to_the_exact_version_on_retry(self):
        self.body["routing"]["muse_quota"] = {"five_hour": "failover", "weekly": "wait"}
        self.controller.save_preset(self.owner, "trial", "Trial", 2, self.body)
        pin = self.controller.assign_preset(self.owner, "slice:worker", "trial", 2, expected=self.pin)
        self.body["routing"]["muse_quota"] = dict(supervised.QUOTA_POLICY)
        self.controller.save_preset(self.owner, "trial", "Trial", 3, self.body)
        with self.assertRaisesRegex(Hold, "conflicts with the pinned preset"):
            self.prepare_trial("conflicting-override", five_hour="wait")
        self.prepare_trial("pinned-quota")
        self.assertEqual(self.plan["preset"], pin)
        self.assertEqual(self.plan["quota"], {"five_hour": "failover", "weekly": "wait"})
        self.task.update(status="failed", dispatch_id=None)
        self.attempts = ["source"]
        windows = [{"minutes": 300, "used": 100, "reset": 200}]

        def observe(provider, _directory, policy):
            if provider == "codex":
                return {"status": "ready"}
            return supervised.live.quota_decision(windows, False, policy, 100)

        with patch.object(supervised.live, "observe", side_effect=observe) as quota:
            self.assertEqual(supervised.check(self.trial, "run", "source", retry_reason="quota_denied")["status"],
                             "retry_ready")
            quota.reset_mock()
            windows.append({"minutes": 10080, "used": 100, "reset": 300})
            self.assertEqual(supervised.check(self.trial, "run", "source", retry_reason="quota_denied")["status"],
                             "held_for_quota")
            quota.assert_called_once_with("muse", self.trial.resolve(), self.plan["quota"])

    def test_wrong_run_or_task_spec_holds(self):
        with self.assertRaisesRegex(Hold, "different Orca run"):
            supervised.check(self.trial, "other-run", "source")
        self.task["spec"] += " changed"
        with self.assertRaisesRegex(Hold, "one exact preset trial task"):
            supervised.check(self.trial, "run", "source")


if __name__ == "__main__":
    unittest.main()
