# Orca Delivery Control

Delivery Control opens on **Providers**. Search by provider or agent, or filter by health. Each provider shows its native account, launch surfaces, usage windows and model catalog in its details. **Legacy data** opens the earlier registry and migration tools. **Presets** saves ordered native stages and dedicated instructions as immutable revisions. Switch individual stages on or off, or select **Use primary only** to keep one model enabled. Open **Workflows** (also available from **Presets → Role workflows**) to choose presets by name for a single agent or a leader and worker. Save a preset once to update every workflow that uses it. Runs already assigned retain their original configuration. **Workers** shows explicitly enrolled local Bot tasks from the Python supervisor and SQLite ledger. Ordinary unenrolled chats and terminals run independently.

The resident uses the existing Python Bot supervisor as its only execution authority. See the [0.9.1 verification results and authority requirements](RUNTIME-0.9.1.md).

## Install the sidebar

Use Orca 1.4.281 or later. Install the sidebar with:

```sh
orca plugin install new4761/orca-delivery-control@v0.10.0 --json
```

For an existing local checkout, run `orca plugin install "$PWD"` from the repository root. Orca displays the requested access and provides the approval command. The trusted worker calls the local Orca CLI to read quota and tasks and to start the selected worker. The plugin stores its failover setting and attempt records on the Mac where you enable it.

## Earlier sidebar versions — first dispatch under Tasks

1. Open **Delivery Control → Tasks → Worker rules**. Edit the default preset or use **New preset** to name a copy. Select the trigger, enable your worker providers, choose their models and set their priority. **Save rules** makes the preset active for future tasks. Saving alone starts no work.
2. Under **Tasks**, open **Dispatch**, select a run and a ready unassigned task, and enter its registered worktree path. Put task instructions and any checkpoint in the Orca task.
3. **Enable automatic failover** pins the saved revision to that task and checks the trigger every minute while Orca is open. **Start worker now** skips the trigger and immediately checks the saved worker order and quota.
4. Use **Refresh status** for the receipt, **Pause failover** to pause an armed task, and **Task history** to see worker activity. To change an armed task’s rules, save the new preset and enable it again for that task.

The default preset waits for fresh readings that show both Claude and Codex are exhausted and then selects Muse Spark 1.3. Other triggers can wait for one provider or run when the selected task is ready. Orca chooses the first enabled worker with reported capacity. The optional Muse probe permits a single attempt when its reading is missing. A known Muse cooldown or tracker outage still holds the relevant launch.

If Orca returns a ready dispatch receipt but its details are temporarily unavailable, **Refresh status** checks that same dispatch again. If the receipt is missing or the launch outcome is unknown, check the task in Orca before proceeding.

This setting applies to a ready task's first dispatch on the current Mac. Home Chats and tasks with a prior dispatch use Orca's own handoff and retry procedures.

If you need a new task, create a run using `orca orchestration run-create --objective "Your goal"`. Use the returned run ID with `orca orchestration task-create --run "$orca_run" --spec-file task.md`, then use the returned task ID with `orca orchestration task-update --run "$orca_run" --id "$orca_task" --status ready`. Select **Refresh status** to load the run and task.

## Supervise a selected Bot worker

The Python supervisor can transfer an enrolled, checkpointed Codex worker to native Muse Code on the same Bot item, run, task and worktree. On Orca 1.4.284 the owning Bot chat supplied the coordinator authority. The resident plugin could monitor with its panel closed. Its own process lacked authority to perform the transfer. The isolated trial, quota observations and remaining gates are in [the 0.9.1 release notes](RUNTIME-0.9.1.md).

1. Generate the task spec from the controller package that will be available to both workers. Use `supervised-spec --objective-file objective.txt --instructions-file instructions.txt --checkpoint-directory "$checkpoint_dir"`. Save the exact output, including its final byte. Start the item-linked native source with that spec in the owning Bot chat.
2. Use a private directory (`0700`) with an `enrollment.json` (`0600`). For a Bot enrollment use schema `2`. The task entry contains `bot`, `item`, `run`, `task`, `source_dispatch`, `worktree_id`, `worktree`, `checkpoint_directory`, `objective`, `instructions`, `spec_sha256`, `preset`, `preset_revision` and ordered `profiles`. Copy the IDs from Orca receipts. Use the SHA-256 of the generated spec and the exact objective and instruction texts. The optional `poll_seconds` defaults to 60.
3. Each profile has `id`, `agent`, `model`, `effort` and `group`. The tested pair was `codex / gpt-6.1-terra / high / local/codex/default/base` followed by `muse / muse-wonder-1.0 / high / local/muse/system/subscription`. Orca chooses the native surface and uses its normal approvals. The supervisor checks both requested and effective model settings, and rejects extra launch settings.
4. Inspect from the package directory with `rtk proxy python3 -B -m delivery_control supervised-serve --bot-only --enrollment "$dir/enrollment.json" --once --report`. To authorize one reconcile pass from the owning chat, add `--state "$dir/ledger"` **before** `supervised-serve` and `--apply` after it. Keep the enrollment, ledger and checkpoints together across passes. A missing or ambiguous receipt leaves the intent pending for readback.

