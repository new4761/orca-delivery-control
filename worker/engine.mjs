import { randomUUID } from "node:crypto";
import { migrate } from "./migration.mjs";

export const storeKey = "delivery-control-vnext";
export const handoffBlocker = "Orca does not expose native context handoff to plugins.";
const defaults = ["quota", "rate-limit", "service"];
const failureClasses = [...defaults, "context-limit"];
const identity = row => JSON.stringify([row.hostId, row.workspaceId, row.id]);
const matches = (row, binding) => row.hostId === binding.hostId &&
  row.workspaceId === binding.workspaceId && row.id === binding.activeSessionId;
const version = preset => preset.revisions.at(-1);
const require = (valid, message) => { if (!valid) throw new Error(message); };

function field(value, message) {
  require(typeof value === "string" && value.trim().length > 0 &&
    value.trim().length <= 100 && !/[\x00-\x1f\x7f]/.test(value), message);
  return value.trim();
}

function support(stage, profiles) {
  const profile = profiles.find(row => row.id === stage.agentProfileId);
  if (!profile) return "Agent not installed on this host";
  if (stage.model && !profile.models?.includes(stage.model)) return "Model selection is unverified";
  if (stage.effort && !profile.efforts?.includes(stage.effort)) return "Effort selection is unverified";
  return null;
}

function validateStages(input, profiles) {
  require(Array.isArray(input) && input.length > 0, "Add a primary stage.");
  const stageIds = new Set();
  return input.map((item, index) => {
    require(item && typeof item === "object", "Invalid stage " + (index + 1) + ".");
    const stage = {
      id: item.id == null ? randomUUID() : field(item.id, "Invalid stage identity."),
      role: field(item.role, "Enter a role for stage " + (index + 1) + "."),
      agentProfileId: field(item.agentProfileId, "Choose an installed agent for stage " + (index + 1) + "."),
      model: item.model == null ? null : field(item.model, "Invalid model."),
      effort: item.effort == null ? null : field(item.effort, "Invalid effort.")
    };
    if (item.eligibleFailures !== undefined) {
      stage.eligibleFailures = policy({ eligibleFailures: item.eligibleFailures }, false).eligibleFailures;
    }
    require(!stageIds.has(stage.id), "Each stage must have a unique identity.");
    stageIds.add(stage.id);
    const reason = support(stage, profiles);
    require(!reason, "Stage " + (index + 1) + ". " + reason + ".");
    return stage;
  });
}

function policy(input, handoffSupportsContextLimit) {
  const eligible = input?.eligibleFailures ?? defaults;
  require(Array.isArray(eligible) && new Set(eligible).size === eligible.length &&
    eligible.every(value => failureClasses.includes(value)), "Choose supported failure classes.");
  require(!eligible.includes("context-limit") || handoffSupportsContextLimit,
    "Context-limit fallback requires verified context transfer support.");
  return { eligibleFailures: [...eligible], cooldownPolicy: "honor-provider-reset" };
}

function nextStage(revision, binding, discovery, now) {
  const skipped = [];
  for (let index = binding.stageIndex + 1; index < revision.stages.length; index++) {
    const stage = revision.stages[index];
    const availability = discovery.availability?.find(row =>
      row.hostId === binding.hostId && row.profileId === stage.agentProfileId);
    const reason = support(stage, discovery.profiles) ||
      (availability?.retryAfter > now ? "Agent is in cooldown" : null) ||
      (availability?.state === "unavailable" ? "Agent is unavailable" : null);
    if (!reason) return { index, stage, skipped };
    skipped.push({ index, reason });
  }
  return { index: null, stage: null, skipped };
}

