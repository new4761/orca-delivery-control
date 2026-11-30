import json
import subprocess
import unittest
from unittest.mock import Mock, patch

from delivery_control import __main__, claude


def native_result(output, **changes):
    result = {"type": "result", "subtype": "success", "is_error": False, "num_turns": 0,
              "total_cost_usd": 0, "result": output}
    return dict(result, **changes)


class ClaudeQuotaTests(unittest.TestCase):
    def test_session_and_all_models_week_ignore_other_buckets(self):
        payload = native_result("Claude Code usage\n\n"
                                "Current session: 0% used\n"
                                "Current week (all models): 21.5% used · resets Dec 2 at 10:59am (Asia/Bangkok)\n"
                                "Current week (Sonnet only): 100% used\nExtra usage: 90% used")
        self.assertEqual(claude.usage_windows(payload), {
            "five_hour": {"used_percent": 0},
            "weekly": {"used_percent": 21.5, "reset_label": "Dec 2 at 10:59am (Asia/Bangkok)"},
        })

    def test_partial_data_remains_partial_and_ambiguous_observations_are_discarded(self):
        session = "Current session: 100% used"
        self.assertEqual(claude.usage_windows(native_result(f"{session}\nCurrent week (all models): 101% used")),
                         {"five_hour": {"used_percent": 100}})
        for payload in (native_result(f"{session}\n{session}"), native_result(session, num_turns=1),
                        native_result(session, total_cost_usd=0.01), native_result(session, is_error=True)):
            with self.subTest(payload=payload):
                self.assertEqual(claude.usage_windows(payload), {})

    def test_native_command_uses_the_saved_subscription_and_never_publishes_raw_output(self):
        response = Mock(stdout=json.dumps(native_result("Current session: unavailable\n")))
        with patch.object(claude.subprocess, "run", return_value=response) as run, \
                patch.dict(claude.os.environ, {"ANTHROPIC_API_KEY": "fixture", "CLAUDE_CODE_USE_VERTEX": "1"}):
            decision = claude.observe("/fixture")
            self.assertEqual(decision, {"status": "hold", "source": "claude_cli", "reason": "unknown_quota"})
            command = run.call_args.args[0]
            self.assertEqual(command[0], "claude")
            self.assertEqual(command[-1], "/usage")
            self.assertIn("--no-session-persistence", command)
            self.assertIn("--strict-mcp-config", command)
            self.assertEqual(run.call_args.kwargs["cwd"], "/fixture")
            self.assertIs(run.call_args.kwargs["stdin"], subprocess.DEVNULL)
            self.assertNotIn("ANTHROPIC_API_KEY", run.call_args.kwargs["env"])
            self.assertNotIn("CLAUDE_CODE_USE_VERTEX", run.call_args.kwargs["env"])
            run.side_effect = FileNotFoundError()
            self.assertEqual(claude.observe("/fixture"), {
                "status": "hold", "source": "claude_cli", "reason": "quota_read_unavailable",
            })

    def test_live_quota_reports_claude_without_registering_a_worker_route(self):
        observed = {"status": "observed", "source": "claude_cli", "windows": {"five_hour": {"used_percent": 9}}}
        with patch.object(__main__.sys, "argv", ["delivery-control", "live-quota"]), \
                patch.object(__main__.live, "observe", return_value={"status": "hold"}) as worker_usage, \
                patch.object(__main__.claude, "observe", return_value=observed) as claude_usage, \
                patch.object(__main__, "emit") as emit:
            __main__.main()
            self.assertEqual([call.args[0] for call in worker_usage.call_args_list], ["codex", "muse"])
            claude_usage.assert_called_once_with(worker_usage.call_args.args[1])
            self.assertEqual(emit.call_args.args[0]["claude"], observed)
