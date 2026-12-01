"""P0 watchdog tests: bidirectional Bot routing, durable holds, authority.

Fake Orca adapter + fake clock + temporary ledger only. No native calls,
no provider quota is consumed. See ACCEPTANCE-TESTS.md IDs in test names.
"""
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest

from delivery_control.reconciler import (
    Journal, Observation, Profile, Supervisor, Task, View, plan_route,
)
from delivery_control.store import Hold


class Fixture:
    def __init__(self):
        self.views = {}
        self.health = {}
        self.effects = []
        self.authority = True

    def inspect(self, task):
        return self.views.setdefault(task.key, View("ready"))

    def probe(self, profile):
        return self.health.get(profile.id, Observation("healthy"))

    def preflight(self, task):
        if not self.authority:
            raise Hold("Caller is not the enrolled run coordinator")

    def stop(self, task, dispatch, checkpoint):
        old = self.views[task.key]
        self.effects.append(("stop", dispatch))
        self.views[task.key] = View("failed", last=dispatch, profile=old.profile,
                                    checkpoint=old.checkpoint, safe=True)
        return {"dispatch": dispatch, "state": "stopped",
                "process_action": "closed_agent_terminal", "helpers_clear": True}

    def start(self, task, profile, previous, checkpoint):
        self.effects.append(("start", profile.id))
        dispatch = "dispatch-" + str(len(self.effects))
        self.views[task.key] = View("dispatched", owner=dispatch, last=dispatch,
                                    profile=profile.id, predecessor=previous,
                                    checkpoint=checkpoint, safe=True, adopted=checkpoint)
        return {"dispatch": dispatch, "state": "ready"}


