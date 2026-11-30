# Native Orca Agent Launcher — Verification Report

Plugin 0.8.0. Delivery Control no longer spawns agent CLIs or holds a model
catalog. Discovery and execution go through Orca's public CLI
(`orca agent installed`, `orca account list`, `orca agent launch`,
`orca terminal close/show`, `orca agent list/show`).

## Requested vs effective (live, disposable worktree `dc-launcher-test`, removed after)

| Stage | Requested | Effective (Orca evidence) |
|---|---|---|
| Discovery | installed agents | claude, codex (Orca default), pi, muse — from `orca agent installed` |
| Discovery | managed accounts/models | none registered; harnesses use native auth. No hardcoded catalog is used; models come from managed accounts when present, else the harness/Orca default |
| Codex launch | agent=codex, surface=terminal, model/effort = Orca default | Codex v0.172.0 terminal in the disposable worktree; status line `GPT-6-Astra high`; prompt delivered; then `You've hit your usage limit … try again at Dec 5th, 9:02 AM` (pre-existing limit, not exhausted by this test). Agent entry `0e9ab5b5…`, state done, no assistant reply |
| Muse probe | agent=muse, surface=terminal, Orca default | `muse --trust-workspace`, status line `muse-wonder-1.0 · high`; replied `DC-MUSE-OK` (agent entry `f32826e3…`) |
| Muse failover | agent=muse, surface=terminal, checkpoint `checkpoint-live-1`, preset instructions, sole-owner handoff prompt with marker DC-TASK-42 | Receipt `term_0e168fad…`, outcome kind terminal, preferred=terminal, detail "Started a terminal agent, as requested." Agent entry `6ba163af…` answered: "DC-TASK-42 — Codex hit its usage limit. Summary: The README's first heading, "De…" — marker, prior-agent state and task all carried over |
| Ownership | fence Codex (epoch 1) after Muse epoch 2 active | `terminal close` accepted; `canAct(codex, epoch 1) = false`, `canAct(muse, epoch 2) = true` |

Context continuity is evidenced by the takeover answer itself (marker +
correct prior-agent state + completed task), not by the launch receipt.

## Limitations found (also in docs/upstream-feature-request.md)

- Plugin host API `agent.launch` accepts only `{workspaceId, agent, prompt}`:
  no model, effort, surface, account, Fast or permission control. The CLI is
  the only surface with model/effort/surface flags, so the worker shells to it.
- No per-launch provider/account selection (`orca account select` is global),
  no per-launch Fast mode or permission mode; those follow Orca's per-agent
  settings and are labelled as such in the UI. Nothing is silently substituted.
- No public per-agent model/effort catalog when harnesses use native auth
  (managed-account list is empty); effort options come from the pinned
  deployment profile until Orca exposes a catalog API.
- Orca cannot read muse transcripts (`agent_no_transcript`); `agent list`
  lastAssistantMessage is the evidence channel for muse.
- Codex terminal launches can block on an interactive hooks-trust prompt;
  Delivery Control does not answer trust prompts for the user.

## Tests

- Node: 33 pass (`tests/launcher.mjs` L01–L04 + session-routing, routing, quota).
- Python: 113 pass.
- Live: disposable worktree created, used and removed; all test terminals closed.
