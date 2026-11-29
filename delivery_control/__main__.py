"""Local fixture and isolated provider runner entry points."""
import argparse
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
from . import live, orca_source
from .policy import bind_fixture, defaults, route, validate
from .scenario import exercise
from .snapshot import read_snapshot
from .store import Hold


def read_json(path):
    with Path(path).open(encoding="utf-8") as file:
        return json.load(file)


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
    source = commands.add_parser("live-orca-check", help="Check whether a local Orca worker has exited")
    source.add_argument("--dispatch", required=True)
    source.add_argument("--from-provider", choices=live.MODELS, required=True)
    for name in ("live-quota", "live-resume", "live-start"):
        command = commands.add_parser(name)
        command.add_argument("--five-hour", choices=("wait", "failover"), default="wait")
        command.add_argument("--weekly", choices=("wait", "failover"), default="failover")
        if name != "live-quota":
            command.add_argument("--task-file", type=Path, required=True)
            command.add_argument("--checkpoint-file", type=Path, required=True)
    commands.choices["live-start"].add_argument("--provider", choices=live.MODELS, required=True)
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
        if args.command == "live-orca-check":
            emit(orca_source.verify(args.dispatch, args.from_provider))
            return
        if args.command in ("live-quota", "live-resume", "live-start"):
            policy = {"five_hour": args.five_hour, "weekly": args.weekly}
            if args.command == "live-quota":
                with tempfile.TemporaryDirectory() as cwd:
                    emit({provider: live.observe(provider, cwd, policy) for provider in live.MODELS})
                return
            if args.state is None:
                raise Hold("Provide --state with a private directory for this checkpoint")
            provider, reason = ((args.provider, "start") if args.command == "live-start"
                                else (args.from_provider, args.reason))
            emit(live.run(args.state, args.task_file.read_text(encoding="utf-8"),
                          args.checkpoint_file.read_text(encoding="utf-8"), policy, provider, reason,
                          source_dispatch=getattr(args, "orca_dispatch", None)))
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
