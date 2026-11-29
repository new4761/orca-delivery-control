import copy
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from delivery_control.controller import Controller
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import defaults, digest
from delivery_control.presets import pin
from delivery_control.snapshot import read_snapshot
from delivery_control.store import Hold

LEADER = "slice:leader"
WORKER = "slice:worker"


def policy(first=None, *, role="worker", fallback=True):
    body = defaults()
    rows = body["roles"][role]["models"]
    if first:
        rows.sort(key=lambda r: r["alias"] != first)
    for rank, row in enumerate(rows, 1):
        row["rank"] = rank
    body["routing"]["fallback_enabled"] = fallback
    return body


class PresetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.clock = ManualClock()
        self.fx = FixtureAdapters()
        self.dc = Controller(self.path, self.fx, self.clock)
        self.addCleanup(lambda: self.dc.close())
        self.dc.install_policy(defaults())
        self.fx.mark_ready(self.dc.policy()["body"], self.clock())
        self.dc.admit(self.fx.owner, "goal", "item", "fixture repo", ["accepted"])
        self.dc.prepare_slice(self.fx.owner, "slice", "draft", "ID", "tree", "branch", "env")

    def save(self, key, name, body, version=1):
        return self.dc.save_preset(self.fx.owner, key, name, version, body)

    def assign(self, task, key, version=1, expected=None):
        return self.dc.assign_preset(self.fx.owner, task, key, version, expected=expected)

    def leader(self):
        self.assign(LEADER, "fixture-default")
        return self.dc.launch(LEADER)

    def bundle(self, key="muse-first", task=WORKER, version=1, expected=None, body=None, name="Muse first"):
        return {"schema_version":1, "mode":"fixture", "ledger_id":self.dc.ledger_id(),
                "goal_id":"goal", "item_version":self.dc.goal()["item_version"], "task_id":task,
                "expected_binding":expected,
                "preset":{"id":key, "name":name, "version":version,
                          "policy":body or policy("Muse Spark 1.3")}}

    def reopen(self):
        self.dc.close()
        self.dc = Controller(self.path, self.fx, self.clock)

    def test_missing_binding_holds_without_start_or_global_default(self):
        before = self.fx.counts["start"]
        result = self.dc.launch(LEADER)
        self.assertEqual(result["status"], "HELD")
        self.assertIn("session preset binding", result["reason"])
        self.assertEqual(self.fx.counts["start"], before)
        snap = read_snapshot(self.path)
        row = next(s for s in snap["slots"] if s["task"] == LEADER)
        self.assertEqual(row["preset_state"], "held")
        self.assertIsNone(row["next_eligible"])

    def test_distinct_presets_drive_real_fixture_dispatch_not_only_mapping(self):
        # Both presets contain both role lists; use the intended role-specific order.
        a = policy("Sol 6.2", role="leader")
        b = policy("Muse Spark 1.3")
        ar = self.save("planning", "Planning", a)
        br = self.save("implementation", "Implementation", b)
        self.assign(LEADER, "planning")
        self.assign(WORKER, "implementation")
        self.reopen()
        lead = self.dc.launch(LEADER)
        work = self.dc.launch(WORKER)
        self.assertEqual((lead["model"], work["model"]), ("Sol 6.2", "Muse Spark 1.3"))
        self.assertEqual((lead["policy_revision"], work["policy_revision"]), (ar, br))
        self.assertEqual(self.fx.starts[work["id"]]["model"], "fixture-muse-spark-1.3")
        snap = read_snapshot(self.path)
        self.assertEqual({s["preset_state"] for s in snap["slots"]}, {"fixture_verified"})
        self.assertEqual({s["preset_binding"]["preset_id"] for s in snap["slots"]}, {"planning", "implementation"})

    def test_same_role_two_ledgers_have_different_results_under_same_observations(self):
        self.leader()
        self.dc.apply_preset(self.fx.owner, self.bundle())
        first = self.dc.launch(WORKER)
        with tempfile.TemporaryDirectory() as other:
            fx = FixtureAdapters()
            dc = Controller(other, fx, self.clock)
            try:
                dc.install_policy(defaults())
                fx.mark_ready(dc.policy()["body"], self.clock())
                dc.admit(fx.owner, "goal", "item", "fixture repo", ["accepted"])
                dc.prepare_slice(fx.owner, "slice", "draft", "ID", "tree", "branch", "env")
                self.assertNotEqual(dc.ledger_id(), self.dc.ledger_id())
                wrong = self.bundle()
                with self.assertRaisesRegex(Hold, "different or stale"):
                    dc.apply_preset(fx.owner, wrong)
                dc.assign_preset(fx.owner, LEADER, "fixture-default", 1)
                dc.launch(LEADER)
                dc.save_preset(fx.owner, "codex-first", "Codex first", 1, defaults())
                dc.assign_preset(fx.owner, WORKER, "codex-first", 1)
                second = dc.launch(WORKER)
                self.assertEqual((first["model"], second["model"]), ("Muse Spark 1.3", "Terra 6.1"))
                self.assertEqual(self.fx.counts["start"], fx.counts["start"])
            finally:
                dc.close()

    def test_exported_bundle_pins_version_and_edits_do_not_change_continuation(self):
        self.leader()
        p = self.dc.apply_preset(self.fx.owner, self.bundle())
        initial = self.dc.launch(WORKER)
        self.assertEqual(initial["model"], "Muse Spark 1.3")
        self.dc.checkpoint(initial["id"], {"saved":"safe"})
        self.save("muse-first", "Muse first", policy("Sonnet 5.5"), version=2)
        with self.assertRaisesRegex(Hold, "Started sessions"):
            self.assign(WORKER, "muse-first", 2, expected=p)
        self.reopen()
        self.assertEqual(pin(self.dc.session_policy(WORKER)), p)
        # Same-model clear uses the v1 binding even though v2 has a new order.
        held = self.dc.hold_context(initial["id"], "context")
        self.assertTrue(self.dc.fence(initial["id"]))
        proof = self.fx.clear_proof(initial, held, "test-fresh-context")
        resumed = self.dc.claim_clear(held, proof)
        self.assertEqual(resumed["policy_revision"], p["policy_revision"])
        self.assertEqual(resumed["model"], "Muse Spark 1.3")
        self.assertEqual(self.dc.continuation(held)["evidence"], {"saved":"safe"})
        # Quota failover also uses v1. v2 prefers Sonnet, v1 prefers Terra after Muse.
        self.fx.update_alias("Muse Spark 1.3", self.clock(), "exhausted")
        self.dc.check_once()
        replacement = self.dc.last_dispatch(WORKER)
        self.assertEqual(replacement["epoch"], resumed["epoch"]+1)
        self.assertEqual(replacement["model"], "Terra 6.1")
        self.assertEqual(replacement["policy_revision"], p["policy_revision"])

    def test_fallback_enabled_is_per_session_not_global(self):
        self.leader()
        self.save("hold", "Hold on exhaustion", policy("Muse Spark 1.3", fallback=False))
        self.assign(WORKER, "hold")
        current = self.dc.launch(WORKER)
        self.fx.update_alias(current["model"], self.clock(), "exhausted")
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(WORKER)["id"], current["id"])
        self.assertEqual(self.fx.counts["start"], 2)
        self.dc.hold_context(current["id"], "quota")
        self.dc.fence(current["id"])
        self.assertEqual(self.dc.launch(WORKER)["status"], "HELD")
        self.assertEqual(self.fx.counts["start"], 2)

    def test_stale_ambiguous_and_missing_assignment_rejected_atomically(self):
        initial = self.dc.apply_preset(self.fx.owner, self.bundle(task=LEADER))
        with self.assertRaisesRegex(Hold, "Stale session assignment"):
            self.dc.apply_preset(self.fx.owner, self.bundle(task=LEADER, key="other", name="Other"))
        self.assertIsNone(self.dc.store.one("SELECT id FROM preset WHERE id='other'"))
        with self.assertRaisesRegex(Hold, "Ambiguous preset name"):
            self.save("different", "MUSE FIRST", defaults())
        with self.assertRaisesRegex(Hold, "different content"):
            self.save("muse-first", "Muse first", policy("Sonnet 5.5"))
        self.save("muse-first", "Muse first", defaults(), version=2)
        with self.assertRaisesRegex(Hold, "stale preset version"):
            self.assign(WORKER, "muse-first", 1)
        with self.assertRaisesRegex(Hold, "Missing, deleted"):
            self.assign(WORKER, "not-present", 1)
        stale = self.bundle(task=WORKER, version=2, body=defaults())
        stale["item_version"] -= 1
        with self.assertRaisesRegex(Hold, "different or stale"):
            self.dc.apply_preset(self.fx.owner, stale)
        self.assertEqual(pin(self.dc.session_policy(LEADER)), initial)
        # A deliberate pre-launch reassignment with exact CAS is allowed.
        second = self.assign(LEADER, "muse-first", 2, expected=initial)
        self.assertNotEqual(initial, second)
        self.assertEqual(self.dc.launch(LEADER)["policy_revision"], second["policy_revision"])

    def test_deleted_or_corrupt_binding_holds_initial_and_recovery(self):
        self.leader()
        self.dc.apply_preset(self.fx.owner, self.bundle())
        self.dc.db.execute("UPDATE preset SET archived=1 WHERE id='muse-first'")
        self.assertEqual(self.dc.launch(WORKER)["status"], "HELD")
        self.dc.db.execute("UPDATE preset SET archived=0 WHERE id='muse-first'")
        old = self.dc.launch(WORKER)
        cont = self.dc.hold_context(old["id"], "context")
        self.dc.fence(old["id"])
        proof = self.fx.clear_proof(old, cont, "verified-fresh")
        self.dc.db.execute("UPDATE session_binding SET policy_hash='broken' WHERE task_id=?", (WORKER,))
        with self.assertRaisesRegex(Hold, "Stale or corrupted"):
            self.dc.claim_clear(cont, proof)
        self.assertEqual(self.dc.continuation(cont)["state"], "held")
        self.assertEqual(self.fx.counts["start"], 2)

    def test_migration_preserves_old_dispatch_and_draft(self):
        self.leader()
        old = self.dc.last_dispatch(LEADER)
        saved = self.dc.save_draft(policy("Sonnet 5.5"), self.dc.pointer("draft"))
        self.dc.close()
        # Reconstruct a v1 schema using the unchanged original tables; keep real
        # historical task/dispatch/policy rows and draft pointer.
        with sqlite3.connect(self.path/"fixture-ledger.sqlite3") as db:
            for table in ["session_binding", "preset_version", "preset", "ledger_identity"]:
                db.execute("DROP TABLE " + table)
            db.execute("PRAGMA user_version=1")
        self.dc = Controller(self.path, self.fx, self.clock)
        self.assertEqual(self.dc.policy(self.dc.pointer("draft")), saved)
        self.assertEqual(self.dc.session_policy(LEADER)["policy_revision"], old["policy_revision"])
        with self.assertRaises(Hold):
            self.dc.session_policy(WORKER)
        self.assertEqual(self.dc.launch(LEADER)["status"], "NO_WORK")
        self.assertEqual(self.fx.counts["start"], 1)

    def test_duplicate_json_keys_and_corrupt_receipts_are_held(self):
        from delivery_control.__main__ import read_assignment_json
        path = self.path / "ambiguous.json"
        path.write_text('{"task_id":"one","task_id":"two"}')
        with self.assertRaisesRegex(Hold, "duplicate key"):
            read_assignment_json(path)
        self.assign(LEADER, "fixture-default")
        self.fx.lose_start = True
        pending = self.dc.launch(LEADER)
        self.fx.starts[pending["id"]]["policy_revision"] = 99
        self.assertEqual(self.dc.reconcile_launch(pending["id"])["state"], "unknown")
        self.assertEqual(self.fx.counts["start"], 1)

    def test_reassignment_does_not_overwrite_legacy_draft(self):
        draft = self.dc.save_draft(policy("Sonnet 5.5"), self.dc.pointer("draft"))
        self.dc.apply_preset(self.fx.owner, self.bundle())
        self.assertEqual(self.dc.policy(self.dc.pointer("draft")), draft)
        self.reopen()
        self.assertEqual(self.dc.policy(self.dc.pointer("draft")), draft)
        self.assertEqual(self.dc.session_policy(WORKER)["name"], "Muse first")


if __name__ == "__main__":
    unittest.main()
