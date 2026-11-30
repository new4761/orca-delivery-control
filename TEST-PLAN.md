# Failover acceptance plan

Use a fake clock, separate provider and Orca adapters, and an isolated ledger for deterministic tests. Assert the exact launch sequence, current owner, original task identity, checkpoint and absence of a second launch. The local proof uses a disposable repository and a separate Orca profile.

| Scenario | Acceptance | Current evidence |
| --- | --- | --- |
| All providers healthy | Start P1 once | MOCK TEST ONLY |
| P1 then P2 exhaust | P1 → P2 → P3, one owner | MOCK TEST ONLY |
| P2 recovers from P3, then P1 recovers | P3 → P2 → P1 at safe boundaries | MOCK TEST ONLY |
| P1 and P2 recover simultaneously | P3 → P1 directly | MOCK TEST ONLY |
| Lower-priority recovery | No stop or launch | MOCK TEST ONLY |
| All unavailable, then recovery | Release safe source, pause and automatically resume best eligible profile | MOCK TEST ONLY |
| Reset reached but check still denied | No launch. Retry native observation on the next permitted poll | MOCK TEST ONLY |
| Active tool or no exact checkpoint | Keep owner, report checkpoint wait | MOCK TEST ONLY |
| Native stop/start failure or lost acknowledgement | Read exact ownership and result. No blind repeat | MOCK TEST ONLY |
| Controller restarts during handoff | Read durable intent and adopt only the matching successor with its checkpoint receipt | MOCK TEST ONLY |
| Multiple sessions and shared quota | Independent preset pins, shared scoped breaker, separate tasks, single ledger writer | MOCK TEST ONLY |
| Completed task | Never restart | MOCK TEST ONLY |
| Plugin panel closed | Native controller continues independent of plugin frame | VERIFIED LIVE for 0.6.3 trusted-worker startup and paused-state reconciliation before a panel request. Native handoff with closed panel pending |
| Orca restarted | Re-prove native owner in the new runtime and retain pending operation and preset | VERIFIED LIVE for 0.6.3 worker reactivation, ready-task readback and persisted pause. MOCK TEST ONLY for restart in the middle of a mutation |

## Controlled native handoff acceptance

1. Use an isolated Orca runtime, one disposable repo, and explicitly enrolled test tasks. Verify effective local profiles and the account and quota group before each paid turn. Use no real task or active Orca pane.
2. Source writes a harmless uncommitted file, publishes a checkpoint with progress and a next action, and yields. Record activity, native dispatch ID, release of old ownership and absence of residual processes.
3. Exercise stop followed by same-task retry. Destination must acknowledge the exact predecessor checkpoint and read the existing file before doing one distinct next action. Assert original task ID, same worktree, requested and effective profile, and no competing dispatch.
4. Exercise higher-priority recovery at the next boundary, one still-working source, one failed mutation, and restart of the isolated runtime after a recorded intent. Verify ownership before any retry and keep the completed task terminal.
5. For a real subscription denial or positive recovery transition, use an already-observed or prearranged event on the disposable scope. Preserve sanitized typed evidence. An injected denial can exercise routing and native orchestration with an available provider. Its quota evidence remains **MOCK TEST ONLY**.

## Owner queue

- The owner authorized one harmless Codex turn. It remains pending until a fresh read shows usage below the local 90% worker-launch cutoff. Each additional subscription turn requires separate authorization. Active chat, provider account selection and normal Orca profile remain outside the trial.

The owner approved loading 0.6.3 into the active desktop profile. Orca reported the worker running with zero enrolled tasks.
