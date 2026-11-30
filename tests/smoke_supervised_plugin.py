"""Exercise the packaged plugin in a disposable Orca profile with zero model turns."""

from contextlib import contextmanager
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import uuid


ORCA = Path("/Applications/Orca.app/Contents/Resources/bin/orca")
COORDINATOR = "Delivery Control Coordinator"


def wait_until(operation, description):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if value := operation():
            return value
        time.sleep(0.5)
    raise RuntimeError(description)


class Trial:
    def __init__(self, root, package):
        self.package = package
        self.profile = root / "profile"
        self.profile.mkdir(mode=0o700)
        self.package = root / "plugin"
        shutil.copytree(package, self.package)
        (self.package / "supervisor-profile.json").write_text(json.dumps({"profile": str(self.profile)}))
        self.root = root
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("ORCA_")}
        self.env.update(ORCA_USER_DATA_PATH=str(self.profile), ORCA_SERVE_RUNTIME="electron",
                        ORCA_INSTANCE_ID=str(uuid.uuid4()), ORCA_CLI_COMMAND=str(ORCA))

    def call(self, *args, approval_check=False):
        proc = subprocess.run([ORCA, *args, "--environment", "local", "--json"], cwd=self.root,
                              env=self.env, capture_output=True, timeout=15)
        try:
            reply = json.loads(proc.stdout)
        except ValueError:
            raise RuntimeError(f"No Orca response for {args[:2]}") from None
        if not reply["ok"] and not approval_check:
            raise RuntimeError(f"{args[:2]} failed with {reply['error']['code']}")
        return reply if approval_check else reply["result"]

    @contextmanager
    def runtime(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        process = subprocess.Popen([ORCA, "serve", "--bind", "127.0.0.1", "--port", str(port), "--no-pairing"],
                                   cwd=self.root, env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            def ready():
                if not (self.profile / "orca-runtime.json").is_file():
                    return None
                result = self.call("status", approval_check=True)
                runtime = result.get("result", {}).get("runtime", {})
                return runtime.get("runtimeId") if runtime.get("reachable") is True else None

            yield wait_until(ready, "The isolated Orca runtime did not become reachable")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)

    def enroll(self):
        tree = self.root / "repo"
        tree.mkdir()
        subprocess.run(["git", "init", "-q", str(tree)], check=True)
        (tree / "README.md").write_text("Disposable smoke test.\n")
        checkpoints = self.root / "checkpoints"
        checkpoints.mkdir(mode=0o700)
        objective = self.root / "objective.txt"
        objective.write_text("Read this disposable README and publish a checkpoint.\n")
        spec = self.root / "spec.md"
        spec.write_bytes(subprocess.run(
            ["python3", "-B", "-m", "delivery_control", "supervised-spec", "--objective-file", objective,
             "--checkpoint-directory", checkpoints], cwd=self.package, capture_output=True, check=True).stdout)
        placement = ("--worktree", f"path:{tree}")
        self.call("repo", "add", "--path", tree)
        worktree = self.call("worktree", "show", *placement)["worktree"]
        self.call("terminal", "create", *placement, "--title", COORDINATOR, "--command", "/bin/sh -f")
        panes = self.call("terminal", "list", *placement)["terminals"]
        coordinator, = (pane for pane in panes if pane["title"] == COORDINATOR)
        caller = ("--from", coordinator["handle"], "--full")
        run = self.call("orchestration", "run-create", "--objective", objective.read_text().strip(), *caller)
        run_id = run.get("run", {}).get("id") or run["runId"]
        task = self.call("orchestration", "task-create", "--run", run_id, "--spec-file", spec, *caller)["task"]
        self.call("orchestration", "task-update", "--run", run_id, "--id", task["id"], "--status", "ready", *caller)
        directory = self.profile / "plugins-data/local.delivery-control/supervised"
        directory.mkdir(parents=True, mode=0o700)
        enrollment = directory / "enrollment.json"
        enrollment.touch(mode=0o600, exist_ok=False)
        enrollment.write_text(json.dumps({"schema": 1, "tasks": [{
            "task": task["id"], "run": run_id, "worktree_id": worktree["id"], "worktree": str(tree),
            "checkpoint_directory": str(checkpoints), "objective": objective.read_text().strip(),
            "preset": "Disposable zero-turn acceptance",
            "coordinator": {"tab_id": coordinator["tabId"], "leaf_id": coordinator["leafId"]},
            "profiles": [{"id": "unsupported", "agent": "codex", "model": "unverified-fixture-model",
                          "effort": "high", "group": "local/codex/default/base"}],
        }]}))
        return run_id, directory / "ledger/supervisor.sqlite3"

    def load(self):
        self.call("plugin", "system", "on")
        load = ("plugin", "dev", "load", self.package)
        response = self.call(*load, approval_check=True)
        if not response["ok"]:
            error = response["error"]
            if error["code"] != "approval_required":
                raise RuntimeError(f"Isolated plugin load failed with {error['code']}")
            self.call(*load, "--approve", error["data"]["approvalFingerprint"])

    def running(self):
        return any(row.get("pluginKey") == "local.delivery-control" and row.get("status") == "running"
                   for row in self.call("plugin", "list")["plugins"])

    def report(self):
        reply = self.call("plugin", "dev", "request", "local.delivery-control", "supervisor.read")
        tasks = reply["result"]["tasks"]
        assert reply["result"]["status"] == "observed", "No completed pass from the trusted worker"
        assert [(task["status"], task["reason"]) for task in tasks] == [("paused", "no_eligible_profile")]


def bot_hold(trial, inspect_report=None):
    """Real resident loop, deliberately unenrollable identity, no provider turns."""
    directory = trial.profile / "plugins-data/local.delivery-control/bot-supervised"
    directory.mkdir(parents=True, mode=0o700)
    tree = trial.root / "unregistered"
    tree.mkdir()
    checkpoints = trial.root / "checkpoints"
    checkpoints.mkdir(mode=0o700)
    objective = trial.root / "objective.txt"
    objective.write_text("Disposable resident check\n\nPreset instructions:\nRead only")
    spec = subprocess.check_output(["python3", "-B", "-m", "delivery_control", "supervised-spec",
                                    "--objective-file", objective, "--checkpoint-directory", checkpoints],
                                   cwd=trial.package)
    item = dict(bot="missing-bot", item=1, task="missing-task", run="missing-run",
                source_dispatch="missing-dispatch", worktree_id="missing-worktree", worktree=str(tree),
                checkpoint_directory=str(checkpoints), preset="Resident test", preset_revision=1,
                objective="Disposable resident check", instructions="Read only",
                spec_sha256=hashlib.sha256(spec).hexdigest(), profiles=[
                    dict(id="source", agent="codex", model="unverified", effort="high", group="local/codex/default/base")])
    file = directory / "enrollment.json"
    file.touch(mode=0o600)
    file.write_text(json.dumps({"schema": 2, "tasks": [item]}))
    with trial.runtime() as before:
        trial.load()
        def held():
            db = directory / "ledger/supervisor.sqlite3"
            if not db.exists():
                return False
            try:
                with sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True) as conn:
                    row = conn.execute("SELECT state FROM task WHERE key=?", (item["task"],)).fetchone()
                return row and json.loads(row[0]).get("reason") == "native_ownership_unverified"
            except sqlite3.OperationalError:
                return False
        wait_until(held, "No identity hold from the resident supervisor")
        assert trial.running()
        assert trial.call("orchestration", "worker-list", "--full")["workers"] == []
        print("Resident held the unknown Bot task before any panel request. Zero native dispatches.")
        if inspect_report:
            inspect_report(trial)
    with trial.runtime() as after:
        assert before != after
        wait_until(trial.running, "The resident Bot supervisor did not reactivate")
        def held_after_restart():
            report = trial.call("plugin", "dev", "request", "local.delivery-control", "supervisor.read")["result"]
            return report["status"] == "observed" and [
                t.get("reason") for t in report["tasks"]
            ] == ["native_ownership_unverified"]
        wait_until(held_after_restart, "The restarted supervisor did not confirm the ownership hold")
        assert trial.call("orchestration", "worker-list", "--full")["workers"] == []
        print("New Orca runtime confirmed the same hold. Zero native dispatches after restart.")
        file.rename(directory / "disabled-enrollment.json")
        def history_only():
            report = trial.call("plugin", "dev", "request", "local.delivery-control", "supervisor.read")["result"]
            return (report["status"] == "not_enrolled" and not report["tasks"] and
                    any(e["reason"] == "native_ownership_unverified" for e in report["events"]))
        wait_until(history_only, "Archived enrollment lost its persisted execution timeline")
        print("Detaching the test enrollment retained its SQLite events with zero watched workers.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("--bot-hold", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="odc-plugin-smoke-") as temporary:
        trial = Trial(Path(temporary).resolve(), args.package.resolve(strict=True))
        if args.bot_hold:
            bot_hold(trial)
            return
        with trial.runtime() as before:
            run, ledger = trial.enroll()
            trial.load()
            def paused():
                if not ledger.is_file():
                    return False
                try:
                    with sqlite3.connect(f"{ledger.as_uri()}?mode=ro", uri=True) as connection:
                        rows = connection.execute("SELECT state FROM task").fetchall()
                    return len(rows) == 1 and json.loads(rows[0][0])["status"] == "paused"
                except sqlite3.OperationalError:
                    return False

            wait_until(paused, "No persisted pause before the first panel request")
            assert trial.running()
            trial.report()
            print("Background worker reconciled an enrolled task before opening a panel.", flush=True)
        with trial.runtime() as after:
            assert before != after
            wait_until(trial.running, "The plugin worker was not started by Orca on restart")
            time.sleep(6)
            trial.report()
            assert ledger.is_file()
            with sqlite3.connect(f"{ledger.as_uri()}?mode=ro", uri=True) as connection:
                rows = connection.execute("SELECT state FROM task").fetchall()
            assert len(rows) == 1 and json.loads(rows[0][0])["status"] == "paused"
            assert not trial.call("orchestration", "worker-list", "--run", run, "--full")["workers"]
            print("Worker reactivated after Orca restart and retained the paused task. Zero model turns.")


if __name__ == "__main__":
    main()
