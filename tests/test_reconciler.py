from pathlib import Path
from dataclasses import replace
import tempfile
import unittest

from delivery_control.reconciler import Journal, Observation, Profile, Supervisor, Task, View
from delivery_control.store import Hold


class OrcaFixture:
    def __init__(self):
        self.views = {}
        self.health = {}
        self.effects = []
        self.probes = []
        self.lost_start = False
        self.drop_start = False

    def inspect(self, task):
        return self.views.setdefault(task.key, View("ready"))

    def probe(self, profile):
        self.probes.append(profile.id)
        return self.health.get(profile.id, Observation("healthy"))

    def preflight(self, task):
        pass

    def stop(self, task, dispatch, checkpoint):
        old = self.views[task.key]
        assert old.owner == dispatch and old.checkpoint == checkpoint
        self.effects.append(("stop", dispatch))
        self.views[task.key] = View("failed", last=dispatch, profile=old.profile,
                                    checkpoint=old.checkpoint, safe=True)
        return {"dispatch": dispatch, "state": "stopped", "process_action": "closed_agent_terminal",
                "helpers_clear": True}

    def start(self, task, profile, previous, checkpoint):
        old = self.views[task.key]
        assert old.owner is None and old.last == previous
        self.effects.append(("start", profile.id))
        if not self.drop_start:
            dispatch = "dispatch-" + str(len(self.effects))
            self.views[task.key] = View("dispatched", owner=dispatch, last=dispatch,
                                        profile=profile.id, predecessor=previous,
                                        checkpoint="next-" + dispatch, safe=True, adopted=checkpoint)
        if self.lost_start or self.drop_start:
            raise Hold("injected uncertainty")
        return {"dispatch": dispatch, "state": "ready"}


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.clock = 1000
        self.orca = OrcaFixture()
        self.profiles = tuple(Profile(name, "agent-" + name, "model", None, name)
                              for name in ("P1", "P2", "P3"))
        self.task = Task("task", "preset", self.profiles, cooldown=10, poll=5)
        self.open()
        self.addCleanup(lambda: self.journal.close())

    def open(self):
        self.journal = Journal(self.path)
        self.controller = Supervisor(self.journal, self.orca, lambda: self.clock)

    def tick(self, n=5, task=None, step=5):
        for _ in range(n):
            result = self.controller.reconcile(task or self.task)
            self.clock += step
        return result

    def lose(self, *names, reset=None):
        for name in names:
            self.orca.health[name] = Observation("quota_exhausted", reset)

    def restore(self, *names):
        for name in names:
            del self.orca.health[name]

    def launches(self):
        return [value for kind, value in self.orca.effects if kind == "start"]

    def enrolled_source(self):
        self.task = replace(self.task, source_dispatch="original", enrollment="revision-1")
        self.orca.views["task"] = View("dispatched", "original", "original", "P1", checkpoint="sha", safe=True)

    def test_selected_worker_forwards_only_after_fence_and_ack(self):
        self.enrolled_source()
        self.lose("P1")
        self.assertEqual(self.tick(1)["pending"]["action"], "stop")
        self.journal.close()
        self.open()
        self.assertEqual(self.tick(1)["status"], "paused")
        self.assertEqual(self.tick(1)["pending"]["action"], "start")
        successor = self.orca.views["task"]
        self.orca.views["task"] = replace(successor, adopted=None)
        self.assertNotEqual(self.tick(2).get("owner"), successor.owner)
        self.orca.views["task"] = successor
        self.assertEqual(self.tick(1)["owner"], successor.owner)
        self.lose("P2")
        self.orca.lost_start = True
        self.tick(3)
        self.journal.close()
        self.open()
        self.assertEqual(self.tick()["profile"], "P3")
        self.assertEqual(self.launches(), ["P2", "P3"])

    def test_selected_worker_requires_exact_owner_exhaustion_and_eligible_successor(self):
        self.enrolled_source()
        source = self.orca.views["task"]
        self.orca.views["task"] = replace(source, owner="other", last="other")
        self.assertEqual(self.tick(1)["reason"], "enrolled_source_unverified")
        self.orca.views["task"] = source
        for signal in ("unknown", "recovering", "rate_limited", "authentication_required", "unavailable"):
            self.orca.health["P1"] = Observation(signal)
            self.tick(1)
        self.lose("P1", "P2", "P3")
        self.assertEqual(self.tick(1)["reason"], "no_eligible_profile")
        self.orca.health["P2"] = Observation("healthy")
        self.orca.views["task"] = replace(source, safe=False)
        self.assertEqual(self.tick(1)["reason"], "safe_checkpoint_unverified")
        self.orca.views["task"] = replace(source, status="failed", owner=None)
        self.assertEqual(self.tick(1)["reason"], "source_fence_unverified")
        self.assertEqual(self.orca.effects, [])

    def test_selected_worker_ambiguous_stop_is_read_only_after_restart(self):
        self.enrolled_source()
        self.lose("P1")
        def ambiguous(*args):
            self.orca.effects.append(("stop", "original"))
            raise Hold("timeout")
        self.orca.stop = ambiguous
        self.tick(1)
        self.journal.close()
        self.open()
        self.assertEqual(self.tick()["reason"], "stop_receipt_unverified")
        self.assertEqual(self.orca.effects, [("stop", "original")])

    def test_priority_failover_and_failback_at_every_rank(self):
        self.assertEqual(self.tick()["profile"], "P1")
        self.lose("P1")
        self.assertEqual(self.tick()["profile"], "P2")
        self.lose("P2")
        self.assertEqual(self.tick()["profile"], "P3")
        self.restore("P2")
        self.assertEqual(self.tick()["profile"], "P2")
        self.restore("P1")
        self.assertEqual(self.tick()["profile"], "P1")
        self.assertEqual(self.launches(), ["P1", "P2", "P3", "P2", "P1"])

    def test_simultaneous_recovery_selects_best_directly_and_lower_recovery_is_ignored(self):
        self.lose("P1", "P2")
        self.assertEqual(self.tick()["profile"], "P3")
        self.restore("P1", "P2")
        self.assertEqual(self.tick()["profile"], "P1")
        self.lose("P2")
        self.tick()
        self.restore("P2")
        self.tick()
        self.assertEqual(self.launches(), ["P3", "P1"])

    def test_all_unavailable_pause_and_resume_only_after_fresh_allowance(self):
        self.assertEqual(self.tick()["profile"], "P1")
        self.lose("P1", "P2", "P3", reset=self.clock + 30)
        self.assertEqual(self.tick()["status"], "paused")
        self.assertIsNone(self.orca.inspect(self.task).owner)
        self.assertEqual(self.tick(5)["status"], "paused")
        self.assertEqual(self.launches(), ["P1"])
        self.restore("P2")
        self.assertEqual(self.tick(8)["profile"], "P2")

    def test_failback_waits_until_checkpoint_and_never_stops_running_tool(self):
        self.lose("P1")
        self.assertEqual(self.tick()["profile"], "P2")
        live = self.orca.inspect(self.task)
        self.orca.views[self.task.key] = View("dispatched", live.owner, live.last, live.profile,
                                             checkpoint=live.checkpoint, safe=False)
        self.restore("P1")
        self.assertEqual(self.tick()["status"], "waiting_for_checkpoint")
        self.assertEqual(self.orca.effects, [("start", "P2")])
        self.orca.views[self.task.key] = live
        self.assertEqual(self.tick()["profile"], "P1")

    def test_restart_adopts_exact_successor_without_repeating_ambiguous_mutation(self):
        self.tick()
        self.lose("P1")
        self.orca.lost_start = True
        self.tick(2)
        self.journal.close()
        self.open()
        self.assertEqual(self.tick()["profile"], "P2")
        self.assertEqual(self.launches(), ["P1", "P2"])

    def test_failed_handoff_holds_and_does_not_blindly_relaunch(self):
        self.tick()
        self.lose("P1")
        self.orca.drop_start = True
        self.tick()
        self.journal.close()
        self.open()
        self.assertEqual(self.tick(15)["status"], "handoff_in_progress")
        self.assertEqual(self.launches(), ["P1", "P2"])

    def test_complete_is_terminal_and_second_supervisor_cannot_write(self):
        self.tick()
        with self.assertRaises(Hold):
            Journal(self.path)
        self.orca.views[self.task.key] = View("completed")
        self.assertEqual(self.tick()["status"], "completed")
        self.orca.views[self.task.key] = View("ready")
        self.assertEqual(self.tick()["status"], "completed")
        self.assertEqual(self.launches(), ["P1"])

    def test_concurrent_sessions_share_only_the_explicit_exhausted_group(self):
        shared = Profile("other", "agent-P1", "other-model", None, "P1")
        other = Task("other", "different", (shared, self.profiles[2]), cooldown=10, poll=5)
        self.lose("P1")
        self.assertEqual(self.tick()["profile"], "P2")
        self.assertEqual(self.tick(1, other, step=0)["desired"], "P3")
        self.assertNotIn("other", self.orca.probes)
        self.assertEqual(self.tick(1, other)["profile"], "P3")

    def test_unknown_higher_profile_does_not_block_known_healthy_fallback(self):
        self.orca.health["P1"] = Observation("unknown")
        self.assertEqual(self.tick()["profile"], "P2")

    def test_higher_profile_has_to_remain_healthy_through_cooldown(self):
        self.lose("P1")
        self.tick(2, step=1)
        self.restore("P1")
        self.clock += 4
        self.tick(1, step=0)
        self.assertEqual(self.launches(), ["P2"])
        self.clock += 11
        self.assertEqual(self.tick()["profile"], "P1")

    def test_native_request_readback_survives_restart_without_resending_stop(self):
        from delivery_control.native_reconciler import UncertainMutation
        self.enrolled_source()
        self.lose("P1")
        request = "c6d06dc5-3697-45c8-ad5e-38b8e496097d"
        stop = self.orca.stop
        receipts = {}
        def lose_reply(*args):
            receipts[request] = stop(*args)
            raise UncertainMutation(request)
        self.orca.stop = lose_reply
        self.orca.recorded_receipt = lambda action, key: dict(receipts[key], request_id=key)
        intent = self.tick(1)["pending"]
        self.assertEqual(intent["request_id"], request)
        self.journal.close()
        self.open()
        result = self.tick(1)
        self.assertEqual(result["stop_receipt"]["request_id"], request)
        self.assertEqual(result["pending"]["operation_id"], intent["operation_id"])
        self.assertEqual(self.tick(1)["fenced"], intent)
        self.assertEqual(self.orca.effects, [("stop", "original")])

    def test_fast_completed_successor_requires_matching_native_adoption(self):
        self.enrolled_source()
        self.lose("P1")
        self.tick(3)
        successor = self.orca.views["task"]
        self.orca.views["task"] = replace(successor, status="completed", owner=None, adopted=None)
        self.assertEqual(self.tick(1)["reason"], "native_effect_or_adoption_unverified")
        self.orca.views["task"] = replace(successor, status="completed", owner=None)
        state = self.tick(1)
        self.assertEqual((state["status"], state["last"], state["adopted"]), ("completed", successor.last, "sha"))
        self.assertEqual(self.launches(), ["P2"])
