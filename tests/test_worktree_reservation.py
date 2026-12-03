"""Issue #3: reserve each enrolled worktree for one unresolved writer."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from delivery_control import reservation, supervisor_cli
from delivery_control.native_reconciler import Binding
from delivery_control.reconciler import Journal, Profile, Supervisor, Task, View
from delivery_control.store import Hold
from tests.test_reconciler import OrcaFixture


PROFILES = [{"id": "p1", "agent": "codex", "model": "gpt-6.1-terra", "effort": "high",
             "group": "local/codex/default/base"}]


class SharedOrca(OrcaFixture):
    """One Orca host seen by two ledgers. Both enrolled tasks report ready and healthy."""


class WorktreeReservationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.tree = self.root / "tree"
        self.tree.mkdir()
        subprocess.run(["git", "init", "-q", str(self.tree)], check=True)
        self.other_tree = self.root / "other"
        self.other_tree.mkdir()
        subprocess.run(["git", "init", "-q", str(self.other_tree)], check=True)
        self.profile = Profile("p1", "codex", "gpt-6.1-terra", "high", "local/codex/default/base")

    def binding(self, key, tree=None, worktree_id="wt-1"):
        directory = self.root / ("checkpoints-" + key)
        directory.mkdir(mode=0o700, exist_ok=True)
        return Binding(Task(key, "preset", (self.profile,), cooldown=0, poll=15), "run", worktree_id,
                       tree or self.tree, directory, "Objective")

    def enrollment(self, *rows):
        path = self.root / "enrollment.json"
        if path.exists():
            path.unlink()
        tasks = []
        for key, tree, worktree_id in rows:
            directory = self.root / ("ck-" + key)
            directory.mkdir(mode=0o700, exist_ok=True)
            tasks.append({"task": key, "run": "run", "worktree_id": worktree_id, "worktree": str(tree),
                          "objective": "Objective", "checkpoint_directory": str(directory),
                          "preset": "preset", "profiles": PROFILES})
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump({"schema": 1, "tasks": tasks}, stream)
        return path

    def test_enrollment_rejects_one_worktree_for_two_tasks(self):
        same_path = self.enrollment(("a", self.tree, "wt-1"), ("b", self.tree, "wt-2"))
        with self.assertRaisesRegex(Hold, "only one task"):
            supervisor_cli.read_enrollment(same_path)
        held = supervisor_cli.read_enrollment(same_path, hold_conflicts=True)
        self.assertEqual(reservation.worktree_conflicts(held), {"a", "b"})

        same_id = self.enrollment(("a", self.tree, "wt-1"), ("b", self.other_tree, "wt-1"))
        with self.assertRaisesRegex(Hold, "only one task"):
            supervisor_cli.read_enrollment(same_id)

        distinct = self.enrollment(("a", self.tree, "wt-1"), ("b", self.other_tree, "wt-2"))
        bindings = supervisor_cli.read_enrollment(distinct)
        self.assertEqual(reservation.worktree_conflicts(bindings), set())

    def test_marker_admits_one_writer_across_ledgers(self):
        first, second = self.binding("a"), self.binding("b")
        ledger_a, ledger_b = self.root / "ledger-a", self.root / "ledger-b"
        reservation.claim(first, ledger_a)
        reservation.claim(first, ledger_a)  # Idempotent for the same writer.
        with self.assertRaisesRegex(Hold, "another unresolved writer"):
            reservation.claim(second, ledger_b)
        # Same task copied into another ledger is a different writer.
        with self.assertRaisesRegex(Hold, "another unresolved writer"):
            reservation.claim(first, ledger_b)
        self.assertFalse(reservation.release(second, ledger_b))
        self.assertEqual(reservation.holder(first)["task"], "a")
        self.assertTrue(reservation.release(first, ledger_a))
        reservation.claim(second, ledger_b)
        self.assertEqual(reservation.holder(first)["task"], "b")
        # The marker is in the Git directory, not the working tree that checkpoints fingerprint.
        self.assertEqual(list(self.tree.iterdir()), [self.tree / ".git"])

    def test_malformed_marker_holds(self):
        path = reservation.marker_path(self.tree)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, b"not json")
        os.close(fd)
        with self.assertRaisesRegex(Hold, "unreadable writer reservation") as raised:
            reservation.claim(self.binding("a"), self.root / "ledger")
        self.assertNotIsInstance(raised.exception, reservation.ReservedByOther)
        journal = Journal(self.root / "ledger")
        self.addCleanup(journal.close)
        state, admitted = supervisor_cli.reconcile_reserved(
            Supervisor(journal, SharedOrca(), lambda: 1000), self.root / "ledger", self.binding("a"), set())
        self.assertEqual((admitted, state["reason"]), (False, "worktree_reservation_unverified"))

    def test_interrupted_claim_leaves_no_partial_marker(self):
        # A crash before the link leaves only a temporary file, which never counts as a claim.
        path = reservation.marker_path(self.tree)
        stray = path.parent / ".delivery-control-writer.crashed"
        stray.write_text("")
        reservation.claim(self.binding("a"), self.root / "ledger")
        self.assertEqual(json.loads(path.read_text())["task"], "a")
        self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600")

    def test_missing_git_directory_is_unverified_not_free(self):
        plain = self.root / "plain"
        plain.mkdir()
        journal = Journal(self.root / "ledger")
        self.addCleanup(journal.close)
        orca = SharedOrca()
        state, admitted = supervisor_cli.reconcile_reserved(
            Supervisor(journal, orca, lambda: 1000), self.root / "ledger", self.binding("a", plain), set())
        self.assertEqual((admitted, state["reason"]), (False, "worktree_reservation_unverified"))
        self.assertEqual(orca.effects, [])

    def test_completed_tasks_do_not_conflict_or_block_re_enrollment(self):
        journal = Journal(self.root / "ledger")
        self.addCleanup(journal.close)
        old, new = self.binding("old"), self.binding("new")
        self.assertEqual(supervisor_cli.open_conflicts(journal, (old, new)), {"old", "new"})
        journal.save("task", "old", {"status": "completed"})
        self.assertEqual(supervisor_cli.open_conflicts(journal, (old, new)), set())

    def test_two_ledgers_start_at_most_once_until_completion(self):
        orca = SharedOrca()
        clock = [1000]
        journals = [Journal(self.root / "ledger-a"), Journal(self.root / "ledger-b")]
        self.addCleanup(lambda: [journal.close() for journal in journals])
        controllers = [Supervisor(journal, orca, lambda: clock[0]) for journal in journals]
        first, second = self.binding("a"), self.binding("b")
        # Resident and standalone entry points race over several passes in either order.
        for order in ((0, 1), (1, 0), (0, 1)):
            for index in order:
                binding = (first, second)[index]
                state, admitted = supervisor_cli.reconcile_reserved(
                    controllers[index], self.root / ("ledger-" + "ab"[index]), binding, set())
                if index == 1:
                    self.assertFalse(admitted)
                    self.assertEqual(state["reason"], "worktree_reserved_by_other_writer")
            clock[0] += 30
        self.assertEqual([effect for effect in orca.effects if effect[0] == "start"], [("start", "p1")])
        self.assertEqual(reservation.holder(first)["task"], "a")
        self.assertIsNone(journals[1].get("task", "b"))  # Held rows write nothing.

        # An unresolved mutation keeps the reservation.
        orca.views["a"] = View("dispatched", owner="dispatch-1", last="dispatch-1", profile="p1")
        supervisor_cli.reconcile_reserved(controllers[0], self.root / "ledger-a", first, set())
        self.assertEqual(reservation.holder(first)["task"], "a")

        # Proven native completion releases it, and only then can the other task start.
        orca.views["a"] = View("completed", last="dispatch-1")
        state, _ = supervisor_cli.reconcile_reserved(controllers[0], self.root / "ledger-a", first, set())
        self.assertEqual(state["status"], "completed")
        self.assertIsNone(reservation.holder(first))
        state, admitted = supervisor_cli.reconcile_reserved(controllers[1], self.root / "ledger-b", second, set())
        self.assertTrue(admitted)
        self.assertEqual([effect for effect in orca.effects if effect[0] == "start"],
                         [("start", "p1"), ("start", "p1")])

    def test_interrupted_launch_keeps_reservation_through_restart(self):
        orca = SharedOrca()
        orca.drop_start = True  # The start reaches Orca, the reply is lost.
        clock = [1000]
        first, second = self.binding("a"), self.binding("b")
        journal = Journal(self.root / "ledger-a")
        controller = Supervisor(journal, orca, lambda: clock[0])
        state, _ = supervisor_cli.reconcile_reserved(controller, self.root / "ledger-a", first, set())
        self.assertEqual(state["status"], "handoff_in_progress")
        journal.close()
        journal = Journal(self.root / "ledger-a")  # Restart over the same ledger.
        self.addCleanup(journal.close)
        controller = Supervisor(journal, orca, lambda: clock[0])
        supervisor_cli.reconcile_reserved(controller, self.root / "ledger-a", first, set())
        other = Journal(self.root / "ledger-b")
        self.addCleanup(other.close)
        _, admitted = supervisor_cli.reconcile_reserved(Supervisor(other, orca, lambda: clock[0]),
                                                        self.root / "ledger-b", second, set())
        self.assertFalse(admitted)
        self.assertEqual(len([effect for effect in orca.effects if effect[0] == "start"]), 1)

    def test_conflicting_rows_in_one_enrollment_are_held_without_effects(self):
        orca = SharedOrca()
        journal = Journal(self.root / "ledger")
        self.addCleanup(journal.close)
        controller = Supervisor(journal, orca, lambda: 1000)
        first, second = self.binding("a"), self.binding("b")
        conflicts = reservation.worktree_conflicts((first, second))
        for binding in (first, second):
            state, admitted = supervisor_cli.reconcile_reserved(controller, self.root / "ledger", binding, conflicts)
            self.assertFalse(admitted)
            self.assertEqual(state, {"status": "paused", "reason": "worktree_enrolled_twice"})
        self.assertEqual(orca.effects, [])
        self.assertIsNone(reservation.holder(first))
        report = supervisor_cli.held_report(first, state)
        self.assertEqual((report["status"], report["reason"], report["task"]), ("paused", "worktree_enrolled_twice", "a"))

    def test_distinct_worktrees_proceed_independently(self):
        orca = SharedOrca()
        journal = Journal(self.root / "ledger")
        self.addCleanup(journal.close)
        controller = Supervisor(journal, orca, lambda: 1000)
        first, second = self.binding("a"), self.binding("b", self.other_tree, "wt-2")
        for binding in (first, second):
            _, admitted = supervisor_cli.reconcile_reserved(controller, self.root / "ledger", binding, set())
            self.assertTrue(admitted)
        self.assertEqual(len(orca.effects), 2)

    def test_new_enrollment_refuses_an_already_enrolled_worktree(self):
        data = self.root / "profile" / "plugins-data" / "local.delivery-control"
        bucket = data / "bot-supervised"
        bucket.mkdir(parents=True, mode=0o700)
        path = bucket / "enrollment.json"
        link = self.root / "tree-link"
        link.symlink_to(self.tree)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump({"schema": 2, "tasks": [{"task": "a", "worktree": str(link), "worktree_id": "wt-1"}]}, stream)
        # Another spelling of the same directory, or the same Orca worktree ID, is the same worktree.
        self.assertEqual(supervisor_cli.enrolled_elsewhere(data, self.tree), ("bot-supervised", "a"))
        self.assertEqual(supervisor_cli.enrolled_elsewhere(data, self.other_tree, "wt-1"), ("bot-supervised", "a"))
        self.assertIsNone(supervisor_cli.enrolled_elsewhere(data, self.other_tree, "wt-2"))
        # A task its ledger recorded as completed no longer blocks a new enrollment.
        journal = Journal(bucket / "ledger")
        journal.save("task", "a", {"status": "completed"})
        journal.close()
        self.assertIsNone(supervisor_cli.enrolled_elsewhere(data, self.tree))


if __name__ == "__main__":
    unittest.main()
