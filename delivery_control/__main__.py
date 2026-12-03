"""Local fixture and isolated provider runner entry points."""
import argparse
from functools import partial
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

from .controller import Controller
from .fakes import FixtureAdapters
from .handoff import build_handoff, markdown
from . import bot_team, claude, live, orca_source, supervised, supervisor_cli
from .policy import bind_fixture, defaults, route, validate
from .scenario import exercise
from .snapshot import read_snapshot
from .store import Hold


def read_json(path):
    with Path(path).open(encoding="utf-8") as file:
        return json.load(file)


def read_assignment_json(path):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise Hold("Ambiguous assignment JSON: duplicate key")
            result[key] = value
        return result
    with Path(path).open(encoding="utf-8") as file:
        return json.load(file, object_pairs_hook=unique)


def emit(value):
    print(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False))


def write_private(path, payload):
    path = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(payload, file, indent=2, ensure_ascii=False, allow_nan=False)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        except BaseException:
            temporary.unlink()
            raise
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def parse():
    parser = argparse.ArgumentParser(prog="delivery-control", description="Local delivery controller and policy tools")
    parser.add_argument("--state", type=Path, help="Private disposable state directory")
    commands = parser.add_subparsers(dest="command", required=True)
    demo = commands.add_parser("demo", help="Run the disposable scenario in a fresh state directory")
    demo.add_argument("--overview", action="store_true", help="Leave a sample wait and held continuation")
    status = commands.add_parser("status")
    status.add_argument("--json", action="store_true")
    status.add_argument("--output", type=Path)
    commands.add_parser("history")
    prepare_demo = commands.add_parser("prepare-demo", help="Prepare a fresh unstarted fixture goal with unassigned sessions")
    prepare_demo.add_argument("--single-worker", action="store_true", help="Prepare only one worker and no leader session")
    apply = commands.add_parser("preset-apply", help="Apply one exported assignment to the exact private fixture ledger")
    apply.add_argument("file", type=Path)
    launch = commands.add_parser("fixture-launch", help="Execute only the named fixture task using its pinned preset")
    launch.add_argument("--task", required=True)
    source = commands.add_parser("live-orca-check", help="Check whether a local Orca worker has exited")
    source.add_argument("--dispatch", required=True)
    source.add_argument("--from-provider", choices=live.MODELS, required=True)
    prepare = commands.add_parser("supervised-prepare", help="Create a local preset trial brief without launching anything")
    prepare.add_argument("--task", required=True, help="Exact assigned fixture task")
    prepare.add_argument("--trial", type=Path, required=True, help="New private trial directory")
    prepare.add_argument("--worktree", type=Path, required=True)
    prepare.add_argument("--run", required=True, help="Exact run created separately in the local Orca runtime")
    prepare.add_argument("--five-hour", choices=("wait", "failover"),
                         help="Set the five-hour action when the assigned preset has no Muse quota policy")
    supervised_check = commands.add_parser("supervised-check", help="Read Orca evidence for an exact preset trial")
    supervised_check.add_argument("--trial", type=Path, required=True)
    supervised_check.add_argument("--run", required=True)
    supervised_check.add_argument("--source", required=True)
    phase = supervised_check.add_mutually_exclusive_group()
    phase.add_argument("--retry-reason", choices=("safe_boundary", "context_exhausted", "quota_denied"))
    phase.add_argument("--replacement")
    supervisor_cli.add_commands(commands)
    bot_team.add_commands(commands)
    for name in ("live-quota", "live-resume", "live-start", "live-continue"):
        command = commands.add_parser(name)
        if name != "live-continue":
            command.add_argument("--five-hour", choices=("wait", "failover"), default="wait")
            command.add_argument("--weekly", choices=("wait", "failover"), default="failover")
        if name in ("live-start", "live-resume"):
            command.add_argument("--task-file", type=Path, required=True)
            command.add_argument("--checkpoint-file", type=Path, required=True)
        if name != "live-quota":
            command.add_argument("--watch-seconds", type=int, default=0,
                                 help="Keep watching a quota wait for up to this many seconds")
    start = commands.choices["live-start"]
    start.add_argument("--provider", choices=live.MODELS, required=True)
    start.add_argument("--single-worker", action="store_true",
                       help="Use only the selected worker provider for this standalone task")
    start.add_argument("--probe-muse", action="store_true",
                       help="Allow a primary Muse probe and one reset retry when the native CLI reports no usage")
    resume = commands.choices["live-resume"]
    resume.add_argument("--from-provider", choices=live.MODELS, required=True)
    resume.add_argument("--reason", choices=("safe_boundary", "context_exhausted", "quota_denied"),
                        required=True)
    stopped = resume.add_mutually_exclusive_group(required=True)
    stopped.add_argument("--source-stopped", action="store_true",
                         help="Confirm the source executor has stopped and the checkpoint is safe to resume")
    stopped.add_argument("--orca-dispatch", help="Verify source exit through this Mac's Orca orchestration runtime")
    handoff = commands.add_parser("handoff", help="Read the exact goal and checkpoint for a fresh session")
    handoff.add_argument("--goal", required=True)
    handoff.add_argument("--json", action="store_true")
    check = commands.add_parser("check")
    check.add_argument("--once", action="store_true", required=True)
    for sub in (check, commands.add_parser("run"), commands.add_parser("reconcile")):
        sub.add_argument("--dry-run", action="store_true", required=True)
    commands.choices["reconcile"].add_argument("--goal", required=True)
    policy = commands.add_parser("policy").add_subparsers(dest="policy", required=True)
    policy.add_parser("validate").add_argument("file")
    policy.add_parser("export")
    imported = policy.add_parser("import")
    imported.add_argument("file")
    imported.add_argument("--expected-draft-revision", type=int, required=True)
    preview = policy.add_parser("preview")
    preview.add_argument("--role", choices=("leader", "worker"), required=True)
    preview.add_argument("--fixture", required=True)
    preview.add_argument("--policy-file")
    return parser.parse_args()


