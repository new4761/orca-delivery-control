# Orca Delivery Control

Orca sidebar and local controller for reviewing long-running work, policy drafts, and recovery checkpoints. The controller uses Python's standard library and a local SQLite ledger. The sidebar displays timestamps in the Mac's local time. The sidebar and delivery rehearsal use fixtures. An opt-in CLI can read live quota and resume a bounded text task in a fresh provider session.

## Install the sidebar

Use Orca 1.4.281 or later. Install the sidebar with:

```sh
orca plugin install new4761/orca-delivery-control --json
```

For an existing local checkout, run `orca plugin install "$PWD"` from the repository root. Orca displays the requested access and provides the command to run after you approve it. The panel requests its own storage for drafts and imports. Open **Delivery Control** in Orca, or open [panel/index.html](panel/index.html) directly in a browser for the fixture preview.

## Sync Delivery Control and the State Machine workflow

On each Mac, use Orca 1.4.281 or later with the **State Machine** plugin enabled. Use the same Git commit for the Delivery Control sidebar and the workflow document. The repository carries the panel and workflow template. Plugin drafts, local ledgers, and bot settings live on each Mac.

1. For a first install, run the install command above. For an existing GitHub install, run:

   ```sh
   orca plugin update new4761.delivery-control --json
   ```

   If Orca asks for approval, review the requested access and use the approval command it provides. Note the installed Git commit. A branch install follows that branch, a version-tag install follows newer version tags, and a commit pin stays fixed.
2. On GitHub, browse the repository at that commit. Open `docs/long-running-task.state-machine.json`, select **Raw**, and copy the JSON.
3. In Orca, go to **State Machine → Workflows → Import document**, paste the JSON, and select **Import**. A document with the same ID replaces the saved copy when you confirm. If you edited that copy in Orca, use **Export .json** before replacing it.
4. Open the **Delivery Control** sidebar. In **State Machine → Saved workflows**, open **Delivery Control · Long-running task** and check that the graph loads.

For a local development install, run `python3 -B ui/build.py` and `orca plugin validate . --json` from the checkout root. Reload a registered development folder with `orca plugin dev reload "$PWD" --json`, then import the workflow JSON from that checkout. For a plugin installed as a copy of that folder, use `orca plugin update local.delivery-control --json` to refresh the copy.

When publishing changes that affect both the sidebar and the workflow, keep them in the same release commit. Keep the workflow document ID stable so re-import replaces the correct saved workflow. The [workflow guide](docs/workflow.md) covers checkpoints and AI handoffs.

## Run a local handoff

From the repository root, with Python 3.9 or later:

```sh
fixture_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-control.XXXXXX")
python3 -B -m delivery_control --state "$fixture_dir" demo --overview
python3 -B -m delivery_control --state "$fixture_dir" handoff --goal fixture-pos-101
python3 -B -m delivery_control --state "$fixture_dir" status --json
```

The handoff reads a fixture waiting for CI with a saved worker checkpoint. Paste the status JSON into **Delivery Control → Overview → Import status** to inspect the same state in the sidebar. To run the full rehearsal, use a fresh state directory and run `demo` without `--overview`. The fixture watchdog detects quota exhaustion, verifies the old executor stopped, and resumes the same task from its checkpoint with the next eligible model. It retries routing when a later poll confirms availability.

Orca supports handoff messages between bots. It also supports replacing a supervised worker on the same orchestration task with `worker-stop` and `worker-start --retry-of`. The plugin's unattended watchdog runs against the rehearsal fixture. Automatic failover for Home Chat still needs a live adapter for usage-limit events and queue ownership.

To onboard another AI, give it the checkout location, ledger directory, and exact goal ID with this prompt:

> Read `docs/workflow.md` from the checkout. Run `python3 -B -m delivery_control --state "<ledger directory>" handoff --goal "<goal ID>"`. Report the recorded wait, the checkpoint, and the next action. Keep the recorded delivery gates in place.

## Resume an isolated task with live providers

The command-line tools run from a checkout with Python 3.9 or later. The live runner also needs Orca and the signed-in Codex and Muse CLIs on the Mac where it runs. On another Mac, clone the repository and check out the same Git revision used for the sidebar and workflow.

```sh
git clone https://github.com/new4761/orca-delivery-control.git
cd orca-delivery-control
python3 -B -m delivery_control --help
```

Read the current subscription windows with `python3 -B -m delivery_control live-quota`. The runner checks the Codex account through its local app server and reads Muse quota from Orca's account tracker. An isolated Muse session also exposes typed turn failures and may report usage from the same session. Token Tracker's session traces can help investigate context use after a run.

For a new task that has no other executor, put the task and starting context in two small text files and create a private state directory. The runner checks quota before launching. If Muse reports `contextOverflow`, the runner reaps the dedicated Muse process and checks Codex capacity before resuming the saved checkpoint.

```sh
state_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-live.XXXXXX")
python3 -B -m delivery_control --state "$state_dir" live-start \
  --provider muse --task-file task.txt --checkpoint-file checkpoint.txt
```

For an existing task, confirm that the source executor has stopped and save its last safe checkpoint. Use a fresh private state directory dedicated to that continuation.

```sh
state_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-live.XXXXXX")
python3 -B -m delivery_control --state "$state_dir" live-resume \
  --from-provider muse --reason context_exhausted --source-stopped \
  --task-file task.txt --checkpoint-file checkpoint.txt
```

For context exhaustion, recovery from Muse checks higher-priority Codex first. The default on a five-hour limit is to wait. The weekly default is to fail over if the other provider is confirmed ready. When both windows are exhausted, the weekly limit controls. Pass `--five-hour failover` or `--weekly wait` to change the policy for this continuation. An unknown window or an ambiguous launch holds for review. Re-running the same command in the same state directory resumes a recorded wait or returns the prior result.

The live CLI handles read-only text tasks with GPT-6.1 Terra and Muse Spark 1.3. Supply the last safe checkpoint to either command. Use `live-resume` with `--source-stopped` for a source the runner did not start. A waiting invocation can be polled by an approved caller using the same command and private state directory. Existing Orca bot chats and automations do not invoke these commands.

For a supervised task on this Mac, use `live-orca-check --dispatch <id> --from-provider muse` to verify the exact source exited and its resources were released. Then use `--orca-dispatch <id>` in place of `--source-stopped`. The runner rechecks exit and task history before launching. Supply the diagnosed reason and last safe checkpoint. The result is an isolated continuation. Orca task ownership stays with the orchestration runtime.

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
