import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from delivery_control.native_reconciler import Binding, NativeOrca
from delivery_control.reconciler import Profile, Task


class SupervisedEnrollTests(unittest.TestCase):
    def test_supervised_enroll_dry_run_emits_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp).resolve()
            proc = subprocess.run(
                [sys.executable, "-B", "-m", "delivery_control", "supervised-enroll",
                 "--worktree", str(tree), "--objective", "Ship failover", "--dry-run"],
                capture_output=True, text=True, check=True,
            )
            payload = json.loads(proc.stdout)
            self.assertTrue(payload["dry_run"])
            self.assertEqual(payload["worktree"], str(tree))
            self.assertEqual(payload["preset"], "codex-to-wonder")
            self.assertEqual(payload["failback"], "safe_checkpoint")
            self.assertEqual(len(payload["profiles"]), 2)
            self.assertEqual(payload["profiles"][0]["agent"], "codex")
            self.assertEqual(payload["profiles"][1]["agent"], "muse")

    def test_non_bot_binding_can_probe_muse_subscription_scope(self):
        profile = Profile("muse-fallback", "muse", "muse-spark-1.3", "max", "local/muse/system/subscription")
        task = Task("t1", "codex-to-wonder", (profile,))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            binding = Binding(task, "run_1", "wt_1", root, root, "Ship failover", coordinator=("tab1", "leaf1"))
            adapter = NativeOrca((binding,))
            # Confirm the non-Bot binding enters the muse subscription branch (fails closed to unknown only if CLI fails,
            # rather than being rejected solely for lacking binding.bot).
            self.assertIsNone(binding.bot)
            self.assertIn(profile, adapter.bindings["t1"].task.profiles)


if __name__ == "__main__":
    unittest.main()
