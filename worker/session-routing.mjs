import { randomUUID } from "node:crypto";
import { archive, configure, defaults, find, id, resolve, revision } from "./registry.mjs";
import { migrateProbes, selectCandidate } from "./route-selection.mjs";

const stateKey = "delivery-control-session-routing-v1";
const contextAge = 4 * 60 * 60 * 1000;
const probeCooldown = 15 * 60 * 1000;
const minute = 60_000;
// A role must own its current deployment this long before it may return to a higher rank.
export const failbackDwell = 10 * minute;
const roleStates = workflow => (workflow.mode === "single" ? ["single"] : ["leader", "worker"])
  .map(role => ({ role, phase: "configured", epoch: 0, checkpoint: null, attempt: null }));

// A durable test adapter. Every effect is keyed by operation ID; an intentionally
// missing return can be reconciled against the same exact target after restart.
export function fixtureAdapter(storage) {
  const attemptKey = ref => "delivery-control-fixture-executor-v1." + ref;
  return {
    async launch(operation) {
      const prior = await storage.get(attemptKey("fixture-" + operation.id));
      if (prior) return prior.receipt;
      const { id, deployment, checkpoint, session, role, epoch, fault } = operation;
      const receipt = { operation: id, attempt: "fixture-" + id, deployment: deployment.id, model: deployment.model,
        effort: fault === "effective-mismatch" ? "different" : operation.effort, checkpoint, session, role, epoch, task: operation.task, worktree: operation.worktree,
        instructions: operation.instructions ?? "", stageInstructions: operation.stageInstructions ?? "" };
      // Reconciliation can inspect the authoritative executor effect by the
      // deterministic identity; no second storage write is needed to admit it.
      await storage.set(attemptKey(receipt.attempt), { receipt, fenced: false });
      return fault === "receipt-lost" ? null : receipt;
    },
    async reconcile(operation) {
      return (await storage.get(attemptKey("fixture-" + operation.id)))?.receipt ?? null;
    },
    async quiesce(receipt) {
      const executor = await storage.get(attemptKey(receipt.attempt));
      if (!executor || executor.receipt.operation !== receipt.operation) return false;
      await storage.set(attemptKey(receipt.attempt), { ...executor, fenced: true });
      return true;
    },
    async canAct(receipt, epoch) {
      const executor = await storage.get(attemptKey(receipt.attempt));
      return !!executor && !executor.fenced && executor.receipt.epoch === epoch;
    }
  };
}

// Rows written before fixture isolation (v0.8.0 could record a native launch as a
// fixture) stay visible but read-only: a non-fixture row, a receipt the fixture executor
// did not issue, or an intent marked for another adapter. An older fixture intent
// without a marker can still be reconciled against the fixture executor.
export function historicalSession(session) {
  return session.fixture !== true || session.roles.some(slot =>
    (slot.attempt && !String(slot.attempt.attempt ?? "").startsWith("fixture-")) ||
    (slot.intent && slot.intent.adapter !== undefined && slot.intent.adapter !== "fixture"));
}

