# Orca Delivery Control

Orca sidebar for local worker activity, provider quota, and single-worker failover. A separate Python controller supports checkpoint and workflow rehearsals using a local SQLite ledger.

Version 0.4.0 opens **This Mac** by default. Overview and History show recent local Orca dispatches. Providers shows quota from Orca's account tracker. Failover starts one real Muse worker for a task you select. **Preview** contains the sample and controller snapshot import.

## Install the sidebar

Use Orca 1.4.281 or later. Install the sidebar with:

```sh
orca plugin install new4761/orca-delivery-control@master --json
```

For an existing local checkout, run `orca plugin install "$PWD"` from the repository root. Orca displays the requested access and provides the approval command. The trusted worker calls the local Orca CLI to read quota and tasks and to start the selected Muse worker. The plugin stores its failover setting and attempt records on the Mac where you enable it.

## Start one worker when leaders are out of quota

1. On the Mac that will run Muse, open **Delivery Control → This Mac → Failover**.
2. Choose the Orca run, a ready unassigned task, and the absolute path of a registered local worktree. Put the task instructions and any checkpoint in the Orca task itself.
3. Select **Start Muse now** to run Muse Spark 1.3 at High immediately, or **Enable automatic failover** to wait until Orca confirms that both Claude and Codex are out of quota.
4. Use **Refresh status** for the launch receipt and **History** for worker activity. **Pause failover** stops future automatic attempts for an armed task.

Orca must be open for automatic checks. The plugin checks quota every minute and waits when a leader's quota reading is missing, stale, or inconclusive. A confirmed Muse limit holds the task until capacity returns. When Muse quota is unknown, the plugin can make one launch attempt for the selected task. If Orca loses the launch receipt, check the task in Orca before proceeding.

This setting applies to a ready task's first dispatch on the current Mac. Home Chats and tasks with a prior dispatch use Orca's own handoff and retry procedures.

If you need a new task, create a run using `orca orchestration run-create --objective "Your goal"`. Use the returned run ID with `orca orchestration task-create --run "$orca_run" --spec-file task.md`, then use the returned task ID with `orca orchestration task-update --run "$orca_run" --id "$orca_task" --status ready`. Select **Refresh status** to load the run and task.

## Sync Delivery Control and the State Machine workflow

On each Mac, use Orca 1.4.281 or later with the **State Machine** plugin enabled. Use the same Git commit for the Delivery Control sidebar and the workflow document. The repository carries the panel and workflow template. Plugin drafts, local ledgers, and bot settings live on each Mac.

1. For a first install, run the install command above. For an existing GitHub install, run:

   ```sh
   orca plugin update new4761.delivery-control --json
   ```

   If Orca asks for approval, review the requested access and use the approval command it provides. Install from `@master` to switch an existing installation to the release branch. A commit pin stays fixed.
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

The handoff reads a fixture waiting for CI with a saved worker checkpoint. Paste the status JSON into **Delivery Control → Overview → Preview → Import status** to inspect the same state in the sidebar. To run the full rehearsal, use a fresh state directory and run `demo` without `--overview`. The fixture watchdog detects quota exhaustion, verifies the old executor stopped, and resumes the same task from its checkpoint with the next eligible model. It retries routing when a later poll confirms availability.

Orca supports handoff messages between bots. It also supports replacing a supervised worker on the same orchestration task with `worker-stop` and `worker-start --retry-of`. The Python watchdog used in this section runs against the rehearsal fixture.

To onboard another AI, give it the checkout location, ledger directory, and exact goal ID with this prompt:

> Read `docs/workflow.md` from the checkout. Run `python3 -B -m delivery_control --state "<ledger directory>" handoff --goal "<goal ID>"`. Report the recorded wait, the checkpoint, and the next action. Keep the recorded delivery gates in place.

## Named failover presets and fixture sessions

In **Preview → Failover → Presets**, create named policies and save immutable versions. In **Preview → Failover → Sessions**, assign a version to a task from an imported controller status. Use `preset-apply` to apply the assignment. The fixture controller enforces the assigned version for dispatch and recovery. Assign a version before starting a task.

### Run with one worker

Enable **Use one worker when leaders run out of quota** in the preset assigned to the worker session. The fixture watchdog first tries the leader's ordered models. Once every enabled leader is confirmed exhausted and any prior leader is verified stopped, it can start or resume the highest-priority eligible worker on the same task. A quota reading for the same host, account and model or bucket must show that the worker is ready. Unknown quota, unverified stops and delivery waits hold execution. The worker keeps its existing task and authority. A leader can rejoin through the usual checkpoint and inbox recovery when capacity returns.

To start a fixture with no leader, use `prepare-demo --single-worker` in a fresh state directory. Assign a preset to `preset-demo-slice:worker`, apply the assignment, then run `fixture-launch --task preset-demo-slice:worker` with that same `--state`. The session list and Overview show one worker.