def main():
    args = parse()
    try:
        if args.command in ("supervised-spec", "supervised-checkpoint", "supervised-serve", "supervised-history",
                            "supervised-enroll", "supervised-resolve"):
            supervisor_cli.run(args, emit)
            return
        if args.command == "bot-team-plan":
            bot_team.run(args, emit)
            return
        if args.command == "live-orca-check":
            emit(orca_source.verify(args.dispatch, args.from_provider))
            return
        if args.command == "supervised-check":
            emit(supervised.check(args.trial, args.run, args.source,
                                  replacement_id=args.replacement, retry_reason=args.retry_reason))
            return
        if args.command in ("live-quota", "live-resume", "live-start", "live-continue"):
            if args.command == "live-quota":
                policy = {"five_hour": args.five_hour, "weekly": args.weekly}
                with tempfile.TemporaryDirectory() as cwd:
                    observations = {provider: live.observe(provider, cwd, policy) for provider in live.MODELS}
                    observations["claude"] = claude.observe(cwd)
                    emit(observations)
                return
            if args.state is None:
                raise Hold("Provide --state with a private directory for this checkpoint")
            if args.watch_seconds < 0:
                raise Hold("--watch-seconds must be zero or positive")
            if args.command == "live-continue":
                run_once = partial(live.run, args.state)
            else:
                policy = {"five_hour": args.five_hour, "weekly": args.weekly}
                provider, reason = ((args.provider, "start") if args.command == "live-start"
                                    else (args.from_provider, args.reason))
                if getattr(args, "single_worker", False):
                    policy["single_worker"] = True
                if getattr(args, "probe_muse", False):
                    if provider != "muse":
                        raise Hold("--probe-muse applies only when the starting provider is Muse")
                    policy["probe_muse"] = True
                run_once = partial(live.run, args.state, args.task_file.read_text(encoding="utf-8"),
                                   args.checkpoint_file.read_text(encoding="utf-8"), policy, provider, reason,
                                   source_dispatch=getattr(args, "orca_dispatch", None))
            emit(live.watch(run_once, args.watch_seconds) if args.watch_seconds else run_once())
            return
        if args.command == "policy":
            if args.policy == "validate":
                policy = validate(read_json(args.file))
                missing = [row["alias"] for section in policy["roles"].values() for row in section["models"]
                           if row["enabled"] and not row["mapping_verified"]]
                emit({"valid": True, "unverified_mappings": missing, "mode": "draft"})
                return
            if args.policy == "preview":
                data = read_json(args.fixture)
                policy = read_json(args.policy_file) if args.policy_file else defaults()
                emit(route(bind_fixture(policy), args.role, data["observations"], data["now"],
                           runnable=data.get("runnable", True)))
                return
            if args.policy == "export" and args.state is None:
                emit(defaults())
                return
        if args.state is None:
            raise Hold("Provide --state with a private disposable directory")
        state = args.state
        if args.command == "demo":
            emit(exercise(state, overview_only=args.overview))
            return
        if args.command in ("status", "history", "reconcile", "handoff"):
            view = read_snapshot(state)
            if args.command == "reconcile":
                if not view["goal"] or view["goal"]["id"] != args.goal:
                    raise Hold("Requested fixture goal was not found")
                emit({"mode": "dry_run", "pending_actions": view["pending_actions"],
                      "held_contexts": view["held_contexts"], "adapter_receipts": "in-memory fixture only"})
            elif args.command == "handoff":
                handoff = build_handoff(view, args.goal)
                if args.json:
                    emit(handoff)
                else:
                    print(markdown(handoff))
            elif args.command == "history":
                emit(view["history"])
            elif args.output:
                write_private(args.output, view)
            else:
                emit(view)
            return
        fx = FixtureAdapters()
        dc = Controller(state, fx, time.time)
        try:
            if args.command == "supervised-prepare":
                emit(supervised.prepare(dc, args.task, args.trial, args.run, args.worktree, five_hour=args.five_hour))
                return
            if args.command == "prepare-demo":
                dc.install_policy(defaults())
                dc.admit(fx.owner, "preset-demo", "fixture-item", "fixture/presets", ["Fixture routing verified"])
                dc.prepare_slice(fx.owner, "preset-demo-slice", "fixture issue", "ID",
                                 "fixture/worktree", "fixture-branch", "fixture-env", single_worker=args.single_worker)
                emit(read_snapshot(state))
                return
            if args.command == "preset-apply":
                emit({"mode": "dry_run", "binding": dc.apply_preset(fx.owner, read_assignment_json(args.file)),
                      "status": "fixture_configured"})
                return
            if args.command == "fixture-launch":
                if not dc.policy():
                    raise Hold("Prepare a fixture ledger first")
                fx.mark_ready(dc.policy()["body"], time.time())
                # Never imply the in-memory receipt is a provider/Orca launch.
                emit({"mode": "dry_run", "dispatch": dc.launch(args.task)})
                return
            if args.command == "policy":
                if dc.policy() is None:
                    dc.install_policy(defaults())
                if args.policy == "export":
                    emit(dc.policy(dc.pointer("draft"))["body"])
                else:
                    emit(dc.save_draft(read_json(args.file), args.expected_draft_revision))
                return
            def tick():
                policy = dc.policy()
                if policy:
                    fx.mark_ready(policy["body"], time.time())
                result = dc.check_once()
                emit(result)
                sys.stdout.flush()
                return result
            if args.command == "check":
                tick()
            else:
                while True:
                    result = tick()
                    if result["status"] == "idle":
                        break
                    time.sleep(max(1, min(15, result.get("next_due", time.time()+15)-time.time())))
        finally:
            dc.close()
    except KeyboardInterrupt:
        return
    except (Hold, OSError, ValueError, KeyError, sqlite3.Error) as exc:
        raise SystemExit(f"Delivery Control: {exc}") from exc


if __name__ == "__main__":
    main()
