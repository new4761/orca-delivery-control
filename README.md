# Orca Delivery Control

Orca sidebar and local controller for reviewing long-running work, policy drafts, and recovery checkpoints. The controller uses Python's standard library and a local SQLite ledger. Version 0.1.0 runs against fixtures. Provider calls, issue handling, CI, merges, and releases are simulated.

## Install the sidebar

Use Orca 1.4.281 or later. Once this repository has its first commit on GitHub, run:

```sh
orca plugin install new4761/orca-delivery-control
```

For an existing local checkout, run `orca plugin install "$PWD"` from the repository root. Orca displays the requested access and provides the command to run after you approve it. The panel requests its own storage for drafts and imports. Open **Delivery Control** in Orca, or open [panel/index.html](panel/index.html) directly in a browser for the fixture preview.

## Import the long-running task workflow

In Orca, go to **State Machine → Workflows → Import document**. Paste [long-running-task.state-machine.json](docs/long-running-task.state-machine.json) and import it. **Delivery Control · Long-running task** appears under **Saved workflows**. See the [workflow guide](docs/workflow.md) for resuming from a checkpoint and passing work to another AI.

## Run a local handoff

From the repository root, with Python 3.9 or later:

```sh
fixture_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-control.XXXXXX")
python3 -B -m delivery_control --state "$fixture_dir" demo --overview
python3 -B -m delivery_control --state "$fixture_dir" handoff --goal fixture-pos-101
python3 -B -m delivery_control --state "$fixture_dir" status --json
```

The handoff reads a fixture waiting for CI with a saved worker checkpoint. Paste the status JSON into **Delivery Control → Overview → Import status** to inspect the same state in the sidebar. To run the full rehearsal, use a fresh state directory and run `demo` without `--overview`.

To onboard another AI, give it the checkout location, ledger directory, and exact goal ID with this prompt:

> Read `docs/workflow.md` from the checkout. Run `python3 -B -m delivery_control --state "<ledger directory>" handoff --goal "<goal ID>"`. Report the recorded wait, the checkpoint, and the next action. Keep the recorded delivery gates in place.

## Build and verify

```sh
python3 -B ui/build.py
python3 -B -m unittest discover -s tests -v
orca plugin validate .
```

For the browser suite, install Playwright and Chromium using Node and npm:

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
node tests/browser.mjs
```

Set `DELIVERY_PLAYWRIGHT` to an existing Playwright module path or `DELIVERY_CHROME` to a compatible browser executable if needed. Browser test screenshots are written to `.artifacts/screenshots/`. See the [delivery and recovery contract](docs/02-DELIVERY-CONTRACT.md) for the state model.
