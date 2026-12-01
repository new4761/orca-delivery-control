# Delivery Control workflow

This is the starting point for a fresh AI session using the local Delivery Control package. The first run reads a prepared fixture that is waiting on CI with a saved worker checkpoint. The same read-only command works with another fixture goal when the owner supplies its state directory and goal ID.

## Open the Orca workflow

In Orca, open **State Machine → Workflows** and choose **Import document**. Paste the contents of [long-running-task.state-machine.json](long-running-task.state-machine.json) and select **Import**. Open **Delivery Control · Long-running task** under **Saved workflows**.

The graph covers goal intake, one slice at a time, delivery gates, and fresh-context handoff after four hours or an earlier harness deadline. Select a state to read its next action. An operator follows the saved graph manually. To resume with a fresh AI, give it this guide, the exact ledger directory, and the goal ID.

## Open the prepared handoff

Use the directory containing this package's [README](../README.md) as the working directory. Run:

```sh
fixture_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-handoff.XXXXXX")
python3 -B -m delivery_control --state "$fixture_dir" demo --overview
python3 -B -m delivery_control --state "$fixture_dir" handoff --goal fixture-pos-101
```

The handoff should show goal `fixture-pos-101`, active policy revision 1, the CI wait for PR #101 at `head-b`, and worker checkpoint `slice-101:worker:2:checkpoint:1`. The next action is to wait for CI evidence for that exact PR and head. The checkpoint remains held. This fixture has no external CI job, so use the separate full rehearsal below to exercise completion.

For another fixture, substitute the exact state directory and goal ID supplied by the owner. The command rejects a mismatched goal and reads the existing ledger. Add `--json` for structured output. The same directory can be checked with `status --json` and `history`.

## Continue the workflow

1. Read the [delivery and recovery contract](02-DELIVERY-CONTRACT.md) for phase gates, exact approvals, and the checkpoint protocol. Use the handoff for current goal scope, completion criteria, phase, wait, worktree, branch, authority epoch, and evidence IDs.
2. Follow the handoff's recorded condition. Reconcile an unresolved action or executor from its original receipt before overlapping work. Preserve an owner wait or an exact CI/release gate until the matching evidence arrives. A held continuation requires a fenced prior executor and verified context before anyone claims it.
3. Use the phase gates in order. The intended path is goal acceptance → authorized slice → implementation → PR verification → merge → deployment → release verification → goal evaluation. An owner approval applies to one exact action and current target. A completed or cancelled goal closes new execution. Outstanding receipts can still require reconciliation.
4. At the next handoff, give the incoming AI this guide, the exact ledger directory, and the goal ID. Record changes, checks, and any owner decision still needed. Generate the handoff again from the ledger so the next session starts from the current recorded wait and checkpoint.

## Run the full rehearsal

Create a fresh private state directory for the completed scenario.

```sh
rehearsal_dir=$(mktemp -d "${TMPDIR:-/tmp}/delivery-rehearsal.XXXXXX")
python3 -B -m delivery_control --state "$rehearsal_dir" demo
python3 -B -m delivery_control --state "$rehearsal_dir" handoff --goal fixture-pos-101
```

Expected result is `COMPLETED` with two context rotations, one merge, one deploy, and one reconciliation, all simulated. The terminal handoff should say to stop. Open `panel/index.html?controller` as a local file in a browser. Paste the output of `status --json` from the same ledger into **Overview → Import status**.

## Local and native scope

The local Python controller and this guide are the fixture workflow entry point. The Orca sidebar exposes read-only status, policy editing, and fixture routing. The repository also has an opt-in [live CLI for isolated text tasks](../README.md#resume-an-isolated-task-with-live-providers). Bot Home Chats and issue-hook automation use their own execution and delivery gates.
