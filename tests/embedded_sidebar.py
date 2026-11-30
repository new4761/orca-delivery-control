"""Exercise Delivery Control in the installed Orca desktop using a disposable profile."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

from smoke_supervised_plugin import ORCA, Trial, wait_until


def verify(package, output, baseline):
    output.mkdir(parents=True, exist_ok=True)
    active = json.loads(subprocess.check_output(
        [ORCA, "status", "--environment", "local", "--json"]))["result"]["runtime"]["runtimeId"]
    with tempfile.TemporaryDirectory(prefix="odc-sidebar-") as temporary:
        trial = Trial(Path(temporary).resolve(), package.resolve(strict=True))
        trial.env.update(ORCA_BACKGROUND_LAUNCH="1")
        trial.env.pop("ORCA_SERVE_RUNTIME", None)
        app = subprocess.Popen([
            "/Applications/Orca.app/Contents/MacOS/Orca", "--user-data-dir=" + str(trial.profile),
            "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
            env=trial.env, cwd=trial.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            def isolated():
                if app.poll() is not None:
                    raise RuntimeError("The separate Orca desktop exited")
                if not (trial.profile / "orca-runtime.json").exists():
                    return False
                runtime = trial.call("status", approval_check=True).get("result", {}).get("runtime", {})
                return runtime.get("reachable") and runtime.get("runtimeId") not in (None, active)
            wait_until(isolated, "A distinct desktop runtime is required")
            repo = trial.root / "repo"
            repo.mkdir()
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            trial.call("repo", "add", "--path", repo)
            key = "local.delivery-control"
            if baseline:
                trial.load()
            else:
                (trial.package / "supervisor-profile.json").unlink()
                trial.call("plugin", "system", "on")
                install = ("plugin", "install", trial.package)
                result = trial.call(*install, approval_check=True)
                if not result["ok"]:
                    assert result["error"]["code"] == "approval_required"
                    trial.call(*install, "--approve", result["error"]["data"]["approvalFingerprint"])
            trial.call("plugin", "open", key, "--panel", "delivery-control")
            port = (trial.profile / "DevToolsActivePort").read_text().splitlines()[0]
            expected = subprocess.check_output(["node", "--input-type=module", "-e",
                "import {build} from './worker/build.mjs'; console.log(build)"], cwd=trial.package, text=True).strip()
            subprocess.run(["node", Path(__file__).with_name("embedded-sidebar.mjs").resolve(), port,
                            "before" if baseline else "after", output.resolve(), expected],
                           env=trial.env, cwd=trial.root, check=True, timeout=180)
            assert trial.call("orchestration", "worker-list", "--full")["workers"] == []
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=15)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--baseline", action="store_true")
    options = parser.parse_args()
    verify(options.package, options.output, options.baseline)