const nativeBlocker = "Native launches run through Orca. Per-launch provider/account, Fast mode and permission mode are not exposed by Orca's public launch API; Orca's own settings apply. A launch receipt alone does not prove context transfer.";
const routeVersion = ref => ref.route + " v" + ref.revision;
export function createSessionRouting({ storage, configurationOnly = false, adapter = configurationOnly ? null : fixtureAdapter(storage), now = Date.now }) {
  const adapterKind = configurationOnly ? "supervisor" : adapter.kind ?? "fixture";
  let queue = Promise.resolve();
  const initial = () => ({ schema: 1, config: structuredClone(defaults), sessions: [], journal: [],
    observations: [], probes: {}, probeScheme: 2, probeHold: 0, legacy: null });
  function transaction(action) {
    const job = queue.then(async () => {
      const state = await storage.get(stateKey) ?? initial();
      if (state.schema !== 1) throw Error("Routing store version is unsupported.");
      let migrated = false;
      if (state.probeScheme !== 2) {
        const { probes, holdUntil } = migrateProbes(state.probes, now(), probeCooldown);
        Object.assign(state, { probes, probeScheme: 2, probeHold: Math.max(state.probeHold ?? 0, holdUntil) });
        migrated = true;
      }
      const result = await action(state);
      if (result.write || migrated) await storage.set(stateKey, state);
      return result.output;
    });
    queue = job.catch(() => {});
    return job;
  }
  const read = () => transaction(async state => {
    const time = now();
    const due = state.sessions.filter(session => !session.terminal).flatMap(session =>
      session.roles.flatMap(slot => {
        const reason = slot.phase === "reconcile" ? "launch receipt" :
          slot.phase === "fencing" ? "executor fence" :
          slot.phase === "active" && time - slot.ownedAt >= contextAge ? "four-hour checkpoint" :
          slot.failbackPending ? "failback awaiting approval" : null;
        return reason ? [{ session: session.id, role: slot.role, reason }] : [];
      }));
    const sessions = state.sessions.map(session => historicalSession(session) ?
      { ...session, historical: true, review: "Recorded before fixture isolation. Kept read-only for review." } : session);
    return { output: { ...state, sessions, nativeBlocker: configurationOnly ? "Execution belongs to the enrolled Bot supervisor." : nativeBlocker, adapterKind, watchdog: { mode: "read-only", checkedAt: time, due } } };
  });
  const change = action => input => transaction(async state => ({ write: true, output: await action(state, input ?? {}) }));
  const audit = (state, session, slot, type, details = {}) => {
    state.journal.push({ at: now(), session: session.id, role: slot.role, type, ...details });
  };
  const selected = (state, input, readback = false) => {
    const session = find(state.sessions, input.session);
    const slot = session?.roles.find(row => row.role === input.role);
    if (!slot) throw Error("Choose an assigned session and role.");
    if (session.terminal) throw Error("This session is closed.");
    if (!readback && historicalSession(session)) throw Error("This session was recorded before fixture isolation and is read-only pending review.");
    if (slot.epoch !== input.epoch) throw Error("Ownership changed. Reload the session.");
    return { session, slot };
  };

  const save = change((state, input) => {
    const config = structuredClone(state.config);
    configure(config, input);
    state.config = config;
  });
  const remove = change((state, input) => { archive(state.config, input); });
  const assign = change((state, input) => {
    if (adapterKind === "fixture" ? input.fixture !== true : input.native !== true) throw Error(nativeBlocker);
    const recorded = typeof input.id === "string" && find(state.sessions, input.id);
    if (recorded && historicalSession(recorded)) throw Error("This session was recorded before fixture isolation and is read-only pending review.");
    if (!id(input.id) || !id(input.task) || !id(input.worktree) ||
        typeof input.label !== "string" || !input.label.trim() || input.label.length > 100 ||
        !revision(input.workflow?.revision)) throw Error("Enter a fixture session, task, worktree and exact workflow revision.");
    const workflow = find(state.config.workflows, input.workflow.id, input.workflow.revision);
    if (!workflow) throw Error("Workflow revision is unavailable.");
    const current = find(state.sessions, input.id);
    if (current && (input.previous !== current.revision || current.terminal ||
        current.roles.some(slot => slot.phase !== "configured"))) throw Error("Only an unstarted session can be reassigned.");
    const roles = roleStates(workflow);
    if (workflow.mode !== "single" && (!id(input.workerTask) || !id(input.workerWorktree) ||
        input.task === input.workerTask || input.worktree === input.workerWorktree)) {
      throw Error("Choose a distinct task and worktree for the worker.");
    }
    for (const slot of roles) {
      slot.task = slot.role === "worker" ? input.workerTask : input.task;
      slot.worktree = slot.role === "worker" ? input.workerWorktree : input.worktree;
      const { route, candidates } = resolve(state.config, input.workflow, slot.role, false);
      if (candidates.some(row => row.deployment.native)) throw Error("Native presets require Bot enrollment through the Python supervisor.");
      slot.preset = routeVersion({ route: route.id, revision: route.revision });
    }
    if (state.sessions.some(row => row !== current && !row.terminal &&
        row.roles.some(saved => roles.some(slot => saved.task === slot.task || saved.worktree === slot.worktree)))) throw Error("The task or worktree is already reserved.");
    const session = { id: input.id, label: input.label, task: input.task, worktree: input.worktree,
      workflow: { id: workflow.id, revision: workflow.revision }, roles, revision: (current?.revision ?? 0) + 1, fixture: true };
    if (current) state.sessions[state.sessions.indexOf(current)] = session;
    else state.sessions.push(session);
    for (const slot of roles) audit(state, session, slot, "assigned", { preset: slot.preset });
  });

  const observe = change((state, { deployment: key, revision: n, bucket, status, minutes }) => {
    const deployment = revision(n) && find(state.config.deployments, key, n);
    const account = deployment && find(state.config.accounts, deployment.account);
    const provider = account && find(state.config.providers, account.provider);
    if (provider?.adapter !== adapterKind || (bucket && !account.buckets.includes(bucket)) ||
        !["available", "unavailable", "blocked", "unknown"].includes(status) ||
        !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 || (bucket && status === "available")) {
      throw Error("Choose an exact deployment and valid observation for this adapter.");
    }
    if (bucket && state.config.accounts.some(row => row.buckets.includes(bucket) &&
        find(state.config.providers, row.provider)?.adapter !== adapterKind)) {
      throw Error("The bucket is not scoped to this adapter.");
    }
    const scope = bucket ? "bucket:" + bucket : "deployment:" + key + ":" + n;
    const time = now();
    const expiresAt = time + minutes * minute;
    state.observations = state.observations.filter(row => row.scope !== scope && row.expiresAt > time);
    state.observations.push({ scope, status, observedAt: time, expiresAt, verified: true,
      retryAt: status === "unavailable" ? expiresAt : null, source: adapterKind });
  });

  async function finish(sessionId, role, operationId, receipt) {
    return transaction(async state => {
      const session = find(state.sessions, sessionId);
      const slot = session.roles.find(row => row.role === role);
      const operation = slot.intent;
      if (operation?.id !== operationId) return { output: slot.phase };
      if (!receipt) return { output: "reconcile" };
      slot.attempt = receipt;
      slot.intent = null;
      const exact = receipt.operation === operation.id && receipt.session === session.id && receipt.role === role &&
        receipt.epoch === operation.epoch && receipt.task === operation.task && receipt.worktree === operation.worktree &&
        receipt.deployment === operation.deployment.id &&
        receipt.model === operation.deployment.model && receipt.effort === operation.effort &&
        receipt.checkpoint === operation.checkpoint;
      if (exact) {
        slot.phase = "active";
        slot.ownedAt = now();
        slot.preference = null;
        slot.reason = null;
      } else {
        await adapter.quiesce(receipt);
        slot.phase = "held";
        slot.reason = "Requested and effective settings differ. Review the recorded receipt.";
      }
      audit(state, session, slot, exact ? "fixture receipt" : "receipt mismatch", { requested: {
        deployment: operation.deployment.id, model: operation.deployment.model, effort: operation.effort }, receipt });
      return { write: true, output: slot.phase };
    });
  }

  async function dispatch(input) {
    const operation = await transaction(async state => {
      const { session, slot } = selected(state, input);
      if (slot.retryAt > now() || slot.intent || slot.attempt || !["configured", "waiting", "handoff"].includes(slot.phase) ||
          slot.wait || (slot.role === "worker" && session.roles[0]?.phase !== "active")) {
        throw Error("This role cannot dispatch. Resolve its receipt, wait or leader state first.");
      }
      let selection;
      try {
        selection = selectCandidate({ policy: resolve(state.config, session.workflow, slot.role),
          role: slot.role, observations: state.observations, now: now(), prefer: slot.preference,
          probeUsed: key => state.probes[key] > now() || (state.probeHold ?? 0) > now(),
          supported: kind => kind === adapterKind });
      } catch (error) {
        selection = { mode: "held", reason: error.message, decisions: [] };
      }
      if (selection.mode !== "selected") {
        Object.assign(slot, { phase: selection.mode, reason: selection.reason, retryAt: selection.retryAt ?? null });
        audit(state, session, slot, selection.mode, { reason: selection.reason, decisions: selection.decisions });
        return { write: true };
      }
      const { candidate } = selection;
      for (const probe of selection.probeKeys) state.probes[probe] = now() + probeCooldown;
      const policy = resolve(state.config, session.workflow, slot.role);
      const operation = { id: randomUUID(), adapter: adapterKind, session: session.id, role: slot.role, epoch: slot.epoch + 1,
        task: slot.task, worktree: slot.worktree, checkpoint: slot.checkpoint?.id ?? null,
        deployment: candidate.deployment, effort: candidate.effort,
        agent: candidate.agent ?? null, surface: candidate.surface ?? null,
        instructions: policy?.route?.instructions ?? "",
        stageInstructions: candidate.notes ?? "",
        fault: ["receipt-lost", "effective-mismatch"].includes(input.fault) ? input.fault : null };
      Object.assign(slot, { intent: operation, phase: "reconcile", retryAt: null, reason: "Waiting for an exact execution receipt." });
      slot.epoch = operation.epoch;
      audit(state, session, slot, "launch intent", { operation: operation.id, decisions: selection.decisions });
      return { write: true, output: operation };
    });
    if (!operation) return "waiting or held";
    let receipt;
    try { receipt = await adapter.launch(operation); } catch { return "reconcile"; }
    return finish(operation.session, operation.role, operation.id, receipt);
  }

  async function reconcile(input) {
    // Reconciliation is readback against the fixture executor, so it is allowed on historical rows.
    const intent = await transaction(async state => ({ output: selected(state, input, true).slot.intent }));
    if (!intent) throw Error("There is no unresolved launch.");
    return finish(intent.session, intent.role, intent.id, await adapter.reconcile(intent));
  }

  const waitFor = change((state, input) => {
    const { session, slot } = selected(state, input);
    if (slot.phase !== "active" || slot.wait || !["ci", "owner"].includes(input.kind) || !id(input.target)) {
      throw Error("Choose an active role and an exact fixture wait target.");
    }
    slot.wait = { kind: input.kind, target: input.target };
    audit(state, session, slot, "waiting for " + input.kind);
  });

  const wake = change((state, input) => {
    const { session, slot } = selected(state, input);
    if (!slot.wait || input.verifiedFixture !== true || !id(input.event) ||
        input.target !== slot.wait.target || input.kind !== slot.wait.kind ||
        state.journal.some(row => row.session === session.id && row.role === slot.role && row.event === input.event)) {
      throw Error("Fixture wake evidence does not match the active wait.");
    }
    audit(state, session, slot, "wait cleared", { event: input.event });
    slot.wait = null;
  });

  const saveCheckpoint = change(async (state, input) => {
    const { session, slot } = selected(state, input);
    if (slot.phase !== "active") throw Error("Only an active role can checkpoint.");
    if (!id(input.boundary)) throw Error("Enter a checkpoint boundary ID.");
    slot.checkpoint = { id: "checkpoint-" + randomUUID(), task: slot.task, worktree: slot.worktree,
      epoch: slot.epoch, savedAt: now(), boundary: input.boundary, wait: slot.wait ?? null };
    audit(state, session, slot, "checkpoint saved", { checkpoint: slot.checkpoint.id });
    // A saved checkpoint is the proven boundary where the pinned recovery policy applies.
    return planReturn(state, session, slot, false);
  });

  async function checkpoint(input) {
    const decision = await saveCheckpoint(input);
    return decision.fencing ? completeReturn(input, decision) : decision;
  }

  // The checkpoint and fence intent are already durable. A failed fence leaves the role
  // in "fencing" on its current stage until the fence is verified, as with recover().
  async function completeReturn(input, { policy, target }) {
    try {
      await finishFence(input);
    } catch {
      return { returned: false, policy, target, reason: "old executor not yet fenced; verify the fence to continue" };
    }
    return { returned: true, policy, target };
  }

  // The first higher-ranked enabled stage with fresh, verified availability on its own
  // deployment scope and no current cooldown or blocker on any of its scopes.
  function higherRanked(state, session, slot, time) {
    const { route, candidates } = resolve(state.config, session.workflow, slot.role);
    const rank = candidates.findIndex(row => row.deployment.id === slot.attempt?.deployment);
    for (const candidate of rank > 0 ? candidates.slice(0, rank) : []) {
      if (!candidate.enabled) continue;
      const own = "deployment:" + candidate.deployment.id + ":" + candidate.deployment.revision;
      const scopes = [own, ...candidate.account.buckets.map(bucket => "bucket:" + bucket)];
      const evidence = state.observations.filter(row => scopes.includes(row.scope) && row.verified === true &&
        Number.isFinite(row.observedAt) && row.observedAt <= time && row.expiresAt > time);
      if (evidence.some(row => row.status === "unavailable" || row.status === "blocked")) continue;
      if (evidence.some(row => row.scope === own && row.status === "available")) {
        return { route, target: candidate.deployment.id };
      }
    }
    return { route, target: null };
  }

  // Decide the pinned route revision's recovery policy at a proven checkpoint boundary.
  // Stay never moves; Manual needs approval for this boundary and target; Safe moves once.
  // A qualifying return only records a fence intent here; finishFence does the fencing.
  function planReturn(state, session, slot, approved) {
    const time = now();
    const { route, target } = higherRanked(state, session, slot, time);
    const policy = route.recovery ?? "stay";
    const hold = reason => {
      // A pending approval lapses once its boundary no longer qualifies.
      slot.failbackPending = null;
      return { returned: false, policy, reason };
    };
    if (policy === "stay") return hold("stay on the current stage");
    if (!target) return hold("no higher-ranked stage with fresh availability");
    if (slot.phase !== "active" || !slot.attempt || slot.wait || slot.checkpoint?.epoch !== slot.epoch) {
      return hold("no proven checkpoint boundary");
    }
    if (time - slot.ownedAt < failbackDwell) return hold("failback cooldown");
    const pending = slot.failbackPending;
    if (policy === "manual" && (!approved || pending?.checkpoint !== slot.checkpoint.id || pending?.target !== target)) {
      slot.failbackPending = { target, checkpoint: slot.checkpoint.id, at: time };
      audit(state, session, slot, "failback awaiting approval", { target, checkpoint: slot.checkpoint.id });
      return { returned: false, policy, target,
        reason: approved ? "the eligible stage changed; approve again" : "awaiting approval" };
    }
    Object.assign(slot, { fenceIntent: { reason: "failback", target, seconds: null }, phase: "fencing",
      failbackPending: null, reason: "Waiting for proof the old executor cannot act before returning to a higher-ranked stage." });
    audit(state, session, slot, "fence intent", { checkpoint: slot.checkpoint.id, reason: "failback " + policy, target });
    return { fencing: true, policy, target };
  }

  const approveReturn = change(async (state, input) => {
    const { session, slot } = selected(state, input);
    if (input.approve !== true) throw Error("Approve the return at the saved checkpoint.");
    if (!slot.failbackPending) throw Error("No failback is waiting for approval.");
    return planReturn(state, session, slot, true);
  });

  async function failback(input) {
    const decision = await approveReturn(input);
    return decision.fencing ? completeReturn(input, decision) : decision;
  }

  async function recover(input) {
    await beginFence(input);
    return finishFence(input);
  }

  // Persist the fence intent before touching the executor. Resuming that
  // intent still requires definitive quiescence before admitting a replacement.
  const beginFence = change((state, input) => {
    const { session, slot } = selected(state, input);
    if (slot.phase === "fencing") return;
    if (slot.phase !== "active" || !slot.attempt || slot.checkpoint?.epoch !== slot.epoch) {
      throw Error("An active executor and its durable checkpoint are required.");
    }
    if (!["quota", "context", "deadline", "transient"].includes(input.reason) ||
        (input.reason === "deadline" && now() - slot.ownedAt < contextAge)) throw Error("This replacement boundary is not due.");
    if (input.reason === "transient" && (!Number.isInteger(input.seconds) || input.seconds < 1 || input.seconds > 3600)) {
      throw Error("Enter the fixture retry delay in seconds (1–3600).");
    }
    const { candidates } = resolve(state.config, session.workflow, slot.role);
    if (input.reason === "quota") {
      const current = candidates.find(row => row.deployment.id === slot.attempt.deployment);
      const scopes = [`deployment:${current.deployment.id}:${current.deployment.revision}`,
        ...current.account.buckets.map(bucket => "bucket:" + bucket)];
      if (!state.observations.some(row => scopes.includes(row.scope) && row.status === "unavailable" && row.expiresAt > now())) {
        throw Error("Record current, scoped quota evidence before replacing this executor.");
      }
    }
    slot.fenceIntent = { reason: input.reason, seconds: input.seconds ?? null };
    slot.phase = "fencing";
    slot.reason = "Waiting for proof the old executor cannot act.";
    audit(state, session, slot, "fence intent", { checkpoint: slot.checkpoint.id, reason: input.reason });
  });

  const finishFence = change(async (state, input) => {
    const { session, slot } = selected(state, input);
    if (slot.phase !== "fencing" || !slot.fenceIntent) throw Error("There is no pending fence operation.");
    input = slot.fenceIntent;
    const { route, candidates } = resolve(state.config, session.workflow, slot.role);
    if (!await adapter.quiesce(slot.attempt)) throw Error("The old executor could not be fenced.");
    const same = !["quota", "failback"].includes(input.reason);
    slot.preference = input.reason === "failback" ? input.target : same ? slot.attempt.deployment : null;
    if (input.reason === "transient") {
      const candidate = candidates.find(row => row.deployment.id === slot.attempt.deployment);
      const scope = "deployment:" + candidate.deployment.id + ":" + candidate.deployment.revision;
      const attempts = slot.transient?.scope === scope ? slot.transient.attempts + 1 : 1;
      const time = now();
      const retryAt = time + input.seconds * 1000;
      slot.transient = { scope, attempts };
      if (attempts <= route.retryLimit) slot.retryAt = retryAt;
      else {
        slot.preference = null;
        state.observations = state.observations.filter(row => row.scope !== scope);
        state.observations.push({ scope, status: "unavailable", observedAt: time, expiresAt: retryAt,
          verified: true, retryAt, source: "fixture" });
      }
    } else slot.transient = null;
    slot.attempt = null;
    slot.fenceIntent = null;
    slot.failbackPending = null;
    slot.phase = "handoff";
    slot.reason = "Old fixture executor fenced. Resume from the saved checkpoint.";
    audit(state, session, slot, "executor fenced", { checkpoint: slot.checkpoint.id, reason: input.reason });
  });

  const retire = change(async (state, input) => {
    const session = find(state.sessions, input.session);
    const historical = session && historicalSession(session);
    if (!session || session.terminal || session.revision !== input.previous ||
        (!historical && session.roles.some(slot => slot.intent || slot.attempt))) throw Error("Resolve or fence all executors before closing the session.");
    // Closing a historical record is an acknowledgement only: its receipts stay as recorded.
    session.terminal = true;
    for (const slot of session.roles) audit(state, session, slot, historical ? "historical record closed" : "session closed");
  });

  const migrate = change(async state => {
    if (state.legacy) return;
    const library = await storage.get("delivery-control-settings-v1");
    const route = await storage.get("delivery-control-route-v1");
    state.legacy = {
      importedAt: now(),
      presets: Array.isArray(library?.presets) ? library.presets.map(row => ({
        name: row.name, revision: row.revision, trigger: row.trigger, policy: row
      })) : [],
      reservation: route ? { mode: route.mode, target: route.target, receipt: route.receipt } : null,
    };
  });

  if (configurationOnly) return { read, save, archive: remove, migrate };
  return { read, save, archive: remove, assign, observe, dispatch, reconcile, checkpoint, recover, failback, waitFor, wake, retire, migrate };
}
