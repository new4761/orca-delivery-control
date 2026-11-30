# Real integration test report: Codex → Wonder failover

2026-11-30 · macOS arm64 · Orca 1.4.282 · Repo `orca-delivery-control`, branch `release/0.2.0`
Scope per pack: failover only. Recovery, reset and failback are **OUT OF SCOPE** (not failed tests). Wonder remains the active owner after takeover.

## What actually happened (manual vs automatic)

- The owner reported Codex had hit its usage limit. No structured Codex session
  failure event was available to correlate with a specific Codex session, so
  automatic detection is **NOT TESTED** (see F01/F03).
- The task arrived in a **manual native Orca handoff**: the owner gave the
  handoff pack (`START-HERE.md`, `UI-SPEC.md`, `FAILOVER-TEST.md`) to a native
  Orca Muse (Wonder) terminal session on this Mac, in this worktree. That is a
  real Orca-native session transfer of work to Wonder, performed manually. It is
  **not** automatic routing, and no simulated or fixture result is used as live
  evidence below.
- Automatic native handoff for general chats is **BLOCKED**: the installed
  Orca plugin SDK exposes no atomic cross-agent chat handoff (see
  [CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md): "Invoke advertised chat
  handoff programmatically — UNSUPPORTED"). Supervised `worker-stop` /
  `worker-start --retry-of` exists in source for enrolled orchestration tasks,
  but this chat session is not an enrolled supervised task.

## Native evidence (read-only, redacted)

- `orca agent list --json`: one `muse` agent, state `working`, kind
  `terminal`, session `286f0688-5858-4be4-9f1b-060059bfe82b`, repo
  `orca-delivery-control`, title "Users t1 Downloads delivery control" — this
  Wonder session. The only `working` Codex session (`8d681e21…`) belongs to a
  different repo (`pos_rust_flutter_47`); no Codex session owns this repo.
- `orca account list --json` rate limits (account identity redacted): Codex
  weekly window `usedPercent: 100`, status `ok`; Muse session 6% / weekly 2%
  observed by the local runner below.
- `python3 -B -m delivery_control live-quota`: Codex `status: failover`,
  reason `weekly`, weekly 100% used, source `codex_app_server`; Muse
  `status: ready` (five-hour 6%, weekly 2%), source `muse_cli`. This confirms
  the genuine exhausted-Codex / available-Wonder condition without burning
  quota or forcing another outage.
- `git status`: the pre-existing dirty tree on `release/0.2.0` (38 entries,
  Codex's unfinished work) was preserved untouched and continued, not restarted.

## Results

| ID | Check | Result | Evidence |
|---|---|---|---|
| F01 | Native failure | NOT TESTED | No typed Codex session failure event was observable. Quota state itself is verified natively (weekly 100%, `live-quota` → `failover/weekly`), but that is an account read, not a session-correlated limit event. |
| F02 | Effective preset | PASS (router level) | Named preset `Codex → Wonder` v1 (`terra-6_1` → `wonder-1_0`, recovery `stay`, preset instructions) plus workflow `codex-wonder` in `worker/routing-defaults.json`. New engine test proves instructions/recovery/stage notes pin with revision 1 after a revision-2 edit, and legacy routes without the new fields stay valid (`tests/session-routing.mjs`). Live session *binding* remains fixture-gated by `nativeBlocker`; this is configuration/router evidence, not a live session assignment. |
| F03 | Automatic decision | BLOCKED | No supported Orca API turns a native limit event into an automatic chat handoff (CAPABILITY-MATRIX: chat handoff UNSUPPORTED). A manual handoff cannot pass F03. |
| F04 | Native transfer | PASS (manual) | Manual native Orca handoff to Muse terminal session `286f0688…` in this worktree, confirmed by `orca agent list` (state `working`). Explicitly manual, not automatic. |
| F05 | Continuity | PASS | Wonder inherited the original task from the pack, the unfinished dirty tree (branch, uncommitted UI/worker work), and the applicable instructions (failover-only scope, stay-on-fallback, evidence rules). Continuation is observable in this session's work: UI implementation, tests and this report were produced from that inherited state. |
| F06 | Ownership | PASS | UI shows "Handoff pending" without claiming an owner until a confirmed receipt (`ui/sessions.js` session detail: configured route vs actual owner). Live: Wonder is the only working agent on `orca-delivery-control`; the sole working Codex session writes a different repo. No overlapping writers. |
| F07 | Deduplication | PASS (isolated, labelled) | Engine test "a simultaneous dispatch admits only one operation": two concurrent dispatches → one fulfilled, exactly one `launch intent` journal entry (`tests/session-routing.mjs`). Isolated engine proof, not a live duplicate-event replay. |
| F08 | Continue work | PASS | Wonder completed the outstanding UI work (below) and ran verification: 29 Node tests, 113 Python tests, both Playwright suites, `orca plugin validate` — all pass; 360/500 screenshots captured. |
| F09 | UI truthfulness | PASS | Overview derives Available/Limited/Unknown only from fresh observations and otherwise shows Unknown with "no paid probe" copy; Sessions distinguish configured vs actual owner; screenshots at 360/500 show no horizontal overflow and no page errors (`.artifacts/wonder-failover/`). Fixture harness only — panel shows `nativeBlocker` instead of invented live data. |

Recovery / failback: OUT OF SCOPE for this run (preset keeps `stay` policy
available for a future test).

## UI implementation (native Orca components)

Built in the existing Orca plugin panel (Orca theme variables `--orca-*`,
worker bridge `sessions.*`, plugin storage) — no invented APIs, no mock CSS
ported:

- **Navigation**: three primary tabs Overview / Sessions / Presets (Overview
  default); Tasks, Workflows, Providers & models and History remain reachable
  via the section select. Existing functionality and stored data preserved.
- **Overview**: provider health grouped by provider → account/quota pool with
  summary counts, then agent profiles (provider/harness kept separate; Pi
  noted as harness/ADE, not a provider), then recent routing activity. Health
  is Unknown without fresh evidence; no quota probing.
- **Sessions**: searchable list with real phase filters and counts, selected
  session detail showing assigned preset + pinned revision and source,
  configured route chips vs actual confirmed owner, pending vs confirmed
  handoff, preset/stage instructions, session event history, and the single
  capability limitation (`nativeBlocker`) when auto-handoff is unavailable.
- **Presets**: route chips, assignment counts, Edit/Duplicate, Archive
  disabled with reason while a workflow or session pin references the preset.
  Editor keeps immutable revisions; adds optional preset instructions,
  recovery policy (stay/manual/return-when-safe) and failure-edge copy
  (failure → next, success → finish, all unavailable → Pause). **Node editor
  is a separate subpage** per stage: agent profile, harness/provider, inherited
  model/effort, optional stage instructions, reorder/remove.
- **Data model**: `worker/registry.mjs` accepts optional preset
  `instructions` (≤2000 chars), `recovery` (`stay|manual|safe`) and per-stage
  `notes` (≤500 chars), stored on the immutable route revision so the pinned
  revision carries them across handoff. Legacy routes without these fields
  remain valid and are never auto-activated.

Files changed for this UI step: `ui/sessions.js`, `ui/sessions.css`,
`worker/registry.mjs`, `worker/routing-defaults.json`,
`tests/session-routing.mjs`, rebuilt `panel/index.html`
(`python3 -B ui/build.py`).

## Verification commands (observed)

- `node --test tests/quota.mjs tests/routing.mjs tests/session-routing.mjs` → 29 pass
- `python3 -B -m unittest discover -s tests` → 113 pass
- `node tests/session-browser.mjs` → six sections, five widths, both themes, no errors
- `node tests/browser.mjs` → pass (U04–U06 lines)
- `orca plugin validate . --json` → valid
- Panel capture probe (`/tmp/capture-panel.mjs`) → 360 and 500: `overflow-ok: true`, `errors: []`

## Stop condition

Wonder's ownership and continuation are confirmed above. The failover test
stops here with **Wonder active** on `orca-delivery-control`. No Codex
recovery probe, quota-reset wait, or failback was performed.