On either Mac, use [`live-start --provider muse --single-worker`](#resume-an-isolated-task-with-live-providers) for a standalone read-only task when Codex and Claude are unavailable. The runner checks Muse quota on that Mac and keeps the task pinned to Muse across `live-continue`. The preset switch above runs in the fixture controller. Automatic Home Chat handoff still requires a live adapter.

See the session presets guide for the full controller rehearsal and the supervised retry procedure. [Session presets](docs/03-SESSION-PRESETS.md)

## Resume an isolated task with live providers

The standalone live runner needs Python 3.9 or later and the signed-in Codex and Muse CLIs on the Mac where it runs. Use Muse Code 1.4.13 or later. Only the optional Orca worker exit checks below require Orca.

```sh
git clone --branch master https://github.com/new4761/orca-delivery-control.git
cd orca-delivery-control
python3 -B -m delivery_control --help
```

Read the current subscription windows with `python3 -B -m delivery_control live-quota`. The runner checks included Codex capacity and verifies the target model and reasoning effort through its local app server. It reads Muse allowance with `muse usage --json`. If Meta returns no usage, the runner reports `server_sent_no_usage` and the quota is unknown. When a signed-in Claude Code CLI is available, the command also displays the five-hour session and all-model weekly usage it can read from the native `/usage` command. Claude's usage is informational. An isolated Muse session can also return usage alongside a typed turn failure. The runner uses that usage to classify a denial only if an exhausted window matches the reset reported by Muse.

For a new task that has no other executor, put the task and starting context in two small text files and create a private state directory. The runner checks quota before launching. If Muse reports `contextOverflow`, the runner reaps the dedicated Muse process and checks Codex capacity before resuming the saved checkpoint.

```sh
state_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-live.XXXXXX")
python3 -B -m delivery_control --state "$state_dir" live-start \
  --provider muse --task-file task.txt --checkpoint-file checkpoint.txt
```

Add `--single-worker` to keep this standalone task on the chosen provider. Confirmed quota exhaustion leaves the checkpoint waiting on that provider's reset. A context overflow leaves the checkpoint waiting for a fresh run with a smaller input.

For a disposable Muse check, `live-start --provider muse --probe-muse` permits one primary Muse attempt when the native CLI returns `server_sent_no_usage`. A known limit still follows the selected policy. If Muse rejects the attempt and the quota window is unknown, the runner holds the checkpoint. If the denial includes a reset time and the CLI still returns `server_sent_no_usage` afterward, the same checkpoint can make one more Muse attempt. The probe never applies to a fallback or repeats an ambiguous launch.

For an existing task, confirm that the source executor has stopped and save its last safe checkpoint. Use a fresh private state directory dedicated to that continuation.

```sh
state_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-live.XXXXXX")
python3 -B -m delivery_control --state "$state_dir" live-resume \
  --from-provider muse --reason context_exhausted --source-stopped \
  --task-file task.txt --checkpoint-file checkpoint.txt
```

For Muse context exhaustion, recovery waits for higher-priority Codex to report ready. The default on a five-hour limit is to wait. The weekly default is to fail over if the other provider is confirmed ready. When both windows are exhausted, the weekly limit controls. Pass `--five-hour failover` or `--weekly wait` to change the policy for this continuation. An unknown window or an ambiguous launch holds for review. Re-running the same command in the same state directory resumes a recorded wait or returns the prior result.

The live CLI handles read-only text tasks with GPT-6.1 Terra and Muse Spark 1.3. Supply the last safe checkpoint to either command. Use `live-resume` with `--source-stopped` for a source the runner did not start. Pass `--watch-seconds <n>` to watch a quota wait with a known reset and recheck availability before resuming. The watch also checks a permitted fallback while it is unavailable. Existing Orca bot chats and automations do not invoke these commands.

The runner saves the task, checkpoint, routing policy, and source dispatch in its private ledger before checking quota. Use `python3 -B -m delivery_control --state "$state_dir" live-continue` to resume it in a fresh process, with optional `--watch-seconds <n>`. Supply the original inputs once to continue an older ledger. Keep credentials and other secrets out of the task and checkpoint files.

For a supervised task on this Mac, use `live-orca-check --dispatch <id> --from-provider muse` to verify the exact source exited and its resources were released. Then use `--orca-dispatch <id>` in place of `--source-stopped`. The runner rechecks exit and task history before launching. Supply the diagnosed reason and last safe checkpoint. The result is an isolated continuation. Orca task ownership stays with the orchestration runtime.

Orca also provides a manual same-task retry through `orchestration worker-start --retry-of`. It uses the original task specification, so a task intended for this route needs a checkpoint reference in its original specification. The CLI verifies worker exit, but the retained Muse worker archive must also establish the failure reason before that retry can be automated. An automation `--precheck` can skip scheduled runs. It provides no checkpoint or replay, and Run Now bypasses it.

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
