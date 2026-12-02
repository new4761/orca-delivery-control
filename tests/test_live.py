import json
import tempfile
import unittest
from contextlib import contextmanager
from unittest.mock import Mock, patch

from delivery_control import live, muse, orca_source
from delivery_control.store import Hold, Store


POLICY = {"five_hour": "wait", "weekly": "failover"}
NOW = 1_800_000_000


def window(minutes, used):
    return {"minutes": minutes, "used": used, "reset": NOW + minutes * 60}


class LiveRoutingTests(unittest.TestCase):
    def test_codex_overflow_waits_for_muse_then_resumes_the_same_checkpoint(self):
        def quota(provider, *_):
            if provider == "muse" and clock.return_value < NOW + 60:
                return {"status": "wait", "recheck_at": NOW + 60}
            return {"status": "ready"}

        with tempfile.TemporaryDirectory() as state, patch.object(live.time, "time", return_value=NOW) as clock, \
                patch.object(live, "observe", side_effect=quota), patch.object(live, "turn", side_effect=[
                    {"status": "context_exhausted"}, {"status": "completed", "text": "done"}]) as turn:
            pending = live.run(state, "task", "checkpoint", POLICY, "codex", "start")
            self.assertEqual((pending["status"], pending["retry_at"]), ("waiting", NOW + 60))
            clock.return_value += 60
            result = live.run(state)
            self.assertEqual((result["status"], result["attempts"]), ("completed", ["codex", "muse"]))
            self.assertEqual(turn.call_args_list[0].args[2], turn.call_args_list[1].args[2])

    def test_standalone_worker_stays_pinned_across_quota_wait_and_continue(self):
        with tempfile.TemporaryDirectory() as state, patch.object(live.time, "time", return_value=NOW) as clock, \
                patch.object(live, "observe", return_value={"status": "failover", "recheck_at": NOW + 120}) as quota, \
                patch.object(live, "turn", return_value={"status": "completed", "text": "result"}) as turn:
            result = live.run(state, "task", "checkpoint", dict(POLICY, single_worker=True), "muse", "start")
            self.assertEqual((result["status"], result["retry_at"]), ("waiting", NOW + 120))
            self.assertTrue(result["single_worker"])
            turn.assert_not_called()
            clock.return_value = NOW + 120
            quota.return_value = {"status": "ready"}
            result = live.run(state)
            self.assertEqual((result["status"], result["attempts"]), ("completed", ["muse"]))
            self.assertEqual([call.args[0] for call in quota.call_args_list], ["muse", "muse"])
            self.assertEqual(turn.call_args.args[0], "muse")

    def test_standalone_worker_overflow_keeps_checkpoint_without_another_provider(self):
        with tempfile.TemporaryDirectory() as state, \
                patch.object(live, "observe", return_value={"status": "ready"}) as quota, \
                patch.object(live, "turn", return_value={"status": "context_exhausted"}) as turn:
            result = live.run(state, "task", "checkpoint", dict(POLICY, single_worker=True), "muse", "start")
            self.assertEqual((result["status"], result["reason"], result["attempts"]),
                             ("waiting", "context_exhausted", ["muse"]))
            self.assertEqual(live.run(state), result)
            quota.assert_called_once()
            turn.assert_called_once()

    def test_codex_readiness_requires_exact_model_and_effort(self):
        limits = {"ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "primary": {
            "windowDurationMins": 10080, "usedPercent": 10, "resetsAt": NOW + 3600,
        }}}
        target = {"model": live.MODELS["codex"], "hidden": False,
                  "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}
        responses = {"initialize": {}, "account/read": {"account": {"type": "chatgpt"}},
                     "account/rateLimits/read": limits, "model/list": {"data": [target]}}
        rpc = Mock()
        rpc.call.side_effect = lambda method, *params: responses[method]

        @contextmanager
        def connection(command, cwd, env, timeout):
            self.assertIn('model_provider="openai"', command)
            self.assertNotIn("OPENAI_API_KEY", env)
            self.assertNotIn("OPENAI_BASE_URL", env)
            yield rpc

        with patch.object(live, "connect", connection), patch.object(live.time, "time", return_value=NOW), \
                patch.dict(live.os.environ, {"OPENAI_API_KEY": "fixture", "OPENAI_BASE_URL": "fixture"}):
            self.assertEqual(live.observe("codex", ".", POLICY)["status"], "ready")
            for row in (dict(target, hidden=True), dict(target, supportedReasoningEfforts=[]),
                        dict(target, model="another-model")):
                with self.subTest(row=row):
                    responses["model/list"]["data"] = [row]
                    decision = live.observe("codex", ".", POLICY)
                    self.assertEqual((decision["status"], decision["reason"]),
                                     ("hold", "model_or_effort_unverified"))
            rpc.call.reset_mock()
            limits["rateLimits"]["primary"]["usedPercent"] = 100
            self.assertEqual(live.observe("codex", ".", POLICY)["reason"], "weekly")
            self.assertEqual(rpc.call.call_args.args[0], "account/rateLimits/read")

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

    def test_native_muse_usage_without_orca_distinguishes_the_two_windows(self):
        current = {"usedPercent": 10.5, "resetsAtMs": (NOW + 3600) * 1000 + 1}
        weekly = {"usedPercent": 60, "resetsAtMs": (NOW + 86400) * 1000}
        allowance = {"asOfMs": (NOW - 20) * 1000, "window": current, "weekly": weekly}
        payload = {"schemaVersion": 1, "allowance": allowance}
        with patch.object(muse.subprocess, "run") as run, patch.object(live.time, "time", return_value=NOW), \
                patch.dict(live.os.environ, {"MODEL_API_KEY": "fixture", "MUSE_LAUNCHER_INSTALL": "fixture"}):
            def response(*args, **kwargs):
                return Mock(stdout=json.dumps(payload))

            run.side_effect = response
            decision = live.observe("muse", "/fixture", POLICY)
            self.assertEqual((decision["status"], decision["source"]), ("ready", "muse_cli"))
            self.assertEqual(decision["windows"]["five_hour"],
                             {"used_percent": 10.5, "reset_at": NOW + 3601})
            self.assertEqual(run.call_args.args[0], ["muse", "usage", "--json"])
            self.assertEqual(run.call_args.kwargs["cwd"], "/fixture")
            self.assertEqual(run.call_args.kwargs["env"]["MUSE_NO_AUTO_UPDATE"], "1")
            self.assertNotIn("MODEL_API_KEY", run.call_args.kwargs["env"])
            self.assertNotIn("MUSE_LAUNCHER_INSTALL", run.call_args.kwargs["env"])

            current["usedPercent"] = 100
            decision = live.observe("muse", "/fixture", POLICY)
            self.assertEqual((decision["status"], decision["reason"]), ("wait", "five_hour"))
            current["usedPercent"] = 102
            decision = live.observe("muse", "/fixture", {"five_hour": "failover", "weekly": "failover"})
            self.assertEqual((decision["status"], decision["exhausted"]), ("failover", ["five_hour"]))
            self.assertEqual(decision["windows"]["five_hour"]["used_percent"], 102)
            weekly["usedPercent"] = 100
            decision = live.observe("muse", "/fixture", POLICY)
            self.assertEqual((decision["status"], decision["reason"]), ("failover", "weekly"))

    def test_stale_partial_or_ambiguous_native_muse_usage_cannot_confirm_readiness(self):
        weekly = {"usedPercent": 40, "resetsAtMs": (NOW + 86400) * 1000}
        window = {"usedPercent": 20, "resetsAtMs": (NOW + 3600) * 1000}
        complete = dict(asOfMs=NOW * 1000, window=window, weekly=weekly)
        for allowance in (None, dict(complete, asOfMs=(NOW - 301) * 1000), dict(complete, weekly=None),
                          dict(complete, window=dict(window, windowDurationMins=60)),
                          dict(complete, weekly=dict(weekly, resetsAtMs=NOW + 86400))):
            with self.subTest(allowance=allowance):
                decision = live.muse_cli_quota({"schemaVersion": 1, "allowance": allowance}, POLICY, NOW)
                self.assertEqual(decision["status"], "hold")
        self.assertEqual(live.muse_cli_quota({"schemaVersion": 2, "allowance": complete}, POLICY, NOW),
                         {"status": "hold", "reason": "quota_read_unavailable"})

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

    def test_explicit_muse_probe_is_consumed_on_unknown_quota_denial(self):
        unknown = {"status": "hold", "reason": "server_sent_no_usage", "source": "muse_cli"}
        with tempfile.TemporaryDirectory() as state, \
                patch.object(live.time, "time", return_value=NOW) as clock, \
                patch.object(live, "observe", return_value=unknown) as observe, \
                patch.object(live, "turn", side_effect=[
                    {"status": "quota_denied", "retry_at": NOW + 60},
                    {"status": "quota_denied", "retry_at": NOW + 120},
                ]) as turn:
            result = live.run(state, "task", "checkpoint", dict(POLICY, probe_muse=True), "muse", "start")
            self.assertEqual((result["status"], result["reason"], result["attempts"], result["retry_at"]),
                             ("waiting", "quota_denied", ["muse"], NOW + 60))
            clock.return_value = NOW + 59
            self.assertEqual(live.run(state), result)
            turn.assert_called_once()
            clock.return_value = NOW + 60
            observe.return_value = {"status": "hold", "reason": "quota_read_unavailable"}
            self.assertEqual(live.run(state)["attempts"], ["muse"])
            turn.assert_called_once()
            observe.return_value = unknown
            result = live.run(state)
            self.assertEqual((result["status"], result["reason"], result["attempts"], result["retry_at"]),
                             ("waiting", "quota_denied", ["muse", "muse"], NOW + 120))
            clock.return_value = NOW + 120
            self.assertEqual(live.run(state), result)
            self.assertEqual([call.args[0] for call in turn.call_args_list], ["muse", "muse"])
            self.assertTrue(all(call.args[0] == "muse" for call in observe.call_args_list))

    def test_muse_probe_respects_known_wait_and_unverified_allowance(self):
        policy = dict(POLICY, probe_muse=True)
        for observation in ({"status": "wait", "reason": "five_hour", "recheck_at": NOW + 60},
                            {"status": "hold", "reason": "quota_read_unavailable"},
                            {"status": "hold", "reason": "unknown_quota", "source": "muse_cli"}):
            with self.subTest(observation=observation), tempfile.TemporaryDirectory() as state, \
                    patch.object(live, "observe", return_value=observation), patch.object(live, "turn") as turn:
                result = live.run(state, "task", "checkpoint", policy, "muse", "start")
                self.assertEqual(result["attempts"], [])
                turn.assert_not_called()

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
        def connection(command, cwd, env, timeout, *, jsonrpc):
            nonlocal exited
            self.assertEqual(env["MUSE_NO_AUTO_UPDATE"], "1")
            self.assertNotIn("MUSE_LAUNCHER_INSTALL", env)
            yield rpc
            exited = True

        def codex(command, *, input, **kwargs):
            self.assertTrue(exited)
            self.assertEqual(rpc.next_notification.call_count, 2)
            self.assertIn("last safe checkpoint", input)
            self.assertIn('model_provider="openai"', command)
            return Mock(returncode=0, stdout=(
                '{"type":"item.completed","item":{"type":"agent_message","text":"resumed"}}\n'
                '{"type":"turn.completed"}\n'))

        with tempfile.TemporaryDirectory() as state, patch.object(muse, "connect", connection), \
                patch.dict(live.os.environ, {"MUSE_LAUNCHER_INSTALL": "1", "MUSE_NO_AUTO_UPDATE": "0"}), \
                patch.object(live, "observe", return_value={"status": "ready"}), \
                patch.object(live.subprocess, "run", side_effect=codex) as launch:
            args = state, "task", "last safe checkpoint", POLICY, "muse", "start"
            receipt = live.run(*args)
            self.assertEqual(receipt["attempts"], ["muse", "codex"])
            self.assertEqual(receipt["failures"], [{"provider": "muse", "reason": "context_exhausted"}])
            self.assertEqual((receipt["provider"], receipt["text"]), ("codex", "resumed"))
            self.assertEqual(live.run(*args), receipt)
            launch.assert_called_once()
            self.assertEqual(rpc.call.call_args_list[1].args[1]["config"],
                             {"developerPrompt": "", "mcpServers": {}})

    def test_muse_live_five_hour_limit_waits_and_resumes_on_same_provider(self):
        reset = NOW + 3600
        usage = {"observedAtMs": NOW * 1000,
                 "window": {"windowDurationMins": 300, "usedPercent": 103, "resetsAtMs": reset * 1000},
                 "weekly": {"usedPercent": 30, "resetsAtMs": (NOW + 86400) * 1000}}
        with tempfile.TemporaryDirectory() as state, patch.object(live.time, "time", return_value=NOW) as now, \
                patch.object(live, "observe", return_value={"status": "ready"}) as observe, \
                patch.object(live, "turn", side_effect=[{"status": "quota_denied", "usage": usage, "retry_at": reset},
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

    def test_muse_usage_must_match_terminal_reset_to_trigger_weekly_failover(self):
        window_reset = NOW + 3600
        weekly_reset = NOW + 86400
        usage = {"observedAtMs": NOW * 1000,
                 "window": {"windowDurationMins": 300, "usedPercent": 30, "resetsAtMs": window_reset * 1000},
                 "weekly": {"usedPercent": 100, "resetsAtMs": weekly_reset * 1000}}
        for denied_reset, attempts in ((weekly_reset, ["muse", "codex"]), (window_reset, ["muse"])):
            with self.subTest(denied_reset=denied_reset), tempfile.TemporaryDirectory() as state, \
                    patch.object(live.time, "time", return_value=NOW), \
                    patch.object(live, "observe", side_effect=[{"status": "ready"}, {"status": "ready"}]) as observe, \
                    patch.object(live, "turn", side_effect=[
                        {"status": "quota_denied", "usage": usage, "retry_at": denied_reset},
                        {"status": "completed", "text": "done"},
                    ]) as turn:
                result = live.run(state, "task", "checkpoint", POLICY, "muse", "start")
                self.assertEqual(result["attempts"], attempts)
                self.assertEqual([call.args[0] for call in turn.call_args_list], attempts)
                if denied_reset == window_reset:
                    self.assertEqual((result["status"], result["retry_at"]), ("waiting", window_reset))
                    self.assertEqual([call.args[0] for call in observe.call_args_list], ["muse", "muse"])
                else:
                    self.assertEqual(result["provider"], "codex")
                    self.assertEqual([call.args[0] for call in observe.call_args_list], ["muse", "codex"])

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

    def test_saved_continuation_keeps_original_policy_and_orca_fence(self):
        with tempfile.TemporaryDirectory() as state, patch.object(live, "observe") as observe, \
                patch.object(live, "turn", return_value={"status": "completed", "text": "done"}) as turn, \
                patch.object(orca_source, "verify") as verify:
            observe.return_value = {"status": "hold"}
            policy = dict(POLICY, weekly="wait")
            args = state, "task", "original checkpoint", policy, "muse", "context_exhausted"
            self.assertEqual(live.run(*args, source_dispatch="source")["status"], "waiting")
            turn.assert_not_called()
            verify.assert_not_called()
            with self.assertRaisesRegex(Hold, "different checkpoint"):
                live.run(state, "task", "replacement checkpoint", policy, "muse", "context_exhausted",
                         source_dispatch="source")
            observe.return_value = {"status": "ready"}
            result = live.run(state)
            self.assertEqual(result["provider"], "codex")
            self.assertEqual(observe.call_args.args[2], policy)
            verify.assert_called_once_with("source", "muse")
            self.assertIn("original checkpoint", turn.call_args.args[2])
            self.assertEqual(live.run(state), result)
            turn.assert_called_once()

    def test_older_ledger_requires_original_input_before_continuing(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(live, "observe", return_value={"status": "hold"}) as observe, \
                patch.object(live, "turn") as turn:
            args = directory, "task", "original checkpoint", POLICY, "muse", "start"
            waiting = live.run(*args)
            state = Store(directory)
            try:
                state.db.execute("DROP TABLE live_input")
            finally:
                state.close()
            with self.assertRaisesRegex(Hold, "No saved checkpoint"):
                live.run(directory)
            self.assertEqual(live.run(*args), waiting)
            self.assertEqual(live.run(directory), waiting)
            self.assertEqual(observe.call_count, 3)
            turn.assert_not_called()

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

    def test_watch_waits_for_five_hour_reset_then_starts_only_muse(self):
        elapsed = 0
        reset = NOW + 121

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        def observe(provider, cwd, policy):
            self.assertEqual(provider, "muse")
            if elapsed < 121:
                return {"status": "wait", "reason": "five_hour", "recheck_at": reset}
            return {"status": "ready"}

        with tempfile.TemporaryDirectory() as state, \
                patch.object(live.time, "time", side_effect=lambda: NOW + elapsed), \
                patch.object(live.time, "monotonic", side_effect=lambda: elapsed), \
                patch.object(live.time, "sleep", side_effect=sleep) as resting, \
                patch.object(live, "observe", side_effect=observe) as check, \
                patch.object(live, "turn", return_value={"status": "completed", "text": "done"}) as turn:
            result = live.watch(lambda: live.run(state, "task", "checkpoint", POLICY, "muse", "start"), 180)
            self.assertEqual(result["attempts"], ["muse"])
            self.assertEqual([call.args[0] for call in resting.call_args_list], [60, 60, 1])
            self.assertEqual(check.call_count, 2)
            turn.assert_called_once()

    def test_watch_waits_for_codex_after_muse_context_exhaustion(self):
        elapsed = 0
        reset = NOW + 10

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        def observe(provider, cwd, policy):
            if provider == "codex" and elapsed < 10:
                return {"status": "wait", "reason": "five_hour", "recheck_at": reset}
            return {"status": "ready"}

        with tempfile.TemporaryDirectory() as state, \
                patch.object(live.time, "time", side_effect=lambda: NOW + elapsed), \
                patch.object(live.time, "monotonic", side_effect=lambda: elapsed), \
                patch.object(live.time, "sleep", side_effect=sleep) as resting, \
                patch.object(live, "observe", side_effect=observe) as check, \
                patch.object(live, "turn", return_value={"status": "completed", "text": "done"}) as turn:
            args = state, "task", "checkpoint", POLICY, "muse", "context_exhausted"
            result = live.watch(lambda: live.run(*args), 60)
            self.assertEqual(result["attempts"], ["codex"])
            self.assertEqual([call.args[0] for call in check.call_args_list], ["codex", "codex"])
            self.assertEqual(turn.call_args.args[0], "codex")
            turn.assert_called_once()
            resting.assert_called_once_with(10)

    def test_watch_can_recheck_weekly_fallback_before_source_reset(self):
        elapsed = 0

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        def observe(provider, cwd, policy):
            if provider == "muse":
                return {"status": "failover", "reason": "weekly", "recheck_at": NOW + 604800}
            return {"status": "ready" if elapsed >= 60 else "hold"}

        with tempfile.TemporaryDirectory() as state, \
                patch.object(live.time, "time", side_effect=lambda: NOW + elapsed), \
                patch.object(live.time, "monotonic", side_effect=lambda: elapsed), \
                patch.object(live.time, "sleep", side_effect=sleep) as resting, \
                patch.object(live, "observe", side_effect=observe), \
                patch.object(live, "turn", return_value={"status": "completed", "text": "done"}):
            result = live.watch(lambda: live.run(state, "task", "checkpoint", POLICY, "muse", "start"), 180)
            self.assertEqual(result["attempts"], ["codex"])
            resting.assert_called_once_with(60)

    def test_watch_with_unknown_reset_returns_without_polling(self):
        current = Mock(return_value={"status": "waiting", "retry_at": None})
        with patch.object(live.time, "sleep") as resting:
            self.assertEqual(live.watch(current, 180)["status"], "waiting")
            resting.assert_not_called()
        current.assert_called_once()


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
