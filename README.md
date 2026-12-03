# Orca Delivery Control

Orca sidebar for provider health, routing presets, workflows and supervised failover of enrolled Orca workers. A Python controller in the same package performs native supervision with a local SQLite ledger and runs the fixture rehearsals.

## Release 0.11.0

What the packaged plugin does in this release:

| Surface | Status in 0.11.0 |
| --- | --- |
| Gateway sidebar (Providers, Presets, Workflows, Workers) | Packaged. Presets and workflows are versioned configuration; saving them starts no work. |
| Resident supervisor for enrolled tasks | Packaged. The trusted worker runs the Python supervisor for `bot-supervised/` and `supervised/` enrollments (see [Run the controller through the Orca plugin](#run-the-controller-through-the-orca-plugin)). |
| Pre-launch failover hook | Packaged. `agent.launch.before` can rewrite a launch to a healthy fallback from the saved preset. |
| Sessions | Configuration only. The packaged worker registers no fixture or native session execution. |
| Tasks first dispatch (Worker rules) | Library and rehearsal only. The packaged worker does not register its `route.*` handlers. |
| Fixture lab (Sessions, Tasks, recovery) | Browser rehearsal with the fixture controller only. |
| 0.6.3 supervised pilot builder | Historical development build; see below. |

Manifest: entry point `worker/quota.mjs`, execution `trusted-worker`, Orca 1.4.281 or later. Requested grants: `storage:own` and `agent:read`, the `agent.status.changed` event, the `agent.launch.before` hook, one panel and one status bar item. The trusted worker also runs the local Orca CLI and `python3` from the installed package.

## Install the sidebar

Install the exact release tag. A tag pin stays fixed until you choose to upgrade:

```sh
orca plugin install new4761/orca-delivery-control@v0.11.0 --json
```

Orca displays the requested access and provides the approval command. Review the grants above before approving. Branches (`main`, `master`) are development lines, not install targets. To upgrade an existing install, read the release notes and grants for the new tag, then run the install command with that tag. For a local checkout, run `orca plugin install "$PWD"` from the repository root.

## Start one worker when leaders are out of quota

> Library and rehearsal only in 0.11.0. The packaged worker does not register the `route.*` handlers this flow uses, so it is not available from the installed sidebar. The fixture lab exercises it in the browser rehearsal.

1. Open **Delivery Control → Tasks → Worker rules**. Edit the default preset or use **New preset** to name a copy. Select the trigger, enable your worker providers, choose their models and set their priority. **Save rules** makes the preset active for future tasks. Saving alone starts no work.
2. Under **Tasks**, open **Dispatch**, select a run and a ready unassigned task, and enter its registered worktree path. Put task instructions and any checkpoint in the Orca task.
3. **Enable automatic failover** pins the saved revision to that task and checks the trigger every minute while Orca is open. **Start worker now** skips the trigger and immediately checks the saved worker order and quota.
4. Use **Refresh status** for the receipt, **Pause failover** to pause an armed task, and **Task history** to see worker activity. To change an armed task’s rules, save the new preset and enable it again for that task.

The default preset waits for fresh readings that show both Claude and Codex are exhausted and then selects Muse Spark 1.3. Other triggers can wait for one provider or run when the selected task is ready. A worker qualifies only with complete, scoped allowance evidence: fresh five-hour and weekly windows, both under their limits with a future reset, read for the host system-default account an Orca launch uses. Partial, stale, error, managed-account or remote-runtime readings hold. The Muse probe is off by default. When enabled, it allows one attempt per 15 minutes only when Orca reports a fresh Muse row with no usage windows; a preset saved before 0.11.0 must be saved again before it can probe. A known Muse cooldown or tracker outage still holds the relevant launch.

If Orca returns a ready dispatch receipt but its details are temporarily unavailable, **Refresh status** checks that same dispatch again. If the receipt is missing or the launch outcome is unknown, check the task in Orca before proceeding.

This setting applies to a ready task's first dispatch on the current Mac. Home Chats and tasks with a prior dispatch use Orca's own handoff and retry procedures.

If you need a new task, create a run using `orca orchestration run-create --objective "Your goal"`. Use the returned run ID with `orca orchestration task-create --run "$orca_run" --spec-file task.md`, then use the returned task ID with `orca orchestration task-update --run "$orca_run" --id "$orca_task" --status ready`. Select **Refresh status** to load the run and task.

## Enroll a supervised task in the local controller

The local controller uses the native Orca task and worker ledger. The first supported health check covers the default local Codex subscription, GPT-6.1 Terra and high reasoning effort in the base quota bucket. Unknown profiles remain ineligible. See the [acceptance status](EVIDENCE.md) before using live dispatch.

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

Each worktree may be enrolled for one task. The supervisor claims the worktree with an owner-only marker, `delivery-control-writer.json`, in that worktree's Git directory before it inspects or changes the task. Every ledger on the Mac (standalone, resident Bot and resident supervised) honours the same marker, and it is released only after the owning ledger records native completion. A second task on the same worktree is held with reason `worktree_reserved_by_other_writer`, or `worktree_enrolled_twice` when one enrollment lists it twice; a task the ledger has recorded as completed no longer counts. If the Git directory or the marker cannot be read, the task is held with `worktree_reservation_unverified`. To release a marker whose task you have retired by hand, confirm in Orca that no dispatch is live and delete the file.

From the checkout run `rtk proxy python3 -B -m delivery_control supervised-serve --enrollment enrollment.json` to verify native identity without dispatching. After approving the trial's native starts and stops, run the same command with `--apply` and supply `--state <private-ledger-directory>` before `supervised-serve`. Run it as a dedicated process. Use the same enrollment and ledger across restarts. Refrain from independently launching or stopping the same task. If an effect remains unverified, inspect the native task and worker history before authorizing any recovery.

Every start or stop intent is journaled before the effect with a local operation ID, the host and a fingerprint of the exact arguments, plus Orca's request ID and receipt when Orca returns them. A lost reply is adopted by native readback; nothing is re-sent. An Orca refusal shows as `failed` / `native_refused`. To review a held intent, run `rtk proxy python3 -B -m delivery_control --state <ledger> supervised-resolve --enrollment enrollment.json --task <task>`; it prints the intent and a fresh native readback without any effect. Add `--clear` to drop the intent only when the readback proves Orca still shows the pre-intent ownership and no receipt names a dispatch.

### Run the controller through the Orca plugin

The installed 0.11.0 package runs the resident supervisor itself; no separate build is needed. For enrolled tasks, prepare the exact spec using `supervised-spec` **from the installed package directory**. The spec records where the worker's checkpoint command lives. Until you have authorization for native starts and stops, leave enrollment outside the plugin's watched directories.

Historical: `ui/build_supervised_plugin.py` produced the 0.6.3 supervised pilot from a 0.6.2 plugin folder (`worker/index.mjs` and `ui/panel.tsx`). That base is not published in this repository or any release tag, so the pilot cannot be rebuilt from a clean checkout. It is kept for reference only; use the 0.11.0 package instead.

To activate approved enrolled tasks, place the owner-only `enrollment.json` in `plugins-data/local.delivery-control/supervised/` (or `bot-supervised/` for Bot enrollments) inside the Orca data directory. Make the `supervised` directory mode `0700` and the file mode `0600`. The resident worker runs one controller pass at a time and preserves its ledger in the same directory. Use either the resident worker or the standalone supervisor for a task. Remove the enrollment file from the watched directory to prevent new passes. An in-flight operation still needs reconciliation.

Query current status with `rtk proxy orca plugin dev request local.delivery-control supervisor.read --json`. The zero-turn smoke harness, `rtk proxy python3 -B tests/smoke_supervised_plugin.py "$package"`, targets the historical 0.6.3 package layout. It uses a temporary Orca profile and checks background operation before the first request, restart, and the absence of worker dispatches.

## Sync Delivery Control and the State Machine workflow

On each Mac, use Orca 1.4.281 or later with the **State Machine** plugin enabled. Use the same Git commit for the Delivery Control sidebar and the workflow document. The repository carries the panel and workflow template. Plugin drafts, local ledgers, and bot settings live on each Mac.

1. For a first install, run the install command above. For an existing GitHub install, run:

   ```sh
   orca plugin update new4761.delivery-control --json
   ```

   If Orca asks for approval, review the requested access and use the approval command it provides. A tag or commit pin stays fixed, so `update` does not move it to a newer release; install the new tag instead.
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

In the installed sidebar, the **Workers** tab shows enrolled workers and their supervision state, and **Providers** shows native quota readings. The session controller executes only fixtures, and only in the browser rehearsal. Native session binding and checkpoint transfer remain gated.

## Build and verify

Requires Python 3.9 or later and Node 22 or later. Rebuild the panel after any change under `ui/`, `worker/` or `delivery_control/`, then run the release gate:

```sh
python3 -B ui/build.py
scripts/verify.sh
```

`scripts/verify.sh` runs every Python suite (including the check that this README's install command, the manifest and a fresh panel build agree) and every Node fixture and native-mock suite in `tests/*.mjs`. It needs no Orca, provider accounts or network. Set `VERIFY_ORCA=1` to add `orca plugin validate . --json`. `tests/gateway-browser.mjs` and `tests/embedded-sidebar.mjs` are live desktop harnesses and are never run by the gate.

For the browser suites, install Playwright and Chromium using Node and npm, then run the gate with `--browser`:

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
scripts/verify.sh --browser
```

Set `DELIVERY_PLAYWRIGHT` to an existing Playwright module path or `DELIVERY_CHROME` to a compatible browser executable if needed. Browser test screenshots are written to `.artifacts/screenshots/`. See the [delivery and recovery contract](docs/02-DELIVERY-CONTRACT.md) for the state model.
