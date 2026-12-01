from pathlib import Path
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
