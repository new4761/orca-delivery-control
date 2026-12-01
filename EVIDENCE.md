# Evidence — Delivery Control watchdog (P0)

Date: 2026-12-01 · macOS arm64

- Repository / branch / HEAD: `release/0.2.0` @ `0116720` (checkout was already
  dirty with the in-progress 0.10.2 work; all pre-existing changes preserved,
  nothing reset or overwritten).
- Installed version: plugin `local.delivery-control` **0.10.2 running**
  (checkout manifest is 0.10.1; the 0.10.2 package under
  `.artifacts/releases/0.10.2/` is the reviewed baseline and was not modified).
- Orca release: **1.4.284** (`orca --version`). Engines require >= 1.4.281.
- Permissions requested/approved: none new. No install, deploy, commit or
  production change was made in this session.
- Mode: **fixture + monitor-only / coordinator-assisted**. No native worker
  mutation was attempted. Fixture PASS is never reported as native PASS.

## Native capability verification (read-only, this session)

| Check | Observed | Verdict |
| --- | --- | --- |
| `orca orchestration run-current --json` outside a coordinator | `{"runId": null}` | No ambient coordinator authority |
| `orca bot item list --here` outside the owning Bot chat | `invalid_argument`: "run this from the bot's chat" | Watchdog process cannot own a Bot item |
| `worker-start` / `worker-stop --help` | Both accept `--retry-request <id>` (replay, not re-execute); `request-show` documents `completed` / `pending` / `absent` ("absent is not proof") | Native idempotency is **server-generated**; the local `operation_id` is correlation only |
| `orca plugin validate . --json` | valid, no errors | Checkout package healthy |
| `python3 -m delivery_control live-quota` (read, zero turns) | Codex weekly **100% used** (`failover/weekly`, source `codex_app_server`); Muse ready (5h 70%, weekly 59%, source `muse_cli`) | Real quota-exhaustion signal observed; no failover was executed from it |

