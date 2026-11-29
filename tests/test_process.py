import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from delivery_control.controller import Controller, Hold
from delivery_control.fakes import FixtureAdapters, ManualClock


class ProcessRecoveryTests(unittest.TestCase):
    def test_P12_P33_process_exit_after_launch_intent_keeps_unknown_attempt(self):
        command = """
import os
import sys
from pathlib import Path
from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults
fx = FixtureAdapters()
clock = ManualClock()
dc = Controller(Path(sys.argv[1]), fx, clock)
policy = bind_fixture(defaults())
dc.install_policy(policy)
fx.mark_ready(policy, clock())
dc.admit(fx.owner, "goal", "item", "fixture repo", ["fixture acceptance"])
dc.prepare_slice(fx.owner, "slice", "issue", "ID", "tree", "branch", "env", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
fx.on_start = lambda intent: os._exit(81)
dc.launch("slice:leader")
"""
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            result = subprocess.run([sys.executable, "-B", "-c", command, str(folder)], check=False)
            self.assertEqual(result.returncode, 81)
            reopened = FixtureAdapters()
            dc = Controller(folder, reopened, ManualClock())
            try:
                self.assertEqual(dc.last_dispatch("slice:leader")["state"], "unknown")
                self.assertEqual(dc.launch("slice:leader")["status"], "NO_WORK")
                self.assertEqual(reopened.counts["start"], 0)
            finally:
                dc.close()

    def test_P20_P21_abrupt_exit_before_reset_before_claim_and_after_claim(self):
        command = """
import json
import os
import sys
from pathlib import Path
from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults
folder, stage = Path(sys.argv[1]), sys.argv[2]
fx = FixtureAdapters()
clock = ManualClock()
dc = Controller(folder, fx, clock)
policy = bind_fixture(defaults())
dc.install_policy(policy)
fx.mark_ready(policy, clock())
dc.admit(fx.owner, "goal", "item", "fixture repo", ["fixture acceptance"])
dc.prepare_slice(fx.owner, "slice", "issue", "ID", "tree", "branch", "env", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
old = dc.launch("slice:leader")
dc.checkpoint(old["id"], {"evidence": ["saved before process exit"]})
held = dc.hold_context(old["id"], "early")
dc.fence(old["id"])
receipt = {"old": old["id"], "continuation": held}
if stage != "held":
    receipt["proof"] = fx.clear_proof(old, held, "fresh-context")
if stage == "claimed":
    receipt["new"] = dc.claim_clear(held, receipt["proof"])["id"]
(folder / "fixture-provider-receipt.json").write_text(json.dumps(receipt))
os._exit(82)
"""
        for stage in ("held", "before_claim", "claimed"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as temp:
                folder = Path(temp)
                result = subprocess.run([sys.executable, "-B", "-c", command, str(folder), stage],
                                        check=False, timeout=5)
                self.assertEqual(result.returncode, 82)
                receipt = json.loads((folder / "fixture-provider-receipt.json").read_text())
                adapters = FixtureAdapters()
                clock = ManualClock()
                dc = Controller(folder, adapters, clock)
                try:
                    adapters.mark_ready(dc.policy()["body"], clock())
                    held = receipt["continuation"]
                    self.assertEqual(dc.continuation(held)["evidence"], {"evidence": ["saved before process exit"]})
                    old = dc.dispatch(receipt["old"])
                    if stage == "held":
                        self.assertEqual(dc.hold_context(old["id"], "early"), held)
                        with self.assertRaises(Hold):
                            dc.claim_clear(held, {"context": "unconfirmed"})
                        self.assertEqual(dc.continuation(held)["state"], "held")
                    else:
                        proof = adapters.clear_proof(old, held, receipt["proof"]["context"])
                        self.assertEqual(proof, receipt["proof"])
                        if stage == "before_claim":
                            self.assertEqual(dc.claim_clear(held, proof)["epoch"], old["epoch"] + 1)
                        else:
                            self.assertEqual(dc.dispatch(receipt["new"])["context"], "fresh-context")
                        with self.assertRaises(Hold):
                            dc.claim_clear(held, proof)
                    self.assertEqual(adapters.counts["start"], 0)
                finally:
                    dc.close()