class P0Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.clock = 1000
        self.orca = Fixture()
        self.profiles = tuple(Profile(n, "agent-" + n, "model", None, "local/agent-" + n + "/a/b")
                              for n in ("P1", "P2", "P3"))
        self.journal = Journal(self.path)
        self.addCleanup(self.journal.close)
        self.controller = Supervisor(self.journal, self.orca, lambda: self.clock)

    def bot_task(self, failback="safe_checkpoint", key="task"):
        task = Task(key, "preset", self.profiles, cooldown=10, poll=1,
                    enrollment="rev-1", source_dispatch="original", failback=failback)
        self.orca.views[key] = View("dispatched", "original", "original", "P1",
                                    checkpoint="sha", safe=True)
        return task

    def drive_to(self, task, profile):
        # Fail the worker down the chain with real stop/start passes until it
        # runs on `profile`, then restore every profile to healthy.
        order = [p.id for p in self.profiles]
        for higher in order[:order.index(profile)]:
            self.orca.health[higher] = Observation("quota_exhausted")
        result = None
        for _ in range(12):
            result = self.controller.reconcile(task)
            self.clock += 2
            if result["status"] == "running" and self.orca.views[task.key].profile == profile:
                break
        for higher in order[:order.index(profile)]:
            del self.orca.health[higher]
        self.assertEqual(result["status"], "running")
        self.orca.effects.clear()
        self.assertEqual(self.orca.views[task.key].profile, profile)

    def tick(self, task, n=1, step=5):
        result = None
        for _ in range(n):
            result = self.controller.reconcile(task)
            self.clock += step
        return result

    # A03/A04/A05: planner is pure and direction-aware.
    def test_planner_failback_modes(self):
        obs = {"P1": "healthy", "P2": "healthy", "P3": "healthy"}
        self.assertEqual(plan_route(self.profiles, obs, "P2", "safe_checkpoint", True),
                         (self.profiles[0], "failback"))
        self.assertEqual(plan_route(self.profiles, obs, "P2", "next_task", True), (None, "keep"))
        self.assertEqual(plan_route(self.profiles, obs, "P2", "never", True), (None, "keep"))
        self.assertEqual(plan_route(self.profiles, obs, "P2", "safe_checkpoint", False), (None, "keep"))
        self.assertEqual(plan_route(self.profiles, obs, None, "next_task", False),
                         (self.profiles[0], "start"))

    # A05: the active last-priority profile is probed too.
    def test_bot_last_priority_health_is_probed(self):
        task = self.bot_task()
        self.drive_to(task, "P3")
        result = self.tick(task)
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["profile"], "P3")

    # A03: recovered higher priority + dwell + safe checkpoint -> failback.
    def test_bot_safe_checkpoint_failback(self):
        task = self.bot_task(failback="safe_checkpoint")
        self.drive_to(task, "P2")
        result = self.tick(task, n=10, step=3)
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["profile"], "P1")
        self.assertEqual(self.orca.effects[-1], ("start", "P1"))

    # A04: next_task / never never switch mid-task.
    def test_bot_failback_deferred_by_policy(self):
        for mode in ("next_task", "never"):
            task = self.bot_task(failback=mode, key="task-" + mode)
            self.drive_to(task, "P2")
            result = self.tick(task, n=4)
            self.assertEqual((mode, result["status"]), (mode, "running"))
            self.assertEqual(result["profile"], "P2")
            self.assertEqual(self.orca.effects, [])


    # A05: last priority exhausted, higher recovered -> move up immediately.
    def test_bot_last_priority_exhausted_moves_up(self):
        task = self.bot_task()
        self.drive_to(task, "P3")
        self.orca.health["P3"] = Observation("quota_exhausted")
        result = self.tick(task)
        self.assertEqual(result["pending"]["action"], "stop")
        self.assertEqual(result["pending"]["target"], "P1")

    # A01: no coordinator authority -> hold before any native effect.
    def test_bot_missing_authority_holds_without_effects(self):
        task = self.bot_task()
        self.orca.health["P1"] = Observation("quota_exhausted")
        self.orca.authority = False
        result = self.tick(task)
        self.assertEqual(result["reason"], "native_coordinator_unavailable")
        self.assertEqual(self.orca.effects, [])

    # A09: a periodic snapshot is not a quiesced handoff checkpoint.
    def test_bot_snapshot_alone_never_authorizes_stop(self):
        task = self.bot_task()
        self.orca.health["P1"] = Observation("quota_exhausted")
        self.orca.views["task"] = View("dispatched", "original", "original", "P1",
                                       checkpoint=None, safe=False, snapshot="snap-1")
        result = self.tick(task)
        self.assertEqual(result["status"], "waiting_for_checkpoint")
        self.assertEqual(self.orca.effects, [])

    # A13: target lost after decision -> fresh recheck holds, no start.
    def test_bot_target_unavailable_at_mutation_holds(self):
        task = self.bot_task()
        self.orca.health["P1"] = Observation("quota_exhausted")
        calls = []

        def flaky(profile):
            calls.append(profile.id)
            if profile.id == "P2" and calls.count("P2") > 1:
                return Observation("unknown")
            return self.orca.health.get(profile.id, Observation("healthy"))

        self.orca.probe = flaky
        result = self.tick(task)
        self.assertEqual(result["reason"], "fresh_quota_unverified")
        self.assertEqual([e for e in self.orca.effects if e[0] == "start"], [])

    # A10: ambiguous stop stays held with growing age, never resent.
    def test_ambiguous_stop_age_is_observable_and_never_resent(self):
        task = self.bot_task()
        self.orca.health["P1"] = Observation("quota_exhausted")

        def ambiguous(task_, dispatch, checkpoint):
            self.orca.effects.append(("stop", dispatch))
            raise Hold("timeout")

        self.orca.stop = ambiguous
        first = self.tick(task)
        self.assertEqual(first["status"], "handoff_in_progress")
        self.clock += 600
        held = self.tick(task)
        self.assertEqual(held["reason"], "stop_receipt_unverified")
        self.assertGreaterEqual(held["pending_age_seconds"], 600)
        self.assertEqual(held["resolution"], "awaiting_native_readback")
        self.assertEqual(self.orca.effects, [("stop", "original")])

    # A19/P1: an exhausted handoff budget holds instead of flapping.
    def test_handoff_budget_blocks_further_cycles(self):
        task = replace(self.bot_task(failback="safe_checkpoint"), handoff_budget=1)
        self.drive_to(task, "P2")
        result = self.tick(task, n=6, step=3)
        self.assertEqual(result["reason"], "handoff_budget_exhausted")
        self.assertEqual(result["profile"], "P2")
        self.assertEqual(self.orca.effects, [])

    # P1: identical verified scopes share one probe across enrollments.
    def test_selected_health_shares_verified_scope(self):
        probes = []
        original = self.orca.probe

        def counting(profile):
            probes.append(profile.id)
            return original(profile)

        self.orca.probe = counting
        first = self.bot_task(key="task-a")
        second = replace(first, key="task-b", enrollment="rev-2")
        self.controller.selected_health(first, self.profiles[0], self.clock)
        self.controller.selected_health(second, self.profiles[0], self.clock)
        self.assertEqual(probes, ["P1"])

    # A24: a legacy ledger pin without the failback field migrates once.
    def test_legacy_pin_without_failback_migrates(self):
        legacy = self.bot_task(failback="safe_checkpoint")
        self.assertEqual(self.tick(legacy)["status"], "running")
        upgraded = replace(legacy, failback="next_task")
        result = self.tick(upgraded)
        self.assertEqual(result["status"], "running")

    # A19: recovering profile inside dwell does not flap back.
    def test_bot_recovery_inside_dwell_does_not_flap(self):
        task = self.bot_task(failback="safe_checkpoint")
        self.drive_to(task, "P2")
        result = self.tick(task, n=1, step=1)
        self.assertEqual(result["status"], "running")
        self.assertEqual(self.orca.effects, [])


if __name__ == "__main__":
    unittest.main()
