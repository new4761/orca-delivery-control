import tempfile
import unittest

from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults, validate
from delivery_control.store import Hold


class SingleWorkerTests(unittest.TestCase):
    leader = "slice:leader"
    worker = "slice:worker"

    def setup_slice(self, *, fallback=True, single_worker=False):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.clock = ManualClock()
        self.fx = FixtureAdapters()
        self.dc = Controller(directory.name, self.fx, self.clock)
        self.addCleanup(self.dc.close)
        self.policy = bind_fixture(defaults())
        self.policy["routing"]["single_worker_fallback"] = fallback
        self.dc.install_policy(defaults())
        self.dc.save_preset(self.fx.owner, "solo-ready", "Solo ready", 1, self.policy)
        self.fx.mark_ready(self.policy, self.clock())
        self.dc.admit(self.fx.owner, "goal", "item", "fixture/repo", ["verified"])
        pins = {"worker": ("solo-ready", 1)}
        if not single_worker:
            pins["leader"] = ("fixture-default", 1)
        self.dc.prepare_slice(self.fx.owner, "slice", "issue", "worker", "tree", "ref", "env",
                              preset_assignments=pins, single_worker=single_worker)

    def exhaust_leaders(self):
        for model in self.policy["roles"]["leader"]["models"]:
            self.fx.update_alias(model["alias"], self.clock(), "exhausted")
        self.fx.update_alias("Terra 6.1", self.clock(), "exhausted")

    def tick(self):
        self.clock.advance(15)
        self.dc.check_once()

    def test_start_single_worker_and_allow_approved_fixture_work(self):
        self.setup_slice(fallback=False, single_worker=True)
        self.assertIsNone(self.dc.task(self.leader))
        worker = self.dc.launch(self.worker)
        self.assertEqual(worker["state"], "live")
        self.assertEqual(self.dc.launch_detail(worker["id"])["mode"], "single_worker")
        args = {"parent": "old", "tree": "staged", "message": "fixture change"}
        action = self.dc.prepare_action(worker["id"], "commit", "ref", args)
        with self.assertRaises(Hold):
            self.dc.execute_action(action["id"], worker["id"])
        self.assertEqual(self.fx.counts["commit"], 0)
        self.dc.approve_action(self.fx.owner, action["id"], action["hash"], action["item_version"])
        self.assertTrue(self.dc.execute_action(action["id"], worker["id"]))
        self.assertEqual(self.fx.counts["commit"], 1)
        self.assertEqual(self.fx.counts["start"], 1)

    def test_fallback_starts_once_and_recovered_leader_adopts_worker(self):
        self.setup_slice()
        self.exhaust_leaders()
        self.fx.lose_start = True
        self.tick()
        self.assertIsNone(self.dc.last_dispatch(self.leader))
        attempt = self.dc.last_dispatch(self.worker)
        self.assertEqual((attempt["model"], attempt["state"]), ("Muse Spark 1.3", "unknown"))
        self.tick()
        self.assertEqual(self.dc.last_dispatch(self.worker)["state"], "live")
        self.assertEqual(self.fx.counts["start"], 1)
        self.assertEqual(self.dc.launch_detail(attempt["id"])["mode"], "single_worker_fallback")
        self.dc.record_inbox(self.leader, "worker-result", {"task": self.worker})
        self.fx.lose_start = False
        self.fx.update_alias("Astra 6.2", self.clock(), "ready")
        self.tick()
        self.assertEqual(self.dc.last_dispatch(self.leader)["state"], "live")
        self.assertEqual(self.fx.adoptions[-1], {"tasks": [self.worker], "messages": ["worker-result"]})
        self.assertEqual(self.dc.last_dispatch(self.worker)["id"], attempt["id"])

    def test_quota_replacement_waits_for_fencing_and_uses_worker_checkpoint(self):
        self.setup_slice()
        leader = self.dc.launch(self.leader)
        worker = self.dc.launch(self.worker)
        checkpoint = self.dc.checkpoint(worker["id"], {"progress": "saved"})
        self.exhaust_leaders()
        self.fx.stop_confirmed = False
        self.tick()
        self.assertEqual(self.dc.dispatch(leader["id"])["state"], "fence_pending")
        self.assertEqual(self.fx.counts["start"], 2)
        self.fx.stop_confirmed = True
        self.tick()
        replacement = self.dc.last_dispatch(self.worker)
        self.assertEqual(self.dc.dispatch(leader["id"])["state"], "fenced")
        self.assertEqual((replacement["task_id"], replacement["worktree"], replacement["epoch"]),
                         (worker["task_id"], worker["worktree"], 2))
        self.assertEqual(replacement["receipt"]["resume_checkpoint"], checkpoint)
        self.assertEqual(replacement["model"], "Muse Spark 1.3")
        self.assertFalse(self.dc.accept_result(worker["id"], {"stale": True}))

    def test_incomplete_quota_and_delivery_wait_hold_execution(self):
        self.setup_slice()
        self.exhaust_leaders()
        for signal in ("ready", "unknown", "outage", "cooldown"):
            with self.subTest(signal=signal):
                self.fx.update_alias("Opus 5.5", self.clock(), signal)
                self.tick()
                self.assertIsNone(self.dc.last_dispatch(self.worker))
        self.fx.update_alias("Opus 5.5", self.clock(), "exhausted")
        self.dc.wait("owner", "approve scope")
        self.tick()
        self.assertEqual(self.fx.counts["start"], 0)
        self.dc.clear_owner_wait(self.fx.owner, "approve scope")
        self.fx.update_alias("Muse Spark 1.3", self.clock(), "unknown")
        self.tick()
        self.assertEqual(self.fx.counts["start"], 0)
        self.fx.update_alias("Muse Spark 1.3", self.clock(), "ready")
        self.tick()
        self.assertEqual(self.fx.counts["start"], 1)

    def test_default_and_older_presets_require_leader(self):
        self.setup_slice(fallback=False)
        old = defaults()
        del old["routing"]["single_worker_fallback"]
        self.assertEqual(validate(old), old)
        self.exhaust_leaders()
        self.tick()
        self.assertEqual(self.dc.launch(self.worker)["status"], "NO_WORK")
        self.assertEqual(self.fx.counts["start"], 0)
