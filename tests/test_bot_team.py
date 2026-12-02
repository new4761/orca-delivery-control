import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from delivery_control import bot_team, live, native_reconciler as native, supervisor_cli
from delivery_control.native_reconciler import task_spec
from delivery_control.reconciler import Profile, Task
from delivery_control.supervised import write_new


def config():
    return {
        "providers": [], "accounts": [],
        "deployments": [
            {"id": "n-spark", "revision": 1, "account": "muse.system",
             "native": {"agent": "muse", "account": "system", "model": "muse-spark-1.3",
                        "effort": "max", "surface": None}},
            {"id": "n-sol", "revision": 1, "account": "codex.system",
             "native": {"agent": "codex", "account": "system", "model": "gpt-6.2-sol",
                        "effort": "medium", "surface": None}},
            {"id": "n-astra", "revision": 1, "account": "codex.system",
             "native": {"agent": "codex", "account": "system", "model": "gpt-6.2-astra",
                        "effort": "xhigh", "surface": None}},
        ],
        "routes": [
            {"id": "bot-leader", "revision": 2, "label": "Bot leader",
             "candidates": [{"deployment": "n-astra", "revision": 1, "effort": "xhigh", "enabled": True}]},
            {"id": "bot-worker", "revision": 2, "label": "Bot worker",
             "candidates": [{"deployment": "n-spark", "revision": 1, "effort": "max", "enabled": True},
                            {"deployment": "n-sol", "revision": 1, "effort": "medium", "enabled": True}]},
        ],
        "workflows": [
            {"id": "bot-team", "revision": 4, "label": "Bot team", "mode": "leader_worker",
             "leader": {"route": "bot-leader", "revision": 1}, "worker": {"route": "bot-worker", "revision": 1}},
            {"id": "bot-team", "revision": 5, "label": "Bot team", "mode": "leader_worker",
             "leader": {"route": "bot-leader", "revision": 2}, "worker": {"route": "bot-worker", "revision": 2}},
        ],
    }


SPARK = ("muse", "muse-spark-1.3", "max")


class BotTeamTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.worktree = base / "tree"
        self.worktree.mkdir()
        self.checkpoints = base / "checkpoints"
        self.checkpoints.mkdir(mode=0o700)
        self.spec = task_spec("Ship the thing", self.checkpoints, "Read only")
        self.workflow, self.profiles, self.problems = bot_team.resolve_worker_profiles(config())

    def candidate(self, **changes):
        row = {"bot": "b1", "item": 7, "dispatch": "ctx_a1", "source_dispatch": "ctx_a1",
               "run": "run1", "task": "task1", "worktree_id": "tree1",
               "worktree": str(self.worktree), "spec": self.spec,
               "launch": {"requested": SPARK, "effective": SPARK},
               "source_launch": {"requested": SPARK, "effective": SPARK}}
        row.update(changes)
        return row

    def test_resolves_latest_bot_team_worker_chain(self):
        self.assertEqual((self.workflow["revision"], self.workflow["worker_route"]), (5, "bot-worker"))
        self.assertEqual(self.problems, [])
        self.assertEqual([(p["agent"], p["model"], p["effort"], p["group"]) for p in self.profiles], [
            ("muse", "muse-spark-1.3", "max", "local/muse/system/subscription"),
            ("codex", "gpt-6.2-sol", "medium", "local/codex/default/base"),
        ])

    def test_builds_a_supervisor_valid_enrollment(self):
        entry, reasons, warnings = bot_team.build_entry(self.candidate(), self.workflow, self.profiles)
        self.assertEqual(reasons, [])
        self.assertIn("source_group_assumed_system:muse:local/muse/system/subscription", warnings)
        self.assertEqual((entry["preset"], entry["preset_revision"]), ("Bot team", 5))
        self.assertEqual(entry["spec_sha256"], hashlib.sha256(self.spec.encode()).hexdigest())
        path = self.checkpoints.parent / "enrollment.json"
        write_new(path, json.dumps({"schema": 2, "tasks": [entry]}))
        bindings = supervisor_cli.read_enrollment(path)
        self.assertEqual([p.model for p in bindings[0].task.profiles],
                         ["muse-spark-1.3", "gpt-6.2-sol"])

    def test_actual_source_is_prepended_before_bot_team_fallbacks(self):
        terra = ("codex", "gpt-6.1-terra", "high")
        row = self.candidate(launch={"requested": terra, "effective": terra},
                             source_launch={"requested": terra, "effective": terra})
        entry, reasons, _ = bot_team.build_entry(row, self.workflow, self.profiles)
        self.assertEqual(reasons, [])
        self.assertEqual([(p["agent"], p["model"], p["group"]) for p in entry["profiles"]], [
            ("codex", "gpt-6.1-terra", "local/codex/default/base"),
            ("muse", "muse-spark-1.3", "local/muse/system/subscription"),
            ("codex", "gpt-6.2-sol", "local/codex/default/base"),
        ])
        entry, reasons, _ = bot_team.build_entry(self.candidate(spec="Do the thing"),
                                                 self.workflow, self.profiles)
        self.assertIsNone(entry)
        self.assertIn("task_spec_is_not_a_delivery_control_spec", reasons)

    def test_group_can_be_changed_by_account_or_override(self):
        changed = config()
        changed["deployments"][1]["native"]["account"] = "team-a"
        _, profiles, _ = bot_team.resolve_worker_profiles(changed)
        self.assertEqual(profiles[1]["group"], "local/codex/team-a/base")
        self.assertFalse(profiles[1]["probe_verified_group"])
        _, profiles, _ = bot_team.resolve_worker_profiles(
            config(), group_overrides=bot_team.parse_group_overrides(
                ["codex/system=local/codex/crew/base"]))
        self.assertEqual(profiles[1]["group"], "local/codex/crew/base")
        terra = ("codex", "gpt-6.1-terra", "high")
        row = self.candidate(launch={"requested": terra, "effective": terra},
                             source_launch={"requested": terra, "effective": terra})
        entry, _, warnings = bot_team.build_entry(
            row, self.workflow, self.profiles,
            bot_team.parse_group_overrides(["codex/source=local/codex/crew/base"]))
        self.assertEqual(entry["profiles"][0]["group"], "local/codex/crew/base")
        self.assertIn("source_group_from_override:codex:local/codex/crew/base", warnings)

    def test_scan_and_plan_cover_all_local_bots(self):
        record = {
            "dispatch": {"id": "ctx_a1", "runId": "run1", "taskId": "task1", "status": "dispatched",
                         "hostScope": {"kind": "local", "hostId": "local"}},
            "worker": {"dispatchId": "ctx_a1", "worktreeId": "tree1",
                       "startOptions": {"worktree": f"path:{self.worktree}", "resolvedWorktreeId": "tree1",
                                        "launch": {"requested": dict(zip(("agent", "model", "effort"), SPARK)),
                                                   "effective": dict(zip(("agent", "model", "effort"), SPARK))}}},
        }

        def reader(*args):
            if args[:2] == ("bot", "list"):
                return {"bots": [{"id": "b1", "name": "Bot One"},
                                 {"id": "r1", "name": "Remote", "server": {"name": "Other"}}]}, "runtime"
            if args[:3] == ("bot", "item", "list"):
                return {"botId": "b1", "items": [{"number": 7, "owner": {"botId": "b1"}}]}, "runtime"
            if args[:3] == ("bot", "item", "show"):
                return {"item": {"number": 7, "owner": {"botId": "b1"},
                                 "links": [{"kind": "dispatch", "ref": "ctx_a1"}]}}, "runtime"
            if args[1] == "worker-show":
                return record, "runtime"
            if args[1] == "task-list":
                return {"tasks": [{"id": "task1", "spec": self.spec}]}, "runtime"
            if args[1] == "worker-list":
                return {"warnings": [], "scope": {"run": "run1"}, "page": {"hasMore": False},
                        "workers": [{"runId": "run1", "taskId": "task1", "dispatchId": "ctx_a1"}]}, "runtime"
            raise AssertionError(args)

        plan = bot_team.make_plan(config(), reader)
        self.assertEqual(plan["scanned"], {"bots": 1, "items": 1, "dispatches": 1})
        self.assertEqual(len(plan["tasks"]), 1)
        self.assertEqual(plan["ineligible"], [])

    def test_unwrap_accepts_sessions_read_reply(self):
        wrapped = {"result": {"result": {"config": config()}}}
        self.assertEqual(bot_team.unwrap_config(wrapped)["workflows"][0]["id"], "bot-team")


