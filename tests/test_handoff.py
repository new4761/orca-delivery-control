import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults
from delivery_control.scenario import exercise
from delivery_control.snapshot import read_snapshot


GOAL = "fixture-pos-101"
ROOT = Path(__file__).resolve().parents[1]


class HandoffTests(unittest.TestCase):
    def handoff(self, state, goal=GOAL, *flags):
        return subprocess.run(
            [sys.executable, "-B", "-m", "delivery_control", "--state", str(state),
             "handoff", "--goal", goal, *flags],
            cwd=ROOT, capture_output=True, text=True, timeout=5,
        )

    def test_fresh_process_can_read_ci_gate_and_held_checkpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            exercise(state, overview_only=True)
            before = read_snapshot(state)
            result = self.handoff(state)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("# Delivery Control handoff", result.stdout)
            self.assertIn("Wait for the recorded CI result", result.stdout)
            self.assertIn("PR #101 · head-b", result.stdout)
            self.assertIn("slice-101:worker:2:checkpoint:1", result.stdout)
            self.assertIn("Release acceptance", result.stdout)
            self.assertIn("fixture-feature", result.stdout)
            self.assertNotIn("context:slice-101:worker:2", result.stdout)
            self.assertEqual(read_snapshot(state), before)

    def test_terminal_handoff_closes_the_path_to_more_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            exercise(state)
            result = self.handoff(state, GOAL, "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["goal"]["status"], "COMPLETED")
            self.assertEqual(data["next"]["kind"], "terminal")
            self.assertEqual(data["pending_actions"], [])
            self.assertEqual(data["held_contexts"], [])

    def test_wrong_goal_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            exercise(state)
            result = self.handoff(state, "different-goal")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Requested fixture goal was not found", result.stderr)
            self.assertEqual(result.stdout, "")

    def test_unknown_dispatch_is_reported_even_after_cancellation(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            adapters = FixtureAdapters()
            clock = ManualClock()
            dc = Controller(state, adapters, clock)
            try:
                policy = bind_fixture(defaults())
                dc.install_policy(policy)
                adapters.mark_ready(policy, clock())
                dc.admit(adapters.owner, GOAL, "fixture-item", "fixture scope", ["done"])
                dc.prepare_slice(adapters.owner, "slice", "draft", "ID", "tree", "branch", "env", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
                adapters.lose_start = True
                first = dc.launch("slice:leader")
                dc.cancel(adapters.owner)
            finally:
                dc.close()
            result = self.handoff(state, GOAL, "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["goal"]["status"], "CANCELLED")
            self.assertEqual(data["next"]["kind"], "reconcile_dispatch")
            self.assertEqual(data["pending_dispatches"][0]["id"], first["id"])
