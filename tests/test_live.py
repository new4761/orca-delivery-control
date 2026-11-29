import tempfile
import unittest
from contextlib import contextmanager
from unittest.mock import Mock, patch

from delivery_control import live, muse, orca_source
from delivery_control.store import Hold


POLICY = {"five_hour": "wait", "weekly": "failover"}
NOW = 1_800_000_000


def window(minutes, used):
    return {"minutes": minutes, "used": used, "reset": NOW + minutes * 60}


class LiveRoutingTests(unittest.TestCase):
    def test_duration_distinguishes_five_hour_from_weekly(self):
        five_hour = window(300, 100)
        weekly = window(10080, 100)
        for windows, action, reason in (
            ([five_hour], "wait", "five_hour"),
            ([weekly], "failover", "weekly"),
            ([five_hour, weekly], "failover", "weekly"),
        ):
            with self.subTest(reason=reason, count=len(windows)):
                decision = live.quota_decision(windows, False, POLICY, NOW)
                self.assertEqual((decision["status"], decision["reason"]), (action, reason))
        self.assertEqual(live.quota_decision([five_hour], False, dict(POLICY, five_hour="failover"), NOW)
                         ["status"], "failover")
        self.assertEqual(live.quota_decision([weekly], False, dict(POLICY, weekly="wait"), NOW)
                         ["status"], "wait")

    def test_quota_with_unknown_window_cannot_select_provider(self):
        self.assertEqual(live.quota_decision([window(60, 100)], False, POLICY, NOW)["status"], "hold")
        self.assertEqual(live.quota_decision([window(10080, 20)], None, POLICY, NOW)["status"], "hold")

    def test_stale_or_partial_muse_status_cannot_establish_capacity(self):
        pool = {"status": "ok", "updatedAt": (NOW - 301) * 1000, "usageMetadata": {"source": "cli"},
                "session": {"windowMinutes": 300, "usedPercent": 10, "resetsAt": (NOW + 3600) * 1000},
                "weekly": {"windowMinutes": 10080, "usedPercent": 60, "resetsAt": (NOW + 86400) * 1000}}
        self.assertEqual(live.tracked_muse_quota(pool, POLICY, NOW)["status"], "hold")
        pool["updatedAt"] = (NOW - 20) * 1000
        self.assertEqual(live.tracked_muse_quota(pool, POLICY, NOW)["status"], "ready")
        pool["weekly"] = None
        self.assertEqual(live.tracked_muse_quota(pool, POLICY, NOW)["status"], "hold")

    def test_five_hour_wait_never_checks_or_starts_fallback(self):
        quota = Mock(return_value={"status": "wait", "reason": "five_hour"})
        self.assertIsNone(live.decide_route("codex", "quota_denied", quota))
        quota.assert_called_once_with("codex")

    def test_muse_context_exhaustion_rechecks_higher_rank(self):
        quota = Mock(return_value={"status": "ready"})
        self.assertEqual(live.decide_route("muse", "context_exhausted", quota), "codex")
        quota.assert_called_once_with("codex")

    def test_unknown_muse_limit_holds_even_when_codex_ready(self):
        quota = Mock(side_effect=lambda p: {"status": "ready" if p == "codex" else "hold"})
        self.assertIsNone(live.decide_route("muse", "quota_denied", quota))
        quota.assert_called_once_with("muse")

    def test_weekly_failover_requires_alternate_capacity(self):
        quota = Mock(side_effect=lambda p: {"status": "ready" if p == "muse" else "failover"})
        self.assertEqual(live.decide_route("codex", "quota_denied", quota), "muse")

    def test_muse_protocol_context_failure_resumes_only_after_source_exit(self):
        rpc = Mock()
        rpc.call.side_effect = lambda method, params: {
            "initialize": {},
            "session/start": {"session": {"sessionId": "source", "path": "", "activeTurnId": None}},
            "turn/start": {"commandId": params.get("commandId"), "disposition": "started", "turnId": "turn"},
        }[method]
        rpc.next_notification.side_effect = [
            {"method": "turn/completed", "params": {"sessionId": "source", "turnId": "unrelated",
                                                   "terminal": "failed", "error": {"kind": "contextOverflow"}}},
            {"method": "turn/completed", "params": {"sessionId": "source", "turnId": "turn",
                                                   "terminal": "failed", "error": {"kind": "contextOverflow"}}},
        ]
        exited = False

        @contextmanager
        def connection(*args, **kwargs):
            nonlocal exited
            yield rpc
            exited = True

        def codex(command, *, input, **kwargs):
            self.assertTrue(exited)
            self.assertEqual(rpc.next_notification.call_count, 2)
            self.assertIn("last safe checkpoint", input)
            return Mock(returncode=0, stdout=(
                '{"type":"item.completed","item":{"type":"agent_message","text":"resumed"}}\n'
                '{"type":"turn.completed"}\n'))

        with tempfile.TemporaryDirectory() as state, patch.object(muse, "connect", connection), \
                patch.object(live, "observe", return_value={"status": "ready"}), \
                patch.object(live.subprocess, "run", side_effect=codex) as launch:
            args = state, "task", "last safe checkpoint", POLICY, "muse", "start"
            receipt = live.run(*args)
            self.assertEqual(receipt["attempts"], ["muse", "codex"])
            self.assertEqual(receipt["failures"], [{"provider": "muse", "reason": "context_exhausted"}])
            self.assertEqual((receipt["provider"], receipt["text"]), ("codex", "resumed"))
            self.assertEqual(live.run(*args), receipt)
            launch.assert_called_once()

    def test_muse_live_five_hour_limit_waits_and_resumes_on_same_provider(self):
        reset = NOW + 3600
        usage = {"observedAtMs": NOW * 1000,
                 "window": {"windowDurationMins": 300, "usedPercent": 103, "resetsAtMs": reset * 1000},
                 "weekly": {"usedPercent": 30, "resetsAtMs": (NOW + 86400) * 1000}}
        with tempfile.TemporaryDirectory() as state, patch.object(live.time, "time", return_value=NOW) as now, \
                patch.object(live, "observe", return_value={"status": "ready"}) as observe, \
                patch.object(live, "turn", side_effect=[{"status": "quota_denied", "usage": usage},
                                                       {"status": "completed", "text": "done"}]) as turn:
            args = state, "task", "checkpoint", POLICY, "muse", "start"
            result = live.run(*args)
            self.assertEqual((result["status"], result["retry_at"]), ("waiting", reset))
            self.assertEqual(result["quota"]["muse"]["reason"], "five_hour")
            observe.assert_called_once()
            turn.assert_called_once()
            observe.return_value = {"status": "hold"}
            now.return_value = NOW + 20
            self.assertEqual(live.run(*args)["quota"]["muse"]["reason"], "five_hour")
            turn.assert_called_once()
            now.return_value = reset + 1
            observe.return_value = {"status": "ready"}
            self.assertEqual(live.run(*args)["provider"], "muse")
            self.assertEqual([call.args[0] for call in turn.call_args_list], ["muse", "muse"])

    def test_resume_dispatches_only_once_and_uses_the_checkpoint(self):
        with tempfile.TemporaryDirectory() as state, patch.object(live, "observe") as observe, \
                patch.object(live, "turn", return_value={"status": "completed", "text": "done"}) as turn:
            observe.return_value = {"status": "ready"}
            args = state, "task", "checkpoint value", POLICY, "muse", "context_exhausted"
            result = live.run(*args)
            self.assertEqual(result["provider"], "codex")
            self.assertEqual(live.run(*args), result)
            turn.assert_called_once()
            self.assertIn("checkpoint value", turn.call_args.args[2])

    def test_unknown_launch_is_not_retried_after_reopen(self):
        with tempfile.TemporaryDirectory() as state, patch.object(live, "observe") as observe, \
                patch.object(live, "turn", return_value={"status": "unverified"}) as turn:
            observe.return_value = {"status": "ready"}
            args = state, "task", "checkpoint", POLICY, "muse", "context_exhausted"
            self.assertEqual(live.run(*args)["status"], "needs_reconciliation")
            self.assertEqual(live.run(*args)["status"], "needs_reconciliation")
            turn.assert_called_once()

    def test_confirmed_terminal_failure_survives_interrupted_reroute(self):
        def observe(provider, cwd, policy):
            if provider == "codex":
                raise KeyboardInterrupt
            return {"status": "ready"}

        with tempfile.TemporaryDirectory() as state, patch.object(live, "observe", side_effect=observe), \
                patch.object(live, "turn", side_effect=[{"status": "context_exhausted"},
                                                       {"status": "completed", "text": "done"}]) as turn:
            args = state, "task", "checkpoint", POLICY, "muse", "start"
            with self.assertRaises(KeyboardInterrupt):
                live.run(*args)
            with patch.object(live, "observe", return_value={"status": "ready"}):
                result = live.run(*args)
            self.assertEqual(result["provider"], "codex")
            self.assertEqual(result["attempts"], ["muse", "codex"])
            self.assertEqual(turn.call_count, 2)