In the current package, the resident worker looks for explicit Bot enrollment under `plugins-data/local.delivery-control/bot-supervised/` in its pinned Orca data directory. Keep the enrollment, checkpoints and ledger together. The supervisor checks the exact native task and coordinator before making a change.

## Enroll a supervised task in the local controller

The local controller uses the native Orca task and worker ledger. The first supported health check covers the default local Codex subscription, GPT-6.1 Terra and high reasoning effort in the base quota bucket. Unknown profiles remain ineligible. See the [verification results](RUNTIME-0.9.1.md) before using live dispatch.

1. Pick a disposable, registered local Git worktree. Create a private checkpoint directory outside the worktree and a dedicated plain shell in the worktree titled **Delivery Control Coordinator**. Use that shell to create the Orca run and task. Leave the shell available to act as the task's coordinator.
2. From this checkout, run `rtk proxy python3 -B -m delivery_control supervised-spec --objective-file objective.txt --checkpoint-directory "$checkpoint_dir"` and save the output as the exact input to Orca `task-create --spec-file`. Set the task to `ready`. The objective in the enrollment must match the objective file.
3. Save the enrollment as owner-only JSON (mode `0600`). Use the exact Orca worktree ID and the coordinator shell's `tabId` and `leafId` from `orca terminal list`. Order the profiles by priority. The group names have the form `local/<agent>/<account>/<quota-group>`.

```json
{
  "schema": 1,
  "tasks": [
    {
      "task": "<Orca task ID>",
      "run": "<Orca run ID>",
      "worktree_id": "<Orca worktree ID>",
      "worktree": "/absolute/path/to/worktree",
      "checkpoint_directory": "/absolute/private/path/to/checkpoints",
      "objective": "<exact objective from the file>",
      "preset": "Local supervised pilot",
      "coordinator": {"tab_id": "<tabId>", "leaf_id": "<leafId>"},
      "poll_seconds": 60,
      "cooldown_seconds": 120,
      "profiles": [
        {"id": "terra", "agent": "codex", "model": "gpt-6.1-terra", "effort": "high", "group": "local/codex/default/base"}
      ]
    }
  ]
}
```

From the checkout run `rtk proxy python3 -B -m delivery_control supervised-serve --enrollment enrollment.json` to verify native identity without dispatching. After approving the trial's native starts and stops, run the same command with `--apply` and supply `--state <private-ledger-directory>` before `supervised-serve`. Run it as a dedicated process. Use the same enrollment and ledger across restarts. Refrain from independently launching or stopping the same task. If an effect remains unverified, inspect the native task and worker history before authorizing any recovery.

### Run the controller through the Orca plugin

Build the 0.6.3 package from the existing 0.6.2 plugin folder. Pin the package to the intended Orca data directory so it can start from the desktop.

```sh
rtk proxy python3 -B ui/build_supervised_plugin.py \
  --base "$vnext_plugin" --profile "$orca_data_directory" --output "$package"
rtk proxy orca plugin validate "$package" --json
```

After the owner approves loading this package, use Orca's `plugin dev load`. For enrolled tasks, prepare the exact spec using `supervised-spec` **from the package directory**. The spec records where the worker's checkpoint command lives. Until you have authorization for native starts and stops, leave enrollment outside the plugin's watched directory.

To activate approved enrolled tasks, place the owner-only `enrollment.json` in `plugins-data/local.delivery-control/supervised/` inside the pinned Orca data directory. Make the `supervised` directory mode `0700` and the file mode `0600`. The resident worker runs one controller pass at a time and preserves its ledger in the same directory. Use either the resident worker or the standalone supervisor for a task. Remove the enrollment file from the watched directory to prevent new passes. An in-flight operation still needs reconciliation.

Query current status with `rtk proxy orca plugin dev request local.delivery-control supervisor.read --json`. The reproducible zero-turn test is `rtk proxy python3 -B tests/smoke_supervised_plugin.py "$package"`. It uses a temporary Orca profile and checks background operation before the first request, restart, and the absence of worker dispatches.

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

The handoff reads a fixture waiting for CI with a saved worker checkpoint. Open the local file `panel/index.html?controller` in a browser and use **Overview → Import status** to inspect the same state in the controller rehearsal. To run the full rehearsal, use a fresh state directory and run `demo` without `--overview`. The fixture watchdog detects quota exhaustion, verifies the old executor stopped, and resumes the same task from its checkpoint with the next eligible model. It retries routing when a later poll confirms availability.

