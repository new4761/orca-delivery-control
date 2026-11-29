import tempfile
import unittest
from pathlib import Path

from delivery_control.controller import Controller, Hold
from delivery_control.fakes import FixtureAdapters, ManualClock
from delivery_control.policy import bind_fixture, defaults, digest


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.clock = ManualClock()
        self.adapters = FixtureAdapters()
        self.open()
        self.addCleanup(lambda: self.dc.close())
        self.policy = bind_fixture(defaults())
        self.dc.install_policy(self.policy)
        self.adapters.mark_ready(self.policy, self.clock())
        self.dc.admit(self.adapters.owner, "goal-1", "item-1", "fixture repo", ["fixture accepted"])
        self.dc.prepare_slice(self.adapters.owner, "slice-1", "draft issue", "worker-bot",
                              "fixture/worktree", "fixture-branch", "fixture-env", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
        self.leader = "slice-1:leader"
        self.worker = "slice-1:worker"

    def open(self):
        self.dc = Controller(self.directory, self.adapters, self.clock)

    def restart(self):
        self.dc.close()
        self.open()

    def launch_both(self):
        return self.dc.launch(self.leader), self.dc.launch(self.worker)

    def hold(self, dispatch, cause="quota"):
        continuation = self.dc.hold_context(dispatch["id"], cause)
        self.dc.fence(dispatch["id"])
        return continuation

    def review(self, head="head-1"):
        self.dc.implementation_verified(self.adapters.owner, {"tests": "passed", "diff": "sha256:d1",
                                                               "actions": []})
        self.dc.set_pr("fixture/repo#1", head, "base-1", ["gate"])
        self.dc.observe_review("fixture/repo#1", head, "base-1", "ITU",
                               check_ids={"gate": "check-1"}, review_id="approval-1")

    def approve(self, kind, target, args, dispatch):
        action = self.dc.prepare_action(dispatch["id"], kind, target, args)
        self.dc.approve_action(self.adapters.owner, action["id"], action["hash"], action["item_version"])
        return action

    def test_P06_P07_cooldown_and_exhausted_wait_without_launch(self):
        self.adapters.update_alias("Astra 6.2", self.clock(), "cooldown", retry_at=self.clock()+2000)
        self.assertEqual(self.dc.launch(self.leader)["next_due"], self.clock()+2000)
        self.assertEqual(self.adapters.counts["start"], 0)
        self.assertEqual(self.dc.status()["wait"]["kind"], "quota")
        self.assertEqual(self.dc.launch(self.leader)["next_due"], self.clock()+2000)
        self.assertEqual(self.adapters.counts["quota_read"], 1)
        self.clock.advance(2000)
        self.adapters.mark_ready(self.policy, self.clock())
        for row in self.policy["roles"]["leader"]["models"]:
            self.adapters.update_alias(row["alias"], self.clock(), "exhausted")
        self.assertEqual(self.dc.launch(self.leader)["status"], "WAIT_ALL_UNAVAILABLE")
        self.assertEqual(self.dc.status()["wait"]["reason"], "WAIT_ALL_UNAVAILABLE")
        self.assertEqual(self.adapters.counts["start"], 0)

    def test_P08_P22_wait_and_stale_or_duplicate_wakes(self):
        self.dc.wait("owner", "item-1:decision")
        self.assertFalse(self.dc.wake("event-1", "item-1:decision", True))
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.assertEqual(self.adapters.counts["start"], 0)
        self.dc.clear_owner_wait(self.adapters.owner, "item-1:decision")
        self.dc.wait("ci", "PR#1@head-new")
        self.assertFalse(self.dc.wake("event-2", "PR#1@head-old", True))
        self.assertFalse(self.dc.wake("event-3", "PR#1@head-new", False))
        self.assertTrue(self.dc.wake("event-4", "PR#1@head-new", True))
        self.assertFalse(self.dc.wake("event-4", "PR#1@head-new", True))
        self.assertEqual(self.adapters.counts["start"], 0)

    def test_P09_P18_context_exhaustion_keeps_model_and_resets_after_claim(self):
        old = self.dc.launch(self.leader)
        self.clock.advance(310)
        self.adapters.mark_ready(self.policy, self.clock())
        continuation = self.hold(old, "context")
        proof = self.adapters.clear_proof(old, continuation, "new-context")
        new = self.dc.claim_clear(continuation, proof)
        self.assertEqual(new["model"], old["model"])
        self.assertEqual(new["epoch"], old["epoch"]+1)
        self.assertEqual(new["acquired"], self.clock())
        self.assertEqual(self.adapters.counts["start"], 1)
        with self.assertRaises(Hold):
            self.dc.claim_clear(continuation, proof)

    def test_P10_failback_waits_for_boundary(self):
        self.adapters.update_alias("Astra 6.2", self.clock(), "exhausted")
        old = self.dc.launch(self.leader)
        self.assertEqual(old["model"], "Sol 6.2")
        self.adapters.update_alias("Astra 6.2", self.clock(), "ready")
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.assertEqual(self.adapters.counts["start"], 1)
        self.hold(old, "safe-boundary")
        self.assertEqual(self.dc.launch(self.leader)["model"], "Astra 6.2")

    def test_P11_wrong_effective_launch_is_quarantined(self):
        self.adapters.wrong_effort = True
        receipt = self.dc.launch(self.leader)
        self.assertEqual(receipt["state"], "unknown")
        self.assertFalse(self.dc.accept_result(receipt["id"], {"ok": True}))
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.assertEqual(self.adapters.counts["start"], 1)

    def test_P12_lost_start_response_reconciles_only_original(self):
        self.adapters.lose_start = True
        pending = self.dc.launch(self.leader)
        self.assertEqual(pending["state"], "unknown")
        self.restart()
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        recovered = self.dc.reconcile_launch(pending["id"])
        self.assertEqual(recovered["state"], "live")
        self.assertEqual(self.adapters.counts["start"], 1)

    def test_P13_replaced_leader_preserves_worker_and_reads_inbox(self):
        leader, worker = self.launch_both()
        self.dc.record_inbox(self.leader, "result-message-1", {"task": self.worker})
        self.hold(leader)
        self.adapters.update_alias("Astra 6.2", self.clock(), "exhausted")
        self.adapters.inbox_ready = False
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.assertTrue(self.dc.accept_result(worker["id"], {"ok": True}))
        self.adapters.inbox_ready = True
        replacement = self.dc.launch(self.leader)
        self.assertEqual(replacement["model"], "Sol 6.2")
        self.assertEqual(self.adapters.adoptions[-1]["messages"], ["result-message-1"])
        self.assertEqual(self.adapters.adoptions[-1]["tasks"], [self.worker])
        self.assertEqual(self.dc.dispatch(worker["id"])["state"], "live")

    def test_P14_worker_failover_does_not_replace_leader(self):
        leader, worker = self.launch_both()
        self.hold(worker)
        self.adapters.update_alias("Terra 6.1", self.clock(), "exhausted")
        replacement = self.dc.launch(self.worker)
        self.assertEqual(replacement["model"], "Muse Spark 1.3")
        self.assertEqual(replacement["task_id"], worker["task_id"])
        self.assertEqual(replacement["worktree"], worker["worktree"])
        self.assertEqual(self.dc.dispatch(leader["id"])["state"], "live")
        self.assertFalse(self.dc.accept_result(worker["id"], {"ok": True}))

    def test_P15_unconfirmed_stop_leaves_reservation(self):
        old = self.dc.launch(self.leader)
        self.dc.hold_context(old["id"], "quota")
        self.adapters.stop_confirmed = False
        self.assertFalse(self.dc.fence(old["id"]))
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.assertEqual(self.adapters.counts["start"], 1)
        self.assertEqual(self.dc.dispatch(old["id"])["state"], "fence_pending")

    def test_P16_duplicate_or_reentrant_start_has_one_intent(self):
        def duplicate(_):
            self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        self.adapters.on_start = duplicate
        old = self.dc.launch(self.leader)
        self.assertEqual(old["epoch"], 1)
        self.assertEqual(self.adapters.counts["start"], 1)

    def test_P17_abrupt_loss_uses_last_safe_checkpoint(self):
        old = self.dc.launch(self.leader)
        safe = self.dc.checkpoint(old["id"], {"worktree": "hash1", "evidence": ["ev1"]})
        continuation = self.dc.hold_context(old["id"], "abrupt")
        info = self.dc.continuation(continuation)
        self.assertEqual(info["checkpoint_id"], safe)
        self.assertEqual(info["evidence"], {"worktree": "hash1", "evidence": ["ev1"]})
        self.assertEqual(info["cause"], "abrupt")

    def test_P19_P20_P21_bad_reset_and_restart_before_and_after_claim(self):
        old = self.dc.launch(self.leader)
        continuation = self.hold(old, "context")
        self.restart()
        self.assertEqual(self.dc.continuation(continuation)["state"], "held")
        self.assertEqual(self.dc.hold_context(old["id"], "context"), continuation)
        self.dc.wait("ci", "PR@head")
        with self.assertRaises(Hold):
            self.dc.claim_clear(continuation, {"context": old["context"]})
        self.assertEqual(self.dc.continuation(continuation)["state"], "held")
        proof = self.adapters.clear_proof(old, continuation, "fresh")
        self.restart()
        resumed = self.dc.claim_clear(continuation, proof)
        self.assertEqual(self.dc.status()["wait"]["target"], "PR@head")
        self.restart()
        self.assertEqual(self.dc.dispatch(resumed["id"])["state"], "suspended")
        with self.assertRaises(Hold):
            self.dc.claim_clear(continuation, proof)

    def test_P23_approval_is_exact_owner_current_and_one_use(self):
        _, worker = self.launch_both()
        a = self.dc.prepare_action(worker["id"], "commit", "fixture branch", {"tree": "tree", "parent": "p", "message": "m"})
        for owner, key, version in [("owner", a["hash"], a["item_version"]),
                                    (self.adapters.owner, "wrong", a["item_version"]),
                                    (self.adapters.owner, a["hash"], 40)]:
            with self.assertRaises(Hold):
                self.dc.approve_action(owner, a["id"], key, version)
        self.dc.approve_action(self.adapters.owner, a["id"], a["hash"], a["item_version"])
        self.assertTrue(self.dc.execute_action(a["id"], worker["id"]))
        with self.assertRaises(Hold):
            self.dc.execute_action(a["id"], worker["id"])
        self.assertEqual(self.adapters.counts["commit"], 1)

    def test_P24_P25_matching_review_and_changed_head_invalidate_merge(self):
        _, worker = self.launch_both()
        self.dc.implementation_verified(self.adapters.owner, {"tests": "passed", "diff": "d", "actions": []})
        self.dc.set_pr("fixture/repo#1", "head-1", "base-1", ["gate"])
        self.assertFalse(self.dc.observe_review("other/repo#1", "head-1", "base-1", "ITU",
                                               check_ids={"gate": "wrong"}, review_id="r1"))
        self.assertFalse(self.dc.observe_review("fixture/repo#1", "old", "base-1", "ITU",
                                               check_ids={"gate": "wrong"}, review_id="r1"))
        self.assertTrue(self.dc.observe_review("fixture/repo#1", "head-1", "base-1", "ITU",
                                              check_ids={"gate": "check-1"}, review_id="r2"))
        release = self.dc.assign_release(self.adapters.owner, worker["id"])
        merge = self.approve("merge", "fixture/repo#1", {"head": "head-1", "base": "base-1",
                             "method": "squash", "auto_deploy": False}, release)
        self.dc.set_pr("fixture/repo#1", "head-2", "base-1", ["gate"])
        self.assertEqual(self.dc.status()["goal"]["phase"], "PR_VERIFICATION")
        with self.assertRaises(Hold):
            self.dc.execute_action(merge["id"], release["id"])
        self.assertEqual(self.adapters.counts["merge"], 0)

    def test_P26_merge_that_deploys_requires_both_approvals(self):
        _, worker = self.launch_both()
        self.review()
        release = self.dc.assign_release(self.adapters.owner, worker["id"])
        args = {"head": "head-1", "base": "base-1", "method": "squash",
                "pipeline": "fixture-pipeline", "environment": "fixture-env"}
        merge = self.approve("merge", "fixture/repo#1", dict(args, auto_deploy=True), release)
        with self.assertRaises(Hold):
            self.dc.execute_action(merge["id"], release["id"])
        self.assertEqual(self.adapters.counts["merge"], 0)
        deploy = self.approve("auto-deploy", "fixture/repo#1", args, release)
        self.assertTrue(self.dc.execute_action(merge["id"], release["id"]))
        self.assertEqual(self.dc.action(deploy["id"])["state"], "unknown")
        self.assertEqual(self.adapters.counts["auto-deploy"], 0)

    def test_P27_P28_deploy_timeout_reconciles_without_repeating(self):
        _, worker = self.launch_both()
        self.review()
        release = self.dc.assign_release(self.adapters.owner, worker["id"])
        merge = self.approve("merge", "fixture/repo#1", {"head": "head-1", "base": "base-1",
                             "method": "squash", "auto_deploy": False}, release)
        self.assertTrue(self.dc.execute_action(merge["id"], release["id"]))
        action = self.approve("deploy", "fixture-env", {"artifact": "artifact-01",
                              "pipeline": "fixture-pipeline", "merge_source": merge["id"]}, release)
        self.adapters.lose_action = True
        self.assertFalse(self.dc.execute_action(action["id"], release["id"]))
        self.restart()
        self.adapters.reconcile_known = False
        self.assertFalse(self.dc.reconcile_action(action["id"]))
        self.assertEqual(self.dc.action(action["id"])["state"], "unknown")
        self.adapters.reconcile_known = True
        self.assertTrue(self.dc.reconcile_action(action["id"]))
        self.assertEqual(self.adapters.counts["deploy"], 1)
        self.assertEqual(self.dc.status()["goal"]["phase"], "RELEASE_VERIFICATION")

    def test_P29_item_update_cas_preserves_concurrent_change(self):
        self.adapters.item_version = 5
        receipt = self.dc.sync_item("waiting", expected_version=1)
        self.assertFalse(receipt)
        self.assertEqual(self.adapters.item_version, 5)
        self.assertEqual(self.dc.status()["goal"]["item_version"], 5)

    def test_P30_terminal_cannot_be_reopened_or_claim_continuation(self):
        old = self.dc.launch(self.leader)
        continuation = self.hold(old, "context")
        proof = self.adapters.clear_proof(old, continuation, "fresh")
        self.dc.cancel(self.adapters.owner)
        self.assertFalse(self.dc.wake("event", "anything", True))
        self.assertEqual(self.dc.launch(self.leader)["status"], "NO_WORK")
        with self.assertRaises(Hold):
            self.dc.claim_clear(continuation, proof)
        self.assertEqual(self.dc.status()["goal"]["status"], "CANCELLED")

    def test_P31_per_context_clock_and_regression(self):
        leader = self.dc.launch(self.leader)
        self.clock.advance(60)
        worker = self.dc.launch(self.worker)
        self.clock.advance(14340)
        self.assertTrue(self.dc.context_due(leader["id"]))
        self.assertFalse(self.dc.context_due(worker["id"]))
        self.dc.checkpoint(worker["id"], {"worktree": "saved"})
        self.restart()
        self.clock.advance(-100)
        self.assertTrue(self.dc.context_due(worker["id"]))
        self.assertTrue(self.dc.context_due(worker["id"], early=True))

    def test_P31_expired_lease_holds_mutations_before_watchdog_tick(self):
        _, worker = self.launch_both()
        args = {"parent": "p", "tree": "tree", "message": "m"}
        self.clock.advance(14399)
        action = self.approve("commit", "fixture branch", args, worker)
        self.clock.advance(1)
        with self.assertRaises(Hold):
            self.dc.execute_action(action["id"], worker["id"])
        with self.assertRaises(Hold):
            self.dc.prepare_action(worker["id"], "commit", "fixture branch", args)
        self.assertEqual(self.adapters.counts["commit"], 0)

    def test_P32_policy_activation_is_pinned_and_pause_gates_new_dispatch(self):
        leader = self.dc.launch(self.leader)
        draft = defaults()
        rows = draft["roles"]["leader"]["models"]
        rows[0], rows[1] = rows[1], rows[0]
        for rank, r in enumerate(rows, 1):
            r["rank"] = rank
        saved = self.dc.save_draft(draft, 1)
        with self.assertRaises(Hold):
            self.dc.save_draft(draft, 1)
        with self.assertRaises(Hold):
            self.dc.activate_fixture(self.adapters.owner, saved["revision"], saved["hash"], 9)
        with self.assertRaises(Hold):
            self.dc.activate_fixture(self.adapters.owner, saved["revision"], saved["hash"], 1)
        saved = self.dc.save_draft(bind_fixture(draft), saved["revision"])
        self.dc.activate_fixture(self.adapters.owner, saved["revision"], saved["hash"], 1)
        self.assertEqual(self.dc.dispatch(leader["id"])["policy_revision"], 1)
        self.dc.pause(self.adapters.owner, True)
        self.assertEqual(self.dc.launch(self.worker)["status"], "NO_WORK")
        self.dc.pause(self.adapters.owner, False)
        from delivery_control.presets import pin
        self.assertEqual(self.dc.session_policy(self.worker)["policy_revision"], 1)
        self.dc.assign_preset(self.adapters.owner, self.worker, "fixture-default", saved["revision"],
                              expected=pin(self.dc.session_policy(self.worker)))
        self.assertEqual(self.dc.launch(self.worker)["policy_revision"], saved["revision"])

    def test_P33_persisted_backoff_and_one_process_lock(self):
        with self.assertRaises(Hold):
            Controller(self.directory, self.adapters, self.clock)
        self.adapters.poll_timeout = True
        first = self.dc.check_once()
        self.assertEqual(first["status"], "backoff")
        self.restart()
        self.adapters.poll_timeout = False
        self.assertEqual(self.dc.check_once()["status"], "waiting")
        self.clock.advance(first["next_due"] - self.clock())
        self.assertEqual(self.dc.check_once()["status"], "observed")
        self.assertEqual(self.adapters.counts["poll"], 2)

    def test_watchdog_switches_provider_after_verified_stop(self):
        leader, worker = self.launch_both()
        evidence = {"tests": ["worker tests passed"]}
        checkpoint = self.dc.checkpoint(worker["id"], evidence)
        self.adapters.update_alias(worker["model"], self.clock(), "exhausted")
        self.adapters.stop_confirmed = False
        self.dc.check_once()
        continuation = self.dc.continuation_for(worker["id"])
        self.assertEqual(continuation["checkpoint_id"], checkpoint)
        self.assertEqual(self.dc.dispatch(worker["id"])["state"], "fence_pending")
        self.assertEqual(self.adapters.counts["start"], 2)

        self.adapters.stop_confirmed = True
        self.adapters.lose_start = True
        self.clock.advance(15)
        self.dc.check_once()
        attempted = self.dc.last_dispatch(self.worker)
        self.assertEqual(attempted["state"], "unknown")
        self.assertEqual(attempted["binding"]["provider_hint"], "muse")
        self.assertEqual(attempted["worktree"], worker["worktree"])
        self.assertEqual(self.dc.continuation(continuation["id"])["state"], "held")
        self.assertFalse(self.dc.accept_result(worker["id"], evidence))

        self.restart()
        receipt = self.adapters.starts[attempted["id"]]
        receipt["resume_checkpoint"] = "wrong-checkpoint"
        self.clock.advance(15)
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(self.worker)["state"], "unknown")
        self.assertEqual(self.dc.continuation(continuation["id"])["state"], "held")

        receipt["resume_checkpoint"] = checkpoint
        self.clock.advance(15)
        self.dc.check_once()
        replacement = self.dc.last_dispatch(self.worker)
        self.assertEqual(replacement["id"], attempted["id"])
        self.assertEqual(replacement["state"], "live")
        self.assertEqual(replacement["receipt"]["resume_checkpoint"], checkpoint)
        self.assertEqual(self.dc.continuation(continuation["id"])["claimed_by"], replacement["id"])
        followup = self.dc.continuation(self.dc.hold_context(replacement["id"], "early"))
        self.assertEqual(followup["evidence"], evidence)
        self.assertEqual(self.dc.last_dispatch(self.leader)["id"], leader["id"])
        self.assertEqual(self.adapters.counts["start"], 3)

    def test_watchdog_waits_for_the_next_available_provider(self):
        _, worker = self.launch_both()
        for row in self.policy["roles"]["worker"]["models"]:
            self.adapters.update_alias(row["alias"], self.clock(), "exhausted", retry_at=self.clock()+120)
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(self.worker)["state"], "fenced")
        self.assertEqual(self.dc.status()["wait"]["reason"], "WAIT_ALL_UNAVAILABLE")
        self.assertEqual(self.adapters.counts["start"], 2)

        self.clock.advance(15)
        self.adapters.update_alias("Muse Spark 1.3", self.clock(), "ready")
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(self.worker)["model"], "Muse Spark 1.3")
        self.assertIsNone(self.dc.status()["wait"])
        self.clock.advance(15)
        self.dc.check_once()
        self.assertEqual(self.adapters.counts["stop"], 1)
        self.assertEqual(self.adapters.counts["start"], 3)

    def test_watchdog_requires_scoped_exhaustion_and_respects_delivery_wait(self):
        _, worker = self.launch_both()
        self.adapters.update_alias(worker["model"], self.clock(), "exhausted")
        self.adapters.observations[worker["model"]]["host"] = "unrelated-host"
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(self.worker)["state"], "live")

        self.dc.wait("ci", "PR#1@head")
        self.clock.advance(15)
        self.adapters.update_alias(worker["model"], self.clock(), "exhausted")
        self.dc.check_once()
        self.assertEqual(self.dc.last_dispatch(self.worker)["state"], "live")
        self.assertEqual(self.adapters.counts["stop"], 0)
        self.assertEqual(self.adapters.counts["start"], 2)

    def test_verified_mutation_cannot_repeat_in_new_epoch(self):
        _, worker = self.launch_both()
        args = {"parent": "p", "tree": "tree", "message": "m"}
        action = self.approve("commit", "fixture branch", args, worker)
        self.assertTrue(self.dc.execute_action(action["id"], worker["id"]))
        self.hold(worker, "safe-boundary")
        new = self.dc.launch(self.worker)
        with self.assertRaises(Hold):
            self.dc.prepare_action(new["id"], "commit", "fixture branch", args)
        self.assertEqual(self.adapters.counts["commit"], 1)

    def test_U05_spoofed_owner_and_unknown_action_are_denied(self):
        _, worker = self.launch_both()
        with self.assertRaises(Hold):
            self.dc.pause({"owner": True}, True)
        with self.assertRaises(Hold):
            self.dc.prepare_action(worker["id"], "exec", "fixture", {"cmd": "echo unsafe"})
        self.assertEqual(self.adapters.counts["exec"], 0)