class OrcaSourceTests(unittest.TestCase):
    def test_exact_exit_admits_recovery_and_newer_dispatch_holds(self):
        source = {
            "dispatch": {"id": "source", "taskId": "task", "runId": "run", "status": "failed",
                         "hostScope": {"kind": "local", "hostId": "local"}, "capabilityRevokedAt": "timestamp"},
            "worker": {"dispatchId": "source", "state": "failed", "residualResources": [],
                       "startOptions": {"launch": {"effective": {"agent": "muse"}}}},
            "observation": {"exactWorker": True, "status": "exited", "addressable": False},
            "terminalResource": {"ownerDispatchId": "source", "ownershipState": "released",
                                 "releaseState": "released"},
        }
        tasks = {"tasks": [{"id": "task", "run_id": "run", "status": "failed"}]}
        row = {"dispatchId": "source", "runId": "run", "taskId": "task", "terminalState": "released",
               "dispatchStatus": "failed"}
        listing = {"scope": {"run": "run"}, "workers": [row], "warnings": [], "page": {"hasMore": False}}
        with patch.object(orca_source, "read", side_effect=[(source, "mac"), (tasks, "mac"), (listing, "mac")]):
            self.assertEqual(orca_source.verify("source", "muse")["status"], "source_exited")
        listing["workers"].insert(0, dict(row, dispatchId="newer"))
        with patch.object(orca_source, "read", side_effect=[(source, "mac"), (tasks, "mac"), (listing, "mac")]):
            with self.assertRaisesRegex(Hold, "another dispatch"):
                orca_source.verify("source", "muse")
        source["observation"]["status"] = "live"
        with patch.object(orca_source, "read", return_value=(source, "mac")):
            with self.assertRaisesRegex(Hold, "worker exited"):
                orca_source.verify("source", "muse")

    def test_live_resume_does_not_launch_when_orca_exit_is_unverified(self):
        with tempfile.TemporaryDirectory() as state, patch.object(live, "observe", return_value={"status": "ready"}), \
                patch.object(orca_source, "verify", side_effect=Hold("unknown")) as verify, patch.object(live, "turn") as turn:
            with self.assertRaisesRegex(Hold, "unknown"):
                live.run(state, "task", "checkpoint", POLICY, "muse", "context_exhausted", source_dispatch="source")
            verify.assert_called_once_with("source", "muse")
            turn.assert_not_called()
