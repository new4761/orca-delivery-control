"""Stage the allowlisted Orca development package."""
import argparse
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[1]


def package(destination):
    destination.mkdir(parents=True, exist_ok=False)
    assets = [
        ROOT / "orca-plugin.json", ROOT / "ui/panel.tsx", ROOT / "worker/contracts.d.ts",
        *sorted((ROOT / "worker").glob("*.mjs")),
    ]
    for asset in assets:
        target = destination / asset.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(asset, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True, help="Stage runtime files in a new directory.")
    args = parser.parse_args()
    package(args.package)