export function createEngine({ storage, bridge, now = Date.now }) {
  let pending = Promise.resolve();
  const transact = (action, write = true) => {
    const job = pending.then(async () => {
      let state = await storage.get(storeKey);
      if (!state) {
        state = { schema: 1, presets: [], bindings: [], journal: [], migration: await migrate(storage, now()) };
        await storage.set(storeKey, state);
      }
      require(state.schema === 1, "This store version requires a compatible Delivery Control.");
      const output = await action(state);
      if (write && output !== false) await storage.set(storeKey, state);
      return output;
    });
    pending = job.catch(() => {});
    return job;
  };

  const presetById = (state, id) => state.presets.find(row => row.id === id);
  const pinned = (state, binding) => presetById(state, binding.presetId)?.revisions
    .find(row => row.revision === binding.presetRevision);
  const operationFor = (state, binding) => state.journal.find(row => row.id === binding.operationId);
  const audit = (binding, message, at = now()) => {
    binding.activity = [...binding.activity.slice(-39), { at, message }];
  };
  const route = (state, input) => {
    const binding = state.bindings.find(row => row.routeId === input?.routeId);
    require(binding && binding.generation === input.generation &&
      binding.activeSessionId === input.activeSessionId, "The session route changed. Refresh and try again.");
    require(pinned(state, binding), "The pinned preset revision is missing.");
    return binding;
  };
  const sourceFor = (binding, discovery) => {
    const rows = discovery.sessions.filter(row => matches(row, binding));
    require(rows.length === 1 && rows[0].unique, "The source session has no single verified Orca identity.");
    return rows[0];
  };
  const checkFocus = (discovery, hostId) => {
    require(!discovery.error && !discovery.truncated && discovery.hostId === hostId,
      "A complete session list on the execution host is required.");
  };
  const assertSafeSource = source => {
    require(source.state === "done", "Wait until Orca reports the source session as done.");
  };
  const candidates = (operation, discovery) => discovery.sessions.filter(row =>
    row.hostId === operation.hostId && row.workspaceId === operation.workspaceId &&
    row.profileId === operation.profileId && !operation.baseline.includes(row.id));

  const read = () => transact(async state => {
    const discovery = await bridge.discover();
    const bindings = state.bindings.map(binding => {
      const operation = operationFor(state, binding);
      // Keep internal provider and native transport metadata out of panel responses.
      const preset = pinned(state, binding);
      const next = preset && binding.hostId === discovery.hostId
        ? nextStage(preset, binding, discovery, now()) : null;
      const status = !binding.paused && !operation && next?.skipped.length && !next.stage
        ? "Needs attention" : binding.status;
      return { ...binding, status, preset, next, pending: operation ? {
        id: operation.id, stage: preset?.stages[operation.toStageIndex],
        candidates: candidates(operation, discovery).map(({ id, title, state }) => ({ id, title, state }))
      } : null };
    });
    return { ...discovery, autoBlocker: handoffBlocker, presets: state.presets, bindings,
      migration: { drafts: state.migration.drafts, count: state.migration.archivedKeys.length } };
  }, false);

  const save = input => transact(async state => {
    const { profiles } = await bridge.discover();
    const current = input?.id ? presetById(state, input.id) : null;
    require(!input?.id || (current && !current.archived && version(current).revision === input.revision),
      "The preset changed. Open its latest revision and try again.");
    const name = field(input?.name, "Enter a preset name.");
    require(!state.presets.some(row => row.id !== current?.id && !row.archived &&
      version(row).name.toLowerCase() === name.toLowerCase()), "A preset already has that name.");
    const stages = validateStages(input.stages, profiles);
    const revision = { revision: current ? version(current).revision + 1 : 1, name, stages,
      policy: policy(input.policy, false) };
    if (current) current.revisions.push(revision);
    else state.presets.push({ id: randomUUID(), archived: false, revisions: [revision] });
    state.migration.drafts = state.migration.drafts.filter(draft => draft.id !== input.draftId);
  });

  const archive = input => transact(state => {
    const preset = presetById(state, input?.id);
    require(preset && !preset.archived && version(preset).revision === input.revision,
      "Open the latest preset revision before archiving.");
    preset.archived = true;
  });

  const assign = input => transact(async state => {
    const discovery = await bridge.discover();
    checkFocus(discovery, input?.hostId);
    const session = discovery.sessions.find(row => identity(row) === input.sessionKey);
    require(session?.unique && session.profileId, "Choose an Orca session with a unique identity.");
    const preset = presetById(state, input.presetId);
    require(preset && !preset.archived && version(preset).revision === input.presetRevision,
      "Choose an available preset revision.");
    const revision = version(preset);
    const existing = state.bindings.find(row => matches(session, row));
    require(!state.bindings.some(row => row.hostId === session.hostId && row.workspaceId === session.workspaceId &&
      row.formerSessionIds.includes(session.id)), "This session handed off ownership to a successor.");
    require(!existing?.operationId, "Reconcile the current transfer first.");
    require((existing?.generation ?? 0) === input.generation, "The session route changed. Refresh and try again.");
    const stageIndex = existing?.presetId === preset.id ? existing.stageIndex : 0;
    const stage = revision.stages[stageIndex];
    const current = existing && pinned(state, existing).stages[existing.stageIndex];
    require(stage && stage.agentProfileId === session.profileId &&
      (!stage.model || stage.model === session.model) && (!stage.effort || stage.effort === session.effort),
      "The preset stage must match the running Orca agent and any configured model or effort.");
    require(!existing || existing.presetId !== preset.id || current.id === stage.id,
      "This revision moved or removed the current stage. Assign a different preset to start a new route.");
    const binding = existing ?? { routeId: randomUUID(), hostId: session.hostId, workspaceId: session.workspaceId,
      originSessionId: session.id, activeSessionId: session.id, generation: 0, formerSessionIds: [], activity: [] };
    Object.assign(binding, { presetId: preset.id, presetRevision: revision.revision, stageIndex,
      generation: binding.generation + 1, assignedAt: now(), enabled: false, paused: false,
      status: stageIndex + 1 === revision.stages.length ? "No next stage" : "Manual only",
      observation: null, lastFailure: null });
    audit(binding, "Assigned " + revision.name + " · revision " + revision.revision);
    if (!existing) state.bindings.push(binding);
  });

  const pause = input => transact(state => {
    const binding = route(state, input);
    binding.enabled = false;
    binding.paused = true;
    binding.status = binding.operationId ? "Needs reconciliation" : "Paused";
    binding.generation++;
    audit(binding, "Paused");
  });
  const resume = input => transact(state => {
    const binding = route(state, input);
    require(!binding.operationId, "Reconcile the current transfer first.");
    binding.paused = false;
    binding.generation++;
    binding.status = binding.stageIndex + 1 === pinned(state, binding).stages.length ? "No next stage" : "Manual only";
    audit(binding, "Manual routing resumed");
  });

  const prepare = input => transact(async state => {
    const binding = route(state, input);
    const discovery = await bridge.discover();
    checkFocus(discovery, binding.hostId);
    const source = sourceFor(binding, discovery);
    require(!binding.paused && !binding.operationId, "Resume manual routing or reconcile the current transfer.");
    assertSafeSource(source);
    require(source.kind === "terminal", "Native handoff from this Orca session surface is unverified.");
    require(input.ownerStopped === true, "Confirm the source is stopped and supervised work is settled.");
    const revision = pinned(state, binding);
    const allowed = revision.stages[binding.stageIndex].eligibleFailures ?? revision.policy.eligibleFailures;
    require(allowed.includes(input.failureClass), "Verify a terminal failure eligible for this stage.");
    require(!["completed", "cancelled", "approval", "policy", "test-failure", "retry-in-progress", "working", "superseded"]
      .includes(binding.observation?.category), "The latest Orca outcome does not allow a handoff.");
    await bridge.verifyPlace(source);
    const next = nextStage(revision, binding, discovery, now());
    require(next.stage, "No supported next stage is available.");
    require(input.stageId === next.stage.id, "The available target changed. Review the next stage first.");
    const operation = { id: randomUUID(), routeId: binding.routeId, generation: binding.generation,
      hostId: binding.hostId, workspaceId: binding.workspaceId, fromSessionId: source.id,
      toStageIndex: next.index, toStageId: next.stage.id, profileId: next.stage.agentProfileId,
      baseline: discovery.sessions.filter(row => row.workspaceId === binding.workspaceId).map(row => row.id),
      phase: "awaiting-native-handoff", at: now(), failureClass: input.failureClass };
    state.journal.push(operation);
    binding.operationId = operation.id;
    binding.status = "Needs reconciliation";
    audit(binding, "User verified an eligible terminal failure · " + input.failureClass);
    for (const skipped of next.skipped) audit(binding, "Skipped stage " + (skipped.index + 1) + " · " + skipped.reason);
    audit(binding, "Prepared manual handoff to stage " + (next.index + 1));
  });

  const reconcile = input => transact(async state => {
    const binding = route(state, input);
    const operation = operationFor(state, binding);
    require(operation && input.operationId === operation.id && operation.fromSessionId === binding.activeSessionId,
      "This manual transfer is no longer awaiting reconciliation.");
    const discovery = await bridge.discover();
    checkFocus(discovery, binding.hostId);
    const source = sourceFor(binding, discovery);
    const next = candidates(operation, discovery);
    if (input.cancel === true) {
      require(input.confirmed === true && next.length === 0,
        "Confirm the handoff was never started. A possible successor must be reconciled.");
      operation.phase = "cancelled-before-handoff";
      binding.status = binding.paused ? "Paused" : "Manual only";
      audit(binding, "Manual handoff cancelled before execution");
    } else {
      require(input.confirmed === true, "Confirm native context delivery and exclusive ownership.");
      assertSafeSource(source);
      await bridge.verifyPlace(source);
      const target = next.length === 1 && next[0].id === input.targetId ? next[0] : null;
      const stage = pinned(state, binding).stages[operation.toStageIndex];
      require(target?.unique && stage.id === operation.toStageId &&
        (!stage.model || stage.model === target.model) && (!stage.effort || stage.effort === target.effort),
        "Orca must list one new matching successor in the source workspace.");
      require(!state.bindings.some(row => matches(target, row) ||
        (row.hostId === target.hostId && row.workspaceId === target.workspaceId &&
        row.formerSessionIds.includes(target.id))), "The successor already has ownership history.");
      await bridge.verifyPlace(target);
      binding.formerSessionIds.push(binding.activeSessionId);
      binding.activeSessionId = target.id;
      binding.stageIndex = operation.toStageIndex;
      binding.observation = null;
      binding.assignedAt = now();
      binding.status = binding.paused ? "Paused" : binding.stageIndex + 1 === pinned(state, binding).stages.length
        ? "No next stage" : "Manual only";
      operation.phase = "user-confirmed";
      operation.toSessionId = target.id;
      audit(binding, "User confirmed native context delivery to stage " + (binding.stageIndex + 1));
    }
    operation.resolvedAt = now();
    binding.operationId = null;
    binding.generation++;
  });

  const observe = event => transact(state => {
    const binding = state.bindings.find(row => matches(event, row));
    if (!binding || event.at <= binding.assignedAt || event.at <= (binding.observation?.at ?? 0)) return false;
    const revision = pinned(state, binding);
    if (!revision || revision.stages[binding.stageIndex].agentProfileId !== event.profileId) return false;
    binding.observation = { at: event.at, category: event.category, source: event.source };
    if (event.category === "unknown-failure") binding.lastFailure = { at: event.at, message: event.message };
    audit(binding, event.message, event.at);
    // The public Orca event has no turn identifier or recoverable provider error class.
    // Even a main-agent failure cannot authorize a transfer.
    return true;
  });

  return { read, save, archive, assign, pause, resume, prepare, reconcile, observe };
}