Orca supports handoff messages between bots. It also supports replacing a supervised worker on the same orchestration task with `worker-stop` and `worker-start --retry-of`. The Python watchdog used in this section runs against the rehearsal fixture.

To onboard another AI, give it the checkout location, ledger directory, and exact goal ID with this prompt:

> Read `docs/workflow.md` from the checkout. Run `python3 -B -m delivery_control --state "<ledger directory>" handoff --goal "<goal ID>"`. Report the recorded wait, the checkpoint, and the next action. Keep the recorded delivery gates in place.

## Named failover presets and fixture sessions

In the browser controller rehearsal at `panel/index.html?controller`, under **Failover → Presets**, create named policies and save immutable versions. In **Failover → Sessions**, assign a version to a task from an imported controller status. Use `preset-apply` to apply the assignment. The fixture controller enforces the assigned version for dispatch and recovery. Assign a version before starting a task.

### Run with one worker

Enable **Use one worker when leaders run out of quota** in the preset assigned to the worker session. The fixture watchdog first tries the leader's ordered models. Once every enabled leader is confirmed exhausted and any prior leader is verified stopped, it can start or resume the highest-priority eligible worker on the same task. A quota reading for the same host, account and model or bucket must show that the worker is ready. Unknown quota, unverified stops and delivery waits hold execution. The worker keeps its existing task and authority. A leader can rejoin through the usual checkpoint and inbox recovery when capacity returns.

To start a fixture with no leader, use `prepare-demo --single-worker` in a fresh state directory. Assign a preset to `preset-demo-slice:worker`, apply the assignment, then run `fixture-launch --task preset-demo-slice:worker` with that same `--state`. The session list and Overview show one worker.

On either Mac, use [`live-start --provider muse --single-worker`](#resume-an-isolated-task-with-live-providers) for a standalone read-only task when Codex and Claude are unavailable. The runner checks Muse quota on that Mac and keeps the task pinned to Muse across `live-continue`. The preset switch above runs in the fixture controller. Automatic Home Chat handoff still requires a live adapter.

See the session presets guide for the full controller rehearsal and the supervised retry procedure. [Session presets](docs/03-SESSION-PRESETS.md)

## Resume an isolated task with live providers

The standalone live runner needs Python 3.9 or later and the signed-in Codex and Muse CLIs on the Mac where it runs. Use Muse Code 1.4.13 or later. Only the optional Orca worker exit checks below require Orca.

```sh
git clone https://github.com/new4761/orca-delivery-control.git
cd orca-delivery-control
python3 -B -m delivery_control --help
```

Read the current subscription windows with `python3 -B -m delivery_control live-quota`. The runner checks included Codex capacity and verifies the target model and reasoning effort through its local app server. It reads Muse allowance with `muse usage --json`. If Meta returns no usage, the runner reports `server_sent_no_usage` and the quota is unknown. When a signed-in Claude Code CLI is available, the command also displays the five-hour session and all-model weekly usage it can read from the native `/usage` command. Claude's usage is informational. An isolated Muse session can also return usage alongside a typed turn failure. The runner uses that usage to classify a denial only if an exhausted window matches the reset reported by Muse.

For a new task that has no other executor, put the task and starting context in two small text files and create a private state directory. The runner checks quota before launching. If either provider reports context exhaustion, the runner checks the other provider’s capacity and resumes the same saved checkpoint there when it is ready. Each provider gets at most one attempt for a context overflow.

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

## Versioned workflow routing

The primary Delivery Control panel supports versioned routing presets and single-agent or leader-plus-worker workflow assignments. For disposable execution, add a Fixture provider, account and deployment, set a quota observation, and assign the exact workflow revision to a fixture session. Sessions and History show the requested and effective model, routing decisions and checkpoint recovery. The supplied default model names are aliases pending native verification.

Open **Delivery Control → Tasks** for supervised dispatch, worker rules, provider usage and task history. The session controller executes only fixtures. Native session binding and checkpoint transfer remain gated.

## Build and verify

```sh
python3 -B ui/build.py
python3 -B -m unittest discover -s tests -v
node --test tests/quota.mjs tests/routing.mjs tests/session-routing.mjs
orca plugin validate .
```

For the browser suite, install Playwright and Chromium using Node and npm:

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
node tests/browser.mjs
node tests/session-browser.mjs
```

Set `DELIVERY_PLAYWRIGHT` to an existing Playwright module path or `DELIVERY_CHROME` to a compatible browser executable if needed. Browser test screenshots are written to `.artifacts/screenshots/`. See the [delivery and recovery contract](docs/02-DELIVERY-CONTRACT.md) for the state model.
