# Delivery Control for Orca

Delivery Control has two tabs. **Sessions** lists real Orca sessions on the local execution host. **Presets** holds reusable, ordered routes. Each session pins an immutable preset revision. A preset can contain a single primary agent or any number of fallback stages.

## Assign a preset

1. In **Presets**, choose **New preset**. Select a stage to edit its installed Orca profile, role, and failure conditions. Add and reorder fallback layers, then save. Stages inherit the preset’s failure defaults unless you set an override.
2. In **Sessions**, select an Orca session. The primary agent must match that session. Choose the preset and apply its revision.
3. Editing creates a new revision. To apply it, select it on the session. The current stage must keep its identity and position. Select a different preset if you intend to start a new route with the current agent as primary.
4. Archiving removes a preset from new assignments. Its saved revisions remain available to existing bindings.

## Manual context handoff

Orca 1.4.282 exposes its transcript-derived **Hand off to agent** action in the terminal UI. Its public plugin API and CLI expose no way to invoke that action or retrieve a delivery receipt. Automatic failover stays disabled. This release guides and reconciles a manual terminal handoff. Native chat and paired-host handoffs are unverified.

1. Open a session with a pinned preset, a supported next stage, and an Orca status of **done**. Verify that an eligible terminal failure left work unfinished and that the source and its supervised work have stopped writing.
2. Open **Handoff to next**, select the failure you verified, and choose **Prepare native handoff**. Delivery Control checks the pinned stage’s failure conditions and records the target and the existing sessions in that workspace.
3. In the source terminal header or context menu, choose Orca’s **Hand off to agent** and select the recorded agent. Keep the original history and leave the source stopped.
4. Refresh sessions. Select the newly discovered successor and verify it received the unfinished objective and is the only writer. Confirm the handoff. Delivery Control moves the original route and revision to the successor at the selected stage.
5. A missing or ambiguous successor keeps the transfer pending across restart. If you never started the action and Orca shows no possible successor, cancel the preparation explicitly.

The installed CLI reports agent IDs and session state. Model, effort, and authenticated destination availability are unknown on this build. Orca applies its own settings to the manual handoff. Agent status events can record correlated terminal outcomes when identity and timing match. The public event omits provider error classes and turn IDs, so these observations cannot trigger failover. See the [acceptance evidence and upstream request](docs/VNEXT-ACCEPTANCE.md).

## Develop locally

On the Orca host, stage the allowlisted package into a new folder:

```sh
rtk proxy python3 -B ui/build.py --package .artifacts/delivery-control
rtk proxy orca plugin validate .artifacts/delivery-control --json
rtk proxy orca plugin check .artifacts/delivery-control --json
```

The package requests a trusted Node worker with private plugin storage, workspace reads and agent status reads. It invokes only the installed local Orca CLI’s discovery commands. Use the same plugin key when upgrading so Orca retains its old storage. Back up the existing storage first. On first worker access, legacy user presets appear as inactive drafts requiring a primary agent. The original keys and history remain archived. No default preset or active assignment is created.

```sh
rtk proxy node --test tests/vnext.mjs
rtk proxy env DELIVERY_LIVE_READ=1 node --test tests/vnext.mjs
rtk proxy orca plugin test . --json
rtk proxy python3 -B -m unittest discover -s tests
```

The Orca component test drives the native panel and the routing engine with disposable state. The live-read test obtains session identities through Orca and writes its test bindings to isolated memory.

## Standalone controller

The Python CLI and existing ledgers remain available for independent workflows. The Orca plugin package contains only the panel and routing worker. See the [standalone controller workflow](docs/workflow.md) and [ledger presets guide](docs/03-SESSION-PRESETS.md).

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
