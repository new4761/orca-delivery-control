# Orca Delivery Control architecture

## Deployment boundary

The local Python supervisor operates explicitly enrolled Orca-supervised tasks. Orca owns the task and dispatch ledger and starts the official CLIs. Delivery Control owns preset selection, provider circuit breakers, checkpoint validation and reconciliation. It can run as a standalone process or through the 0.6.3 trusted worker. That package declares an Orca status-bar item to keep its worker resident. The worker checks for owner-only enrollment under its pinned Orca profile, runs one bounded reconciliation pass at a time and reuses the same SQLite ledger. Operation after an Orca restart requires fresh native ownership evidence and a writable coordinator shell before the supervisor can start a worker.

An enrolled task declares its checkpoint protocol in its original Orca task spec. It uses one local worktree pinned by ID and path. Existing chats, bot Home Chats, remote workers and arbitrary terminals require a supported Orca ownership API and stay outside automatic enrollment.

## State and selection

- Provider availability is keyed by execution host, account or billing namespace and provider quota group. Eligibility also requires a fresh, model-specific observation. Shared quota exhaustion invalidates all enrolled profiles in the same explicitly scoped group. The availability vocabulary is unknown, healthy, rate limited, quota exhausted, unavailable, recovering and authentication required.
- Session lifecycle is idle, running, waiting for checkpoint, handoff in progress, paused, completed or failed. The actual owner and the intended owner are distinct. A completed native task is terminal. Missing, inconsistent or ambiguous ownership prevents effects.
- Each task pins its preset name, ordered profiles and timing policy. Profile launch fields include agent, model and optional effort. Task role and routing priority are independent. Preset changes require new enrollment.

The highest-priority fresh, healthy profile wins. A confirmed unavailable owner can fall back or pause after reaching a safe boundary. A working owner with unknown health retains its work unless a verified higher-priority profile can take over at a checkpoint. Lower-priority recovery never displaces an eligible incumbent. A failback cooldown limits churn and never delays leaving a confirmed unavailable owner. Two recovered profiles are assessed against the same clock before selecting a destination.

## Reconciliation

1. Confirm the exact task, original spec, worktree and full dispatch history in one Orca runtime. Verify current or most recently fenced ownership. Reconcile recorded effects before issuing a new one.
2. Refresh due provider observations through native adapters. Open circuits defer probes until a bounded reset, cooldown or backoff. Reset permits a probe. Positive allowance or other authoritative recovery evidence closes the circuit. A single supervisor shares observations across tasks and persists probe deadlines.
3. Evaluate the pinned priorities. The task waits while a live owner is in an atomic operation. Before stopping it, verify its published checkpoint, exact dispatch identity and fresh execution-host activity showing `done`. The original task spec requires the owner to terminate tools and refrain from taking further work at this boundary. A task that cannot supply those facts waits. A failed owner may already be fenced. Verify that it exited and that the checkpoint still applies.
4. Record the exact stop intent durably before calling Orca. After stop, prove the source is revoked and exited, ownership is released, and Orca reports no residual resources. A transport failure only allows readback. An uncertain result holds for native reconciliation.
5. Re-evaluate the destination against the latest health immediately before start. Record the start intent with predecessor and checkpoint fingerprint. Use native `worker-start --task … --retry-of … --worktree …`. Orca retries the original task spec in the same worktree. A first dispatch uses the ready task with no retry predecessor.
6. Identify one exact successor in native dispatch history. Verify predecessor, actual model and effort, worktree and active ownership. Require the successor's acknowledgement of the expected checkpoint. A timeout with no exact successor keeps the pending intent. Readback resumes after controller restart. An ambiguous or rejected mutation is never repeated automatically.

The checkpoint contains the objective, progress, completed and pending work, worktree identity, a fingerprint of the Git revision and working state, the uncommitted-change summary, tests, blockers and next action. Work stays in the same worktree. The source publishes a content-addressed checkpoint, then yields. A replacement uses the latest persisted fingerprint and acknowledges it before working. Detached processes, work in another workspace, and uncaptured external effects remain outside this boundary.

## Implementation roadmap

1. Establish native receipt and fence semantics with an isolated Orca runtime and a disposable repository.
2. Implement the deterministic controller, file lock, scoped health cache, durable intent journal, and fake-clock acceptance scenarios.
3. Connect the supported native Orca adapter and read-only provider adapters. Start with the subscription scope the CLI can prove and leave other profiles ineligible until there is suitable evidence.
4. Verify the resident worker on a disposable Orca profile before any panel request and after restarting Orca. Load the package in the active profile only with owner approval.
5. Validate native checkpoint adoption and both switching directions on an enrolled harmless worktree. Exercise worker launch failure and a restart during a recorded mutation.
6. A native chat integration needs supported identity, typed outcome, tool quiescence, checkpoint, exclusive ownership and idempotent handoff surfaces from Orca core.
