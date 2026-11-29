# Named failover presets and session assignments

## Scope

This change implements **actual per-session preset enforcement in the local fixture controller**, not native Orca session binding. The logical session is an existing controller task (goal, slice, role, assignee and worktree) in a particular persistent ledger. Its identity survives provider/context replacement. No live Orca chat IDs are invented.

The storage-only sidebar is intentionally not an executor. UI changes are local drafts until exported and explicitly applied to the fixture ledger. Fixture verification requires a matching controller receipt imported back into the sidebar. A live-applied state is never shown.

## Try the supported path

Use a fresh private state directory and run from the source checkout. The following are local fixture commands; they do not call a real provider or external system. On the owner's Mac, use `rtk` for shell commands. Replace the path placeholder with a fresh disposable directory.

```sh
rtk proxy python3 -B ui/build.py
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" prepare-demo
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" status --json
```

1. Open the generated panel in the approved local preview or existing development installation.
2. Import the returned status in Overview. In Failover → Presets, name and create a preset from the current draft, configure the ordered model lists and save immutable versions.
3. In Failover → Sessions, select an actual unstarted session listed by the imported ledger, choose the intended preset, save the assignment, and copy/export its JSON to a local file. Repeat with another session and another preset. The selected policy is not yet applied to execution merely by saving a panel mapping.
4. Apply each exported assignment, then launch each exact fixture task. Use the task IDs from status, not the labels or invented IDs.

```sh
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" preset-apply "<assignment.json>"
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" status --json
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" fixture-launch --task "<exact fixture task ID>"
rtk proxy python3 -B -m delivery_control --state "<private fixture directory>" status --json
```

5. Import status again. Fixture configured indicates the durable binding exists. Fixture verified requires dispatch receipt evidence. Held indicates missing or inconsistent state. The panel always identifies this path as fixture, not live.

## Version and recovery contract

- A durable ledger UUID distinguishes workspaces/fixture databases. Assignment imports carry goal, item version, exact task, expected prior binding, preset identity, immutable version and policy contents. Updates are transactional and compare the previous pin.
- A preset version resolves to a distinct canonical policy revision and SHA-256 digest. All launches and recovery transitions read that exact policy rather than the global active policy. Requested and effective fixture receipt checks must match the pinned revision.
- Editing a preset saves a newer version. Existing bindings and running sessions retain their previous version. In this MVP, only tasks that have never dispatched may be reassigned. An already-dispatched task cannot switch preset through the panel; a different policy requires an explicit, authorized new task or a separately designed fenced migration. Release-task handoff carries the exact prior pin.
- A new assignment must use the current immutable version. An existing pinned older version is valid and continues to be used, rather than treated as stale. Invalid, missing, deleted/archived, mismatched or ambiguous bindings hold execution; no default fallback. There is no destructive deletion feature in this MVP.
- The v1-to-v2 ledger migration preserves existing started tasks' dispatch policy versions; existing unstarted tasks need an explicit binding. The original global draft and sidebar `delivery-control-draft-v1` storage key remain intact. New catalog storage uses `delivery-control-presets-v1`.
- The existing checkpoint, epoch, exact receipt, owner authorization, reconciliation and fencing guards still apply. The fixture proof is not a live security boundary. Back up the private ledger before migration; do not open a migrated ledger with the old controller expecting a downgrade.

## Live integration blocker and probe

Primary source pinned to the installed version reported by the owner:
- https://github.com/stablyai/orca/blob/v1.4.281/docs/reference/plugin-host-api.md
- https://orca.dev/docs/cli/orchestration (public experimental supervised orchestration interface; confirm actual installed help).

In the tagged host contract, `agents.list` requires `agent:read`; session history requires additional worker/history capability. The current `orca-plugin.json` only requests `storage:own`. The documented `agent.launch` and `agent.resume` do not accept model/effort overrides. Terminal launch hooks are not a complete interception mechanism for restored sessions or native chats. The supervised orchestration CLI documents model/effort overrides for dispatched workers and effective launch receipts, but this does not prove arbitrary existing native chats can be assigned and resumed through it.

The existing opt-in isolated Muse/Codex text-task runner is unchanged. It is not the new preset controller, and cannot be counted as live preset application. No new plugin capabilities, worker process, provider calls, native chat reset, model switch, live bot configuration or automation were enabled.

On the Mac, read owner rules and inspect the actual checkout first. Read-only discovery:

```sh
rtk proxy orca status --json
rtk proxy orca plugin --help
rtk proxy orca orchestration worker-start --help
rtk proxy orca orchestration worker-show --help
rtk proxy orca orchestration worker-stop --help
rtk proxy orca skills get orchestration --full
```

