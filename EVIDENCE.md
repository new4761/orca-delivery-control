# Orca Delivery Control evidence

2026-11-30 · macOS arm64 · Orca 1.4.282, build `92a7c1cf9fbcfedaa66f0c58b5dfe447bd477989`, daemon protocol 64.

## Native boundary

| Check | Outcome | Classification |
| --- | --- | --- |
| Running plugin and grants | After the owner approved the active-profile update, `orca plugin dev load` accepted the exact 0.6.3 package. `orca plugin list --json` showed 0.6.3 running before the first status request. It uses the existing trusted-worker access for storage, workspace reads and agent reads. `supervisor.read` returned `not_enrolled` with zero tasks and no supervisor ledger was created. No agent was launched by the update. | VERIFIED LIVE for active-profile load and idle supervisor |
| Orca session and worker inventory | Public CLI returned local active session identities and supervised worker records. One exact live structured worker reported fresh execution-host activity `done`. Terminal wait refused on that structured worker. No task or agent was changed. | VERIFIED LIVE |
| Native Codex allowance | `NativeOrca.probe` returned `healthy` for the default local OAuth subscription, `gpt-6.1-terra`, high effort, base quota bucket. It verified a positive included-usage read and model support, with a weekly window observed. | VERIFIED LIVE for allowance read. Recovery from a real denial UNKNOWN |
| Approved Codex worker turn preflight | Orca's account inventory and the native Codex app server both reported 98% weekly usage. The app server confirmed a ChatGPT subscription, positive base allowance and support for `gpt-6.2-sol` at high effort. Weekly reset was reported as 2026-12-05 09:02:40 ICT. The local worker roster caps launches below 90%. No worker was dispatched and no model turn was requested. | VERIFIED LIVE for preflight. Dispatch and checkpoint pending |
| Latest test quota gate | The read-only Orca quota check returned 99% weekly Codex usage. The approved model turn remains pending. | VERIFIED LIVE for read |
| Native Claude usage | `claude auth status` reported signed in. The first-party CLI returned five-hour and all-model weekly data with zero turns. Effective-model recovery eligibility remains unverified. | VERIFIED LIVE for the reads |
| Native Muse usage | `muse usage --json` returned `server_sent_no_usage`. The isolated repository's official MSP echo turn returned a completion marker. Echo used a synthetic provider and zero subscription turns. | VERIFIED LIVE for read and transport. Positive Spark recovery UNKNOWN |
| Orca restarted without a panel | In a new Electron runtime bound to loopback with pairing disabled, created a Git repository, registered local worktree, dedicated shell, run and ready task. Read the exact original spec and unassigned state using `NativeOrca.inspect`. Restarted that isolated runtime and read the same task. The runtime ID rotated, the coordinator shell was still addressable, and the supervisor retained its persisted paused state. Started zero workers or provider turns. | VERIFIED LIVE for Orca readback and coordinator restoration. Provider unavailability injected |
| Packaged 0.6.3 plugin, closed panel and Orca restart | `python3 -B tests/smoke_supervised_plugin.py .artifacts/delivery-control-0.6.3` passed on the installed Orca build. The trusted worker auto-started and persisted a pause before the first request, then restarted with Orca and reported the same enrolled task. The isolated test used an intentionally ineligible profile and native worker history was empty. | VERIFIED LIVE for plugin integration and persisted pause. Native handoff pending |

The initial headless `orcad` route did not expose local CLI runtime discovery in this test. The successful route used the packaged Electron server and a fresh user-data directory. Native `run-create` requires an explicit or unambiguous coordinator. The isolated coordinator was a plain shell created for the trial.

A separate zero-turn attempt to attach a disposable `/bin/cat` terminal as a supervised worker returned `agent_unconfigured`. Orca requires a configured agent before it can exercise supervised stop and retry. The test never reached those operations.

## Local verification

| Command or suite | Observed result | Classification |
| --- | --- | --- |
| `python3 -B -m unittest discover -s tests` | 113 passed, including 16 supervisor, adapter and Git-fingerprint cases | MOCK TEST ONLY for provider transitions and native mutation effects |
| Failback replay with the real supervisor and a fake clock | All 10 supervisor tests passed. The first trace launched P1 → P2 → P3 → P2 → P1. In the second trace, both higher priorities recovered while P3 was busy. P3 retained ownership until the fixture reported a safe checkpoint, then the supervisor launched P1 directly. Orca and provider events were simulated, with zero subscription turns. | MOCK TEST ONLY |
| `node --test tests/quota.mjs tests/routing.mjs tests/session-routing.mjs` | 28 passed | MOCK TEST ONLY |
| Existing browser suites `tests/browser.mjs` and `tests/session-browser.mjs` | Both exited 0 with cached Playwright and local Chrome. They exercise mock host or fixture state. | MOCK TEST ONLY |
| vNext `node --test tests/vnext.mjs` | 9 passed, 2 skipped. With `DELIVERY_LIVE_READ=1`, 10 passed, 1 skipped. The read-only integration observed 53 local sessions and four discovered profiles. | VERIFIED LIVE for inventory. MOCK TEST ONLY for in-memory preset binding |
| `orca plugin validate . --json` | The checkout's legacy 0.5.1 manifest passed validation. The separately packaged 0.6.3 development plugin is active. | VERIFIED LIVE for local validator result |
| `orca plugin validate` and `orca plugin check` on the staged 0.6.3 package | Both exited 0 and the packaged panel source matched the 0.6.2 base byte-for-byte. | VERIFIED LIVE for local package checks |
| `git diff --check` | Exit 0 | Local check |

## Current deployment gate

The active 0.6.3 package connects the trusted worker to the supervisor for explicitly enrolled native tasks. The active profile has zero enrolled tasks. The only proven positive native availability adapter is the scoped Codex profile above. True denial-to-recovery, native fenced retry and destination acknowledgement, restart during an actual mutation, and automatic failback on two live providers still need controlled proof. [Acceptance plan](TEST-PLAN.md)
