"""Package the vNext Orca plugin with the native supervised controller."""

import argparse
import json
from pathlib import Path
import shutil
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def build(base, output, profile):
    manifest = json.loads((base / "orca-plugin.json").read_text())
    if (manifest.get("id") != "delivery-control" or manifest.get("version") != "0.6.2"
            or manifest.get("main") != "worker/index.mjs" or manifest.get("execution") != "trusted-worker"):
        raise ValueError("Expected the trusted Delivery Control 0.6.2 plugin folder")
    if output.exists() or output.is_relative_to(base):
        raise ValueError("Use a new output directory outside the base plugin")
    manifest.update(version="0.6.3", main="worker/supervised-entry.mjs")
    manifest["contributes"]["statusBarItems"] = [{
        "id": "delivery-supervisor", "text": "Delivery supervisor", "icon": "activity",
        "tooltip": "Automatic routing for enrolled Orca tasks",
    }]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="delivery-control-package-", dir=output.parent) as temporary:
        bundle = Path(temporary) / "plugin"
        bundle.mkdir()
        shutil.copytree(base / "worker", bundle / "worker")
        (bundle / "ui").mkdir()
        shutil.copyfile(base / "ui/panel.tsx", bundle / "ui/panel.tsx")
        for name in ("supervised-entry.mjs", "supervisor.mjs"):
            shutil.copyfile(ROOT / "worker" / name, bundle / "worker" / name)
        shutil.copytree(ROOT / "delivery_control", bundle / "delivery_control",
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        if profile:
            if not profile.is_dir():
                raise ValueError("The Orca profile must be an existing directory")
            (bundle / "supervisor-profile.json").write_text(json.dumps({"profile": str(profile)}) + "\n")
        (bundle / "orca-plugin.json").write_text(json.dumps(manifest, indent=2) + "\n")
        bundle.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True, help="Delivery Control 0.6.2 plugin source")
    parser.add_argument("--output", type=Path, required=True, help="New plugin package directory")
    parser.add_argument("--profile", type=Path, help="Pin the package to this Orca user-data directory")
    args = parser.parse_args()
    profile = args.profile.resolve(strict=True) if args.profile else None
    build(args.base.resolve(strict=True), args.output.resolve(), profile)


if __name__ == "__main__":
    main()