class CodexProbeTests(unittest.TestCase):
    def adapter(self, model, effort):
        profile = Profile("worker-2", "codex", model, effort, "local/codex/default/base")
        task = Task("task1", "Bot team", (profile,))
        binding = native.Binding(task, "run1", "tree1", Path("/tmp"), Path("/tmp/checkpoints"), "Ship it")
        return native.NativeOrca((binding,)), profile

    def test_sol_medium_can_be_healthy_or_exhausted(self):
        adapter, profile = self.adapter("gpt-6.2-sol", "medium")
        account = ({"codex": {"activeAccountId": None, "activeAccountIdsByRuntime": {},
                              "systemDefault": {"hasAuth": True, "authKind": "oauth"}}}, "runtime")
        with patch.object(native, "orca_command", return_value=account), \
                patch.object(native.live, "codex_observation", return_value={"status": "ready"}) as read:
            self.assertEqual(adapter.probe(profile).status, "healthy")
            read.assert_called_once()
            self.assertEqual(read.call_args.args[2:], ("gpt-6.2-sol", "medium"))
        with patch.object(native, "orca_command", return_value=account), \
                patch.object(native.live, "codex_observation",
                             return_value={"status": "failover", "exhausted": ["weekly"], "recheck_at": 99}):
            result = adapter.probe(profile)
            self.assertEqual((result.status, result.reset), ("quota_exhausted", 99))

    def test_codex_observation_verifies_the_requested_model_and_effort(self):
        limits = {"ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "primary": {
            "windowDurationMins": 10080, "usedPercent": 10, "resetsAt": 4_000_000_000}}}
        responses = {"initialize": {}, "account/read": {"account": {"type": "chatgpt"}},
                     "account/rateLimits/read": limits,
                     "model/list": {"data": [{"model": "gpt-6.2-sol", "hidden": False,
                                              "supportedReasoningEfforts": [{"reasoningEffort": "medium"}]}]}}
        rpc = unittest.mock.Mock()
        rpc.call.side_effect = lambda method, *params: responses[method]
        from contextlib import contextmanager

        @contextmanager
        def connection(command, cwd, env, timeout):
            yield rpc

        with patch.object(live, "connect", connection), patch.object(live.time, "time", return_value=100):
            self.assertEqual(live.codex_observation(".", {"five_hour": "wait", "weekly": "failover"},
                                                    "gpt-6.2-sol", "medium")["status"], "ready")
            responses["model/list"]["data"][0]["supportedReasoningEfforts"] = [{"reasoningEffort": "high"}]
            self.assertEqual(live.codex_observation(".", {"five_hour": "wait", "weekly": "failover"},
                                                    "gpt-6.2-sol", "medium")["reason"],
                             "model_or_effort_unverified")


if __name__ == "__main__":
    unittest.main()