Check the installed SDK/type-generation help and actual contract. Do not grant new capabilities, launch a real provider session, or change runtime configuration without owner approval. A supported live adapter must establish exact native host/workspace/session or run/task/dispatch identity, authenticated binding changes, observable model/effort/policy selection at launch and replacement, and an exact receipt. It must prove that old agents cannot auto-resume after replacement, and that checkpoint recovery/fencing preserves the assignment. Only after these tests can a live-applied badge be implemented. If an existing native chat cannot be bound through supported APIs, report that explicitly; supervised tasks may be a separate future supported scope.

### Supervised handoff trial

`supervised-prepare` creates an owner-only brief for a disposable local Orca run. It requires an assigned worker preset with Muse Spark 1.3 followed by Terra 6.1 and fallback enabled. The brief fixes the preset fingerprint, expected provider launch options and checkpoint path before task creation. Use a new trial directory inside the disposable worktree. Preparation does not call Orca or start an agent.

```sh
rtk proxy python3 -B -m delivery_control --state "$fixture_state" supervised-prepare \
  --task "$fixture_task" --trial "$trial_directory" --worktree "$worktree" --run "$orca_run"
```

For an approved trial, create exactly one task in that run using the generated `task-spec.txt`. Start Muse on that task with the exact `path:` worktree selector and prepared model and effort. Run `supervised-check` while Muse is still active. `checkpoint_observed` requires an exact model/effort receipt and a worker note acknowledging the bytes of the synthetic checkpoint.

```sh
rtk proxy python3 -B -m delivery_control supervised-check \
  --trial "$trial_directory" --run "$orca_run" --source "$muse_dispatch"
```

After the separately approved stop, repeat the check with `--retry-reason safe_boundary` for the controlled trial. `retry_ready` requires the exact failed task, an exited and released source, no other attempt, and confirmed Codex readiness. For a diagnosed quota denial use `--retry-reason quota_denied`. The trial waits on a five-hour limit, allows weekly failover after Codex reports ready, and holds for missing quota evidence. This check reports readiness only.

Pass `--five-hour failover` to `supervised-prepare` to permit a confirmed five-hour limit to trigger failover for a new trial. The choice is part of the immutable task brief. An unknown quota window still holds, and Codex must report ready before either quota limit can trigger a replacement.

For the approved Codex launch, use the original task, `--retry-of` with the Muse dispatch, the same worktree selector, and the prepared Codex model and effort. Capture the durable launch request ID. Repeat `supervised-check` with `--replacement "$codex_dispatch"` while Codex is active. `handoff_observed` requires exactly the original and replacement attempts, the same pinned brief, and separate acknowledgments of the same checkpoint hash. Check that the source remains fenced during the restore interval. Verify the recorded launch through `request-show`, and after an approved replay with the same request ID, repeat `supervised-check` to confirm there are still exactly two attempts. A missing receipt cannot establish that the original request had no effect.

These commands prepare and inspect evidence. Orca mutations and durable request replay are explicit operator actions. The trial does not change the sidebar's fixture labels or apply a preset to any bot or existing chat.

### Deferred live verification

The owner deferred the end-to-end Muse → Codex trial. Preset assignment, checkpoint handoff, and quota routing are verified locally with fixture receipts. On this Mac, Orca 1.4.281 recorded exactly one Muse Spark 1.3 launch at High under preset version 1. The launch request completed, then Muse reported a usage limit before writing a checkpoint. The account tracker could not identify the quota window.

The approved stop request also completed. Orca observed the exact Muse worker exit and revoked its dispatch capability. The worker terminal disappeared from the inventory, while Orca's resource record still showed one retained terminal resource. The task had one attempt, and Codex never started.

Resume later with an approved disposable trial when Muse can save a checkpoint. Verify resource release and automatic-resume fencing, then check that Codex reads the same checkpoint under the same pinned preset and that replaying the launch request creates no duplicate. Use `--five-hour failover` if the owner wants to allow a confirmed five-hour limit to trigger a switch in that trial. Keep native preset status unverified until those receipts are captured.

## Tests and local gate

```sh
rtk proxy python3 -B ui/build.py
rtk proxy python3 -B -m unittest discover -s tests
rtk proxy orca plugin validate . --json
rtk proxy node tests/browser.mjs
```

Use the repository's existing browser dependencies and do not install new packages without approval. Optional rendered fixture harness (requires already-installed Python Playwright and Chromium): `rtk proxy python3 -B tests/browser_presets_mock.py`. See evidence/VERIFICATION.md in the delivery archive for sandbox results and limitations.
