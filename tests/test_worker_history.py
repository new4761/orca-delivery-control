"""Issue #5: follow Orca's normal worker-list pagination during custody checks."""

import unittest
from unittest.mock import patch

from delivery_control import orca_source, supervised
from delivery_control.store import Hold


def warning(shown, total):
    return (f"Showing {shown} of {total} Dispatches, newest first; more are on later pages. "
            "Follow page.nextCursor with --cursor.")


def row(dispatch, status="failed", terminal="released", task="task"):
    return dict(dispatchId=dispatch, runId="run", taskId=task, dispatchStatus=status, terminalState=terminal)


class PagedReader:
    """Serve pages keyed by cursor and record every worker-list read."""

    def __init__(self, pages, runtimes=None):
        self.pages, self.runtimes, self.calls = pages, runtimes or {}, []

    def __call__(self, command, *args):
        assert command == "worker-list", command
        cursor = args[args.index("--cursor") + 1] if "--cursor" in args else None
        self.calls.append(cursor)
        return self.pages[cursor], self.runtimes.get(cursor, "runtime")


def page(workers, *, more, cursor=None, warnings=None, run="run"):
    listing = {"scope": {"run": run}, "workers": workers, "page": {"hasMore": more}}
    if cursor is not None:
        listing["page"]["nextCursor"] = cursor
    if warnings is not None:
        listing["warnings"] = warnings
    return listing


class WorkerHistoryTests(unittest.TestCase):
    def test_two_and_three_page_histories_read_each_page_once(self):
        two = PagedReader({
            None: page([row("retry", "dispatched", "active")], more=True, cursor="c1", warnings=[warning(1, 2)]),
            "c1": page([row("source")], more=False, warnings=[]),
        })
        self.assertEqual(supervised.task_attempts("run", "task", "runtime", reader=two), ["retry", "source"])
        self.assertEqual(two.calls, [None, "c1"])

        three = PagedReader({
            None: page([row("third", "dispatched", "active")], more=True, cursor="c1", warnings=[warning(1, 3)]),
            "c1": page([row("second")], more=True, cursor="c2", warnings=[warning(1, 3)]),
            "c2": page([row("first")], more=False),
        })
        self.assertEqual(supervised.task_attempts("run", "task", "runtime", reader=three, verify_older=True),
                         ["third", "second", "first"])
        self.assertEqual(three.calls, [None, "c1", "c2"])

    def test_unrecognized_or_misplaced_warnings_hold(self):
        cases = {
            "unrelated warning": page([row("a")], more=True, cursor="c1", warnings=["Results may be stale."]),
            "paging warning on final page": page([row("a")], more=False, warnings=[warning(1, 1)]),
            "paging warning plus unrelated": page([row("a")], more=True, cursor="c1",
                                                  warnings=[warning(1, 2), "Remote host unreachable."]),
            "non-text warning": page([row("a")], more=True, cursor="c1", warnings=[{"code": "paging"}]),
            "warnings not a list": page([row("a")], more=True, cursor="c1", warnings=warning(1, 2)),
        }
        for name, first in cases.items():
            reader = PagedReader({None: first, "c1": page([row("b")], more=False)})
            with self.subTest(name), self.assertRaisesRegex(Hold, "complete worker history"):
                supervised.task_attempts("run", "task", "runtime", reader=reader)
            self.assertEqual(reader.calls, [None])

    def test_cyclic_missing_or_malformed_cursors_hold(self):
        cases = {
            "cycle": {None: page([row("a")], more=True, cursor="c1", warnings=[warning(1, 3)]),
                      "c1": page([row("b")], more=True, cursor="c1", warnings=[warning(1, 3)])},
            "missing": {None: page([row("a")], more=True, warnings=[warning(1, 2)])},
            "empty": {None: page([row("a")], more=True, cursor="", warnings=[warning(1, 2)])},
            "not text": {None: page([row("a")], more=True, cursor=7, warnings=[warning(1, 2)])},
            "hasMore not boolean": {None: {"scope": {"run": "run"}, "workers": [], "page": {"hasMore": "yes"}}},
            "workers missing": {None: {"scope": {"run": "run"}, "page": {"hasMore": False}}},
            "other run": {None: page([row("a")], more=False, run="elsewhere")},
        }
        for name, pages in cases.items():
            with self.subTest(name), self.assertRaisesRegex(Hold, "worker history"):
                supervised.task_attempts("run", "task", "runtime", reader=PagedReader(pages))

    def test_runtime_change_between_pages_holds(self):
        reader = PagedReader({
            None: page([row("a")], more=True, cursor="c1", warnings=[warning(1, 2)]),
            "c1": page([row("b")], more=False),
        }, runtimes={"c1": "restarted"})
        with self.assertRaisesRegex(Hold, "complete worker history"):
            supervised.task_attempts("run", "task", "runtime", reader=reader)

    def test_live_older_attempt_still_holds_across_pages(self):
        reader = PagedReader({
            None: page([row("retry", "dispatched", "active")], more=True, cursor="c1", warnings=[warning(1, 2)]),
            "c1": page([row("source", "dispatched", "active")], more=False),
        })
        with self.assertRaisesRegex(Hold, "still live or retained"):
            supervised.task_attempts("run", "task", "runtime", reader=reader, verify_older=True)


class ExitVerifierPaginationTests(unittest.TestCase):
    """The exit verifier shares the same reader and still requires exact exit proof."""

    source = {
        "dispatch": dict(id="source", runId="run", taskId="task", status="failed", capabilityRevokedAt="t",
                         hostScope={"kind": "local", "hostId": "local"}),
        "worker": dict(dispatchId="source", state="failed", residualResources=[],
                       startOptions={"launch": {"effective": {"agent": "muse"}}}),
        "observation": dict(status="exited", exactWorker=True, addressable=False),
        "terminalResource": dict(ownerDispatchId="source", ownershipState="released", releaseState="released"),
    }
    tasks = {"tasks": [dict(id="task", run_id="run", status="failed")]}

    def reader(self, pages):
        history = PagedReader(pages)

        def read(command, *args):
            if command == "worker-show":
                return self.source, "runtime"
            if command == "task-list":
                return self.tasks, "runtime"
            return history(command, *args)
        return read, history

    def test_paginated_exact_exit_is_verified(self):
        read, history = self.reader({
            None: page([row("source")], more=True, cursor="c1", warnings=[warning(1, 2)]),
            "c1": page([row("older", "completed")], more=False),
        })
        with patch.object(orca_source, "read", side_effect=read):
            self.assertEqual(orca_source.verify("source", "muse"), {"status": "source_exited", "provider": "muse"})
        self.assertEqual(history.calls, [None, "c1"])

    def test_dispatch_absent_from_complete_history_holds(self):
        read, _ = self.reader({
            None: page([row("other", "completed")], more=True, cursor="c1", warnings=[warning(1, 2)]),
            "c1": page([], more=False),
        })
        with patch.object(orca_source, "read", side_effect=read), \
                self.assertRaisesRegex(Hold, "Orca has not proved|could not locate|another dispatch"):
            orca_source.verify("source", "muse")

    def test_unrecognized_warning_keeps_zero_effects(self):
        read, history = self.reader({
            None: page([row("source")], more=True, cursor="c1", warnings=["Partial host results."]),
            "c1": page([], more=False),
        })
        with patch.object(orca_source, "read", side_effect=read), \
                self.assertRaisesRegex(Hold, "complete worker history"):
            orca_source.verify("source", "muse")
        self.assertEqual(history.calls, [None])


if __name__ == "__main__":
    unittest.main()