Conclusion (confirms SOURCE-REVIEW P0 #1): the resident watchdog has **no
legitimate unattended Bot mutation authority** on Orca 1.4.284. Correct
degraded mode is monitor + hold with `coordinator_required`; the transfer
pass must run from the owning Bot chat
(`supervised-serve --bot-only --apply`). No caller identity was borrowed
and no capability value was forwarded.

## SOURCE-REVIEW findings vs current source

| Finding | Verdict |
| --- | --- |
| Bot candidates were `profiles[rank+1:]`; last-rank health unchecked; no failback | **Confirmed** in `delivery_control/reconciler.py` (pre-change). Fixed below. |
| Intent persisted before effects; some errors carry native request ID + `request-show` readback | **Confirmed**. Ambiguous outcomes held, never blindly resent (existing tests + new age test). |
| No bounded escalation for indefinitely ambiguous pending | **Confirmed gap**. Now observable (`pending_since`, `pending_age_seconds`, `resolution`); still no auto-retry by design. |
| Quiesced checkpoint required; snapshot vs handoff checkpoint conflated | **Confirmed**. `View.snapshot` added as a distinct, never-sufficient signal. |
| Hardcoded 5h/weekly Muse/Codex scopes; unsupported scopes `unknown` | **Confirmed, kept**: generic `probe()` contract returns `unknown` for unverified agent/group scopes; no fake healthy states. |
| Watchdog clears tasks on error; wake during tick lost | **Confirmed** in `worker/supervisor.mjs`. Fixed below. |
| Single `flock` ledger, FULL synchronous SQLite, restricted child env, private storage | **Confirmed, preserved unchanged.** |

## Changes (uncommitted, awaiting owner approval)

| File | Change |
| --- | --- |
| [reconciler.py](/Users/t1/orca/orca-delivery-control/delivery_control/reconciler.py) | Pure `plan_route()` planner over **all** profiles; Bot branch probes every profile incl. last rank; exhaustion moves to best healthy in either direction; failback gated by policy + cooldown dwell + safe checkpoint; `Task.failback` (`never`/`next_task`/`safe_checkpoint`) with legacy-pin migration; intents carry `created_at`/`route_kind`; held pendings report age + `awaiting_native_readback`; `View.snapshot` distinct from quiesced checkpoint; fresh recheck before mutation respects failback (no longer demands exhausted current for a recovery move). |
| [supervisor_cli.py](/Users/t1/orca/orca-delivery-control/delivery_control/supervisor_cli.py) | Enrollment accepts optional `failback` (Bot default `next_task`, schema 1 default `safe_checkpoint`); `bot_report` exposes `failback`, `pending_since`, `pending_age_seconds`, `route_kind` alongside existing `authority`. |
| [supervisor.mjs](/Users/t1/orca/orca-delivery-control/worker/supervisor.mjs) | Errors keep the last good snapshot marked `stale: true` (never an empty green list); `wake()` during an in-flight tick sets a coalesced dirty follow-up; periodic 5s fallback retained. |
| [test_watchdog_p0.py](/Users/t1/orca/orca-delivery-control/tests/test_watchdog_p0.py) | 11 new failure-injection tests (fake adapter, fake clock, temp ledger). |

Defaults follow `PROPOSED-DEFAULTS.json` intent: live failback default for
new Bot enrollments is `next_task` (no mid-task switch) until native
failback is proven; `safe_checkpoint` is explicit opt-in. Dwell reuses the
enrolled `cooldown_seconds`; handoff budget/breaker tuning remains P1.

## Acceptance tests

Levels: fixture = fake adapter/clock/ledger. Native = real Orca readback.
Simulated quota evidence is labelled fixture; the one real signal observed
was the read-only Codex weekly exhaustion above (no turn consumed).

| ID | Level | Status | Evidence |
| --- | --- | --- | --- |
| A01 | native read + fixture | PASS (hold) | `run-current` null + Bot `--here` error; `test_bot_missing_authority_holds_without_effects` (zero effects, `native_coordinator_unavailable`) |
| A02 | fixture | PASS | `test_selected_worker_forwards_only_after_fence_and_ack`; native UNTESTED |
| A03 | fixture | PASS | `test_bot_safe_checkpoint_failback`; native UNTESTED |
| A04 | fixture | PASS | `test_bot_failback_deferred_by_policy` (`next_task`, `never`) |
| A05 | fixture | PASS | `test_bot_last_priority_health_is_probed`, `test_bot_last_priority_exhausted_moves_up` |
| A06 | fixture | PASS | Existing all-unavailable pause + Bot `no_eligible_profile` |
| A07 | fixture | PASS | Existing Bot signal matrix (unknown/rate-limited/auth/unavailable hold) |
| A08 | fixture | PASS | `waiting_for_checkpoint` on unsafe view; no stop issued |
| A09 | fixture | PASS | `test_bot_snapshot_alone_never_authorizes_stop` |
| A10 | fixture | PASS | Existing ambiguous-stop read-only test + `test_ambiguous_stop_age_is_observable_and_never_resent` (age >= 600s, single effect) |
| A11 | fixture | PASS | Existing lost/dropped-start tests (at most one successor) |
| A12 | fixture | PASS | Existing adoption/checkpoint mismatch holds |
| A13 | fixture | PASS | `test_bot_target_unavailable_at_mutation_holds` (`fresh_quota_unverified`, no start) |
| A14 | fixture | PARTIAL | Runtime/identity re-read on every pass in `native_reconciler.py`; native restart-during-mutation UNTESTED |
| A15 | fixture | PASS | Existing second-`Journal` lock refusal |
| A16 | fixture | PARTIAL | Shared exhausted-group breaker + scope-shared probe cache pass; scheduler is serial by design, bounded-concurrency fairness UNTESTED |
| A17 | fixture (JS) | PASS | `tests/supervisor.mjs` wake-coalescing tests; periodic fallback retained; live event delivery UNTESTED until reinstall |
| A18 | fixture | PARTIAL | Reset-aware probe delay in `Supervisor.health`; sleep/wake + clock-jump UNTESTED |
| A19 | fixture | PASS | `test_bot_recovery_inside_dwell_does_not_flap`, `test_handoff_budget_blocks_further_cycles`, existing cooldown test |
| A20 | fixture (JS) | PASS | `tests/supervisor.mjs` stale-snapshot test; Python holds with reason |
| A21 | fixture | PARTIAL | Pin change Holds (`preset or policy has changed`); native revision readback UNTESTED |
| A22 | fixture | PASS | `test_fast_completed_successor_requires_matching_native_adoption` |
| A23 | documented | PASS | Watchdog starts on worker activation (`worker/quota.mjs`, `{botOnly: true}`), panel-independent; Orca closed = no watchdog, no implicit agent restart. Installed 0.10.2 shows `running`. |
| A24 | fixture | PARTIAL | `test_legacy_pin_without_failback_migrates`; full upgrade/downgrade with dirty worktree UNTESTED |
| A25 | native read | PASS | `probe()` returns `unknown` for unverified scopes; live read shows only verified Codex/Muse scopes; Claude/managed/local remain visibly unsupported |
| A26 | native | UNTESTED | Requires owner-approved disposable Bot task in its owning chat |
| A27 | fixture+code | PASS | Private dir/file checks (`Journal`, `privatePath`), sanitized transition events (IDs/reasons only, no prompts/tokens) |

## Round 2 — P1 completion (same session, owner: "finish all of it")

| Item | Result |
| --- | --- |
| Scope-shared health cache | `selected_health` shares one probe across enrollments for identical verified (group, agent, model, effort); per-enrollment copy kept for report readback. Test: `test_selected_health_shares_verified_scope`. |
| Handoff budget | Enrollments opt in (`handoff_budget`, Bot default 3 cycles/hour, `handoff_window` 3600s); exhaustion holds with `handoff_budget_exhausted`. Test: `test_handoff_budget_blocks_further_cycles`. |
| Versioned events | Transition events now carry `schema: delivery-control.events.v1` (sanitized IDs/reasons only) for future Token Tracker correlation. Plugins not merged. |
| Event wake (W5) | Checkout `orca-plugin.json` now declares `contributes.events: [{on: "agent.status.changed"}]` + required `agent:read` capability (validator-enforced). The pre-existing conditional subscription in `worker/quota.mjs` activates on next owner-approved install/update; installed 0.10.2 unchanged, 5s polling remains the fallback. Typings verified against Orca 1.4.284 (`orca plugin types`). |
| JS supervisor tests | `createSupervisorLoop` extracted (injected reconcile); `tests/supervisor.mjs`: stale-snapshot, in-flight wake coalescing (incl. pre-first-snapshot wakes), unknown-worktree ignore — **3 passed**. A17/A20 now automated PASS. |
| Panel | Workers detail shows failback policy, pending age, route kind from `bot_report`; preset disclosure text corrected (failback no longer "unsupported"). Panel rebuilt with `ui/build.py`. |

## Commands run (this session)

| Command | Result |
| --- | --- |
| `python3 -B -m unittest discover -s tests` | **144 passed** (131 pre-existing + 13 watchdog) |
| `node --test tests/supervisor.mjs tests/quota.mjs tests/routing.mjs tests/session-routing.mjs` | **32 passed** |
| `node --test tests/gateway-routing.mjs tests/launcher.mjs` | **5 passed** |
| `node --check worker/supervisor.mjs`; `py_compile` on changed Python | OK |
| `orca plugin validate . --json`; `orca plugin check .` | valid / ok (with new event + `agent:read`) |
| `orca --version`; `orca plugin list --json` | 1.4.284; delivery-control 0.10.2 running (unchanged) |
| Read-only authority + quota probes (table above) | As recorded; zero model turns, zero mutations |

## Unverified / blocked (honest list)

- **Native A02/A03/A26**: no end-to-end Bot stop/start, checkpoint adoption,
  or live failback has been executed. The watchdog remains
  monitor/coordinator-assisted on 1.4.284; upstream coordinator delegation
  (W1 in `docs/09-PLUGIN-AND-WATCHDOG-SPEC.md`) is still the blocker.
- Real quota **recovery** (exhausted -> healthy transition) not observed;
  only exhaustion was read live. Labelled untested, per release gate.
- Event wake is declared in the checkout manifest but **not live** until an
  owner-approved plugin update/reinstall grants `agent:read`; the installed
  0.10.2 still polls every 5s.
- External launchd monitor: not installed (separate opt-in, monitor-only by
  design). Leader/single-role live recovery and Token Tracker correlation
  remain separate features; events are exported, not consumed.
- Remaining PARTIAL by design: A14/A16/A18/A21/A24 native halves (runtime
  restart during mutation, concurrent-task fairness, sleep/wake, native
  revision readback, full upgrade/downgrade) — each needs the disposable
  native setup in the manual plan below.

## Manual verification plan (owner-approved, disposable)

1. In the owning Bot chat, create a disposable repo + DC-spec Bot worker
   (README "Supervise a selected Bot worker"), enroll schema 2 with
   `"failback": "safe_checkpoint"` in a private `0700` dir.
2. From that chat run `supervised-serve --bot-only --apply --once --report`;
   record task/worktree, pinned revision, predecessor dispatch, checkpoint
   fingerprint, stop receipt (helpers clear), successor dispatch, adoption
   note before any edit, and a small reversible file change + test result.
3. Repeat for policy `next_task` (expect no mid-task switch) and for a
   recovered higher-priority profile (A03). Never force live quota
   exhaustion; wait for a natural window or use fixture injection.

## Migration / rollback

- Ledger: additive only. Legacy pins without `failback` migrate once;
  changing `failback` afterwards Holds as a policy change (by design).
  Back up `bot-supervised/ledger/` before first run of the new build.
- Rollback: revert the watchdog-scoped files (below); enrollments without
  `failback`/`handoff_budget` keep working (old default behaviour =
  downward-only Bot routing, no budget).
- Deployment: release **0.10.3** packaged under
  `.artifacts/releases/0.10.3/` (zip SHA-256
  `33537c56…e38dd98`, HEAD `c880385`) and installed with owner approval
  ("finish all and make new release"): `local.delivery-control 0.10.3
  running`, `needsReconsent: false`, capabilities `storage:own` +
  `agent:read`. Installed panel screenshot verified live (Supervisor
  connected; Codex weekly 100% Limited; Muse available). Push to any
  remote was **not** performed and still requires separate approval.
