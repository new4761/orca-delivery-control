import tempfile
import unittest
from pathlib import Path

from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults


class MuseCodexRecoveryTests(unittest.TestCase):
    def test_worker_returns_to_codex_at_fenced_boundary(self):
        with tempfile.TemporaryDirectory() as directory:
            clock = ManualClock()
            adapters = FixtureAdapters()
            dc = Controller(Path(directory), adapters, clock)
            self.addCleanup(dc.close)
            policy = bind_fixture(defaults())
            dc.install_policy(policy)
            adapters.mark_ready(policy, clock())
            dc.admit(adapters.owner, "goal", "item", "fixture repo", ["accepted"])
            dc.prepare_slice(adapters.owner, "slice", "draft", "worker", "fixture/worktree",
                             "fixture-branch", "fixture-env", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
            leader = dc.launch("slice:leader")
            codex = dc.launch("slice:worker")
            self.assertEqual(codex["binding"]["provider_hint"], "codex")
            adapters.update_alias(codex["model"], clock(), "exhausted")
            dc.check_once()
            muse = dc.last_dispatch("slice:worker")
            self.assertEqual(muse["binding"]["provider_hint"], "muse")
            self.assertEqual(muse["epoch"], codex["epoch"] + 1)
            checkpoint = dc.checkpoint(muse["id"], {"worktree": "fixture-hash", "evidence": ["progress"]})
            adapters.update_alias(codex["model"], clock(), "ready")
            dc.check_once()
            self.assertEqual(dc.last_dispatch("slice:worker")["id"], muse["id"])
            held = dc.hold_context(muse["id"], "safe-boundary")
            adapters.stop_confirmed = False
            self.assertFalse(dc.fence(muse["id"]))
            self.assertEqual(dc.launch("slice:worker")["status"], "NO_WORK")
            adapters.stop_confirmed = True
            self.assertTrue(dc.fence(muse["id"]))
            recovered = dc.launch("slice:worker")
            self.assertEqual(recovered["model"], codex["model"])
            self.assertEqual(recovered["epoch"], muse["epoch"] + 1)
            self.assertEqual(recovered["task_id"], muse["task_id"])
            self.assertEqual(recovered["worktree"], muse["worktree"])
            self.assertEqual(adapters.starts[recovered["id"]]["resume_checkpoint"], checkpoint)
            self.assertEqual(dc.continuation(held)["state"], "claimed")
            self.assertFalse(dc.accept_result(muse["id"], {"ok": True}))
            self.assertEqual(dc.dispatch(leader["id"])["state"], "live")


if __name__ == "__main__":
    unittest.main()
