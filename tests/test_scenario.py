import tempfile
import unittest
from pathlib import Path

from delivery_control.scenario import exercise
from delivery_control.snapshot import read_snapshot


class ScenarioTests(unittest.TestCase):
    def test_fixture_goal_completes_through_failover_and_restart(self):
        with tempfile.TemporaryDirectory() as temp:
            stats = exercise(Path(temp))
            self.assertEqual(stats["goal"], "COMPLETED")
            self.assertEqual(stats["replacement_models"], ["Sol 6.2", "Muse Spark 1.3"])
            self.assertEqual(stats["counts"]["start"], 5)
            self.assertEqual(stats["counts"]["merge"], 1)
            self.assertEqual(stats["counts"]["deploy"], 1)
            self.assertGreaterEqual(stats["rotations"], 2)
            self.assertEqual(stats["restarts"], 1)
            view = read_snapshot(Path(temp))
            self.assertEqual(view["goal"]["status"], "COMPLETED")
            self.assertFalse(view["pending_actions"])
            self.assertFalse(view["held_contexts"])
            self.assertNotIn("arguments", str(view))
