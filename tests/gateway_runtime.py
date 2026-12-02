"""Read the gateway panel contract from a real plugin in a new, empty Orca profile."""
import argparse
import json
from pathlib import Path
import tempfile
import subprocess

from smoke_supervised_plugin import Trial, bot_hold, wait_until


def capture(package, output, browser=False):
    with tempfile.TemporaryDirectory(prefix="odc-ui-") as temporary:
        trial = Trial(Path(temporary).resolve(), package.resolve(strict=True))
        with trial.runtime():
            trial.load()
            def call(method, data=None):
                args = ["plugin", "dev", "request", "local.delivery-control", method]
                if data is not None:
                    args.extend(["--data", json.dumps(data)])
                return trial.call(*args, "--timeout-ms", "40000")["result"]
            def connected():
                result = call("supervisor.read")
                return result if result["status"] == "not_enrolled" else None
            report = wait_until(connected, "No resident supervision snapshot")
            assert report["contract"] == 1 and len(report["build"]) == 64 and report["observedAt"]
            assert report["build"] in (package / "panel/index.html").read_text()
            for method in ("route.start", "route.arm", "sessions.assign", "sessions.dispatch", "sessions.reconcile",
                           "sessions.recover", "sessions.observe", "sessions.checkpoint"):
                reply = trial.call("plugin", "dev", "request", "local.delivery-control", method, approval_check=True)
                assert not reply["ok"] and reply["error"]["data"]["requestCode"] == "unknown_method", method
            print("Orca refused all eight legacy execution and ownership methods.")
            discovered = call("sessions.discovery")["result"]
            assert discovered["build"] == report["build"] and discovered["agents"]
            inventory = call("activity.read")
            assert inventory["workers"] == []
            output.mkdir(parents=True, exist_ok=True)
            snapshot = {"supervisor": report, "discovery": discovered, "inventory": inventory}
            (output / "runtime.json").write_text(json.dumps(snapshot, indent=2))
            print("Real resident", report["version"], report["build"], report["status"], "workers", len(report["tasks"]))
            for r in discovered["readings"]:
                print(r["agent"], r["status"], len(r["models"]), "models", r["windows"])
            value = dict(id="gateway-check", label="Gateway check", unknown="hold", retryLimit=1,
                         instructions="Retain the checkpoint", candidates=[
                             dict(enabled=True, native=dict(agent="codex", account="system", model=None,
                                                            effort=None, surface=None))])
            for revision in (0, 1):
                value["candidates"] = value["candidates"] * (8 if revision else 1)
                assert call("sessions.save", dict(kind="route", previous=revision, value=value)) == {"result": None}
            rows = [r for r in call("sessions.read")["result"]["config"]["routes"] if r["id"] == value["id"]]
            assert [(r["revision"], len(r["candidates"])) for r in rows] == [(1, 1), (2, 8)]
            assert call("supervisor.read")["tasks"] == [] and call("activity.read")["workers"] == []
            if browser:
                subprocess.run(["node", Path(__file__).with_name("gateway-browser.mjs").resolve(),
                                trial.package, output.resolve()], env=trial.env, check=True, timeout=180)
            print("Native plugin storage kept revisions 1 and 2 (one and eight stages). Zero enrollment or dispatch.")

    if browser:
        with tempfile.TemporaryDirectory(prefix="odc-ui-held-") as temporary:
            def capture_hold(trial):
                report = trial.call("plugin", "dev", "request", "local.delivery-control", "supervisor.read")["result"]
                worker, = report["tasks"]
                assert worker["reason"] == "native_ownership_unverified" and worker["owner"] is None
                assert worker["history"][0]["reason"] == worker["reason"] and worker["preset_revision"] == 1
                subprocess.run(["node", Path(__file__).with_name("gateway-browser.mjs").resolve(),
                                trial.package, output.resolve(), "--held"], env=trial.env, check=True, timeout=60)
            bot_hold(Trial(Path(temporary).resolve(), package.resolve(strict=True)), inspect_report=capture_hold)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--browser", action="store_true")
    args = parser.parse_args()
    capture(args.package, args.output, args.browser)
