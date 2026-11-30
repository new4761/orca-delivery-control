import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createEngine, storeKey } from "../worker/engine.mjs";
import { createOrcaBridge } from "../worker/orca.mjs";

const local = "local";
const profiles = ["alpha", "beta", "gamma", "other"].map(id => ({ id, name: id, manualOnly: true }));
const session = (id, profileId, extra) => {
  const row = { id: "orca_session_id:" + id, profileId, hostId: local, workspaceId: "disposable",
    title: id, workspace: "Disposable", state: "done", kind: "terminal", unique: true, ...extra };
  return { ...row, key: JSON.stringify([row.hostId, row.workspaceId, row.id]) };
};
const stages = (...ids) => ids.map((agentProfileId, index) => ({ id: "stage-" + index, role: "Role " + index, agentProfileId }));
const makeStore = (entries = []) => {
  const map = new Map(entries);
  return { async get(key) { return structuredClone(map.get(key)); },
    async set(key, value) { map.set(key, structuredClone(value)); } };
};
function setup(entries = []) {
  let clock = 1_000;
  const rows = [session("source", "alpha"), session("independent", "alpha")];
  const snapshot = { sessions: rows, profiles: [...profiles], hostId: local, truncated: false };
  const bridge = { discover: async () => snapshot, verifyPlace: async () => {} };
  const storage = makeStore(entries);
  const restart = () => createEngine({ storage, bridge, now: () => ++clock });
  return { engine: restart(), restart, snapshot, storage, rows };
}
async function assign(engine, row, preset, generation = 0) {
  await engine.assign({ hostId: row.hostId, sessionKey: row.key, generation, presetId: preset.id,
    presetRevision: preset.revisions.at(-1).revision });
}
const prepare = (engine, row) => engine.prepare({
  ...row, stageId: row.next.stage.id, ownerStopped: true, failureClass: "quota"
});
const reconcile = (engine, row, target) =>
  engine.reconcile({ ...row, operationId: row.pending.id, targetId: target.id, confirmed: true });

test("A1: CRUD, positional stage order, duplicate, 1/2/3/5/73 stages and worker restart", async () => {
  const { engine, restart } = setup();
  for (const count of [1, 2, 3, 5, 73]) {
    await engine.save({ name: "Preset " + count, stages: stages(...Array(count).fill("alpha")) });
  }
  assert.deepEqual((await restart().read()).presets.map(preset => preset.revisions[0].stages.length), [1, 2, 3, 5, 73]);
  const [, preset] = (await engine.read()).presets;
  const order = [...preset.revisions[0].stages].reverse();
  await engine.save({ name: "Renamed", id: preset.id, revision: 1, stages: order });
  await engine.save({ name: "Renamed copy", stages: order });
  const updated = (await restart().read()).presets[1];
  assert.deepEqual(updated.revisions[1].stages.map(row => row.id), ["stage-1", "stage-0"]);
  assert.equal(updated.revisions[0].name, "Preset 2");
  await assert.rejects(engine.save({ name: "Missing stage", stages: [] }), /primary/);
  await assert.rejects(engine.save({ name: "Missing profile", stages: stages("missing") }), /not installed/);
  await assert.rejects(engine.save({ name: "Bad effort", stages: [{ ...order[0], effort: "maximum" }] }), /unverified/);
  await assert.rejects(engine.save({ name: "Renamed", stages: order }), /already/);
  await assert.rejects(engine.save({ name: "Stale", id: preset.id, revision: 1, stages: order }), /changed/);
  await engine.archive({ id: preset.id, revision: 2 });
  assert.equal((await restart().read()).presets[1].archived, true);
});

test("A2/A3: independent pins govern target selection across revisions, reassignment and archive", async () => {
  const { engine, rows } = setup();
  await engine.save({ name: "One", stages: stages("alpha", "beta") });
  await engine.save({ name: "Two", stages: stages("alpha", "other") });
  const [one, two] = (await engine.read()).presets;
  await assign(engine, rows[0], one);
  await assign(engine, rows[1], two);
  await engine.save({ id: one.id, revision: 1, name: "One", stages: stages("alpha", "gamma") });
  let state = await engine.read();
  assert.deepEqual(state.bindings.map(row => [row.presetRevision, row.next.stage.agentProfileId]), [[1, "beta"], [1, "other"]]);
  await assign(engine, rows[0], state.presets[0], state.bindings[0].generation);
  state = await engine.read();
  assert.deepEqual(state.bindings.map(row => [row.presetRevision, row.next.stage.agentProfileId]), [[2, "gamma"], [1, "other"]]);
  await assert.rejects(engine.prepare({ ...state.bindings[0], stageId: "unassigned", ownerStopped: true,
    failureClass: "quota" }), /target changed/);
  await prepare(engine, state.bindings[0]);
  assert.equal((await engine.read()).bindings[0].pending.stage.agentProfileId, "gamma");
  await engine.archive({ id: two.id, revision: 1 });
  assert.equal((await engine.read()).bindings[1].next.stage.agentProfileId, "other");
  await assert.rejects(assign(engine, rows[1], two, 1), /available/);
});

test("A7/A9: one reservation, restart, two forward hops, no stale owner or duplicate successor", async () => {
  const { engine, restart, rows, storage } = setup();
  await engine.save({ name: "Three stages", stages: stages("alpha", "beta", "gamma") });
  const [preset] = (await engine.read()).presets;
  await assign(engine, rows[0], preset);
  const { bindings: [source] } = await engine.read();
  const contenders = await Promise.allSettled([prepare(engine, source), prepare(engine, source)]);
  assert.deepEqual(contenders.map(row => row.status), ["fulfilled", "rejected"]);
  const next = restart();
  const { bindings: [pending] } = await next.read();
  assert.equal(pending.status, "Needs reconciliation");
  assert.equal(pending.pending.candidates.length, 0);
  assert.equal((await storage.get(storeKey)).journal.length, 1);
  await assert.rejects(assign(next, rows[0], preset, pending.generation), /Reconcile/);
  const successor = session("successor", "beta");
  rows.push(successor);
  await reconcile(next, pending, successor);
  let { bindings: [owned] } = await restart().read();
  assert.equal(owned.routeId, source.routeId);
  assert.equal(owned.presetRevision, source.presetRevision);
  assert.equal(owned.stageIndex, 1);
  assert.equal(owned.activeSessionId, successor.id);
  assert.equal(owned.next.stage.agentProfileId, "gamma");
  await assert.rejects(reconcile(next, pending, successor), /changed/);
  await assert.rejects(assign(next, rows[0], preset), /handed off/);
  assert.equal(await next.observe({ ...rows[0], at: 10_000, category: "unknown-failure" }), false);
  await prepare(next, owned);
  owned = (await next.read()).bindings[0];
  const third = session("third", "gamma");
  rows.push(third);
  await reconcile(next, owned, third);
  const { bindings: [last] } = await restart().read();
  assert.equal(last.stageIndex, 2);
  assert.equal(last.presetRevision, 1);
  assert.equal(last.activeSessionId, third.id);
  assert.equal(last.next.stage, null);
  assert.equal(last.status, "No next stage");
});

test("A8/A9: block active or unsupported source and unknown successor, persist pause during transfer", async () => {
  const { engine, restart, rows } = setup();
  rows.push(session("already-existed", "beta"));
  await engine.save({ name: "Route", stages: stages("alpha", "beta") });
  const [preset] = (await engine.read()).presets;
  await assign(engine, rows[0], preset);
  let { bindings: [binding] } = await engine.read();
  rows[0].state = "working";
  await assert.rejects(prepare(engine, binding), /source session as done/);
  rows[0].state = "done";
  rows[0].kind = "chat";
  await assert.rejects(prepare(engine, binding), /surface is unverified/);
  rows[0].kind = "terminal";
  await assert.rejects(engine.prepare({ ...binding, stageId: "stage-1" }), /Confirm/);
  await prepare(engine, binding);
  binding = (await restart().read()).bindings[0];
  await assert.rejects(reconcile(engine, binding, rows[2]), /one new matching/);
  await engine.pause(binding);
  binding = (await restart().read()).bindings[0];
  assert.equal(binding.paused, true);
  const successor = session("new", "beta");
  rows.push(successor, session("ambiguous", "beta"));
  await assert.rejects(engine.reconcile({ ...binding, operationId: binding.pending.id, confirmed: true, cancel: true }), /possible successor/);
  await assert.rejects(reconcile(engine, binding, successor), /one new matching/);
  rows.pop();
  await reconcile(engine, binding, successor);
  const [owned] = (await restart().read()).bindings;
  assert.equal(owned.stageIndex, 1);
  assert.equal(owned.status, "Paused");
});

test("A10/A11: supported new profile selected, explicit cooldown skip and status signals never dispatch", async () => {
  const { engine, rows, snapshot, storage } = setup();
  snapshot.profiles.push({ id: "new-cli", name: "New CLI", manualOnly: true });
  snapshot.availability = [{ hostId: local, profileId: "beta", retryAfter: 20_000 }];
  await engine.save({ name: "New route", stages: stages("alpha", "beta", "new-cli") });
  const [preset] = (await engine.read()).presets;
  await assign(engine, rows[0], preset);
  for (const [index, category] of ["completed", "cancelled", "approval", "policy", "test-failure",
    "retry-in-progress", "unknown-failure", "quota"].entries()) {
    const event = { ...rows[0], category, at: 5_000 + index,
      message: "Normalized status", source: "fixture" };
    assert.equal(await engine.observe(event), true);
    assert.equal(await engine.observe(event), false);
  }
  const [binding] = (await engine.read()).bindings;
  assert.equal(binding.enabled, false);
  assert.equal(binding.next.stage.agentProfileId, "new-cli");
  assert.equal(binding.next.skipped[0].reason, "Agent is in cooldown");
  assert.equal((await storage.get(storeKey)).journal.length, 0);
  await engine.pause(binding);
  await assert.rejects(prepare(engine, (await engine.read()).bindings[0]), /Resume/);
  snapshot.profiles.pop();
  const [paused] = (await engine.read()).bindings;
  await engine.resume(paused);
  assert.equal((await engine.read()).bindings[0].status, "Needs attention");
});

test("Manual handoff checks the pinned stage's failure policy and the latest Orca outcome", async () => {
  const { engine, restart, rows, storage } = setup();
  const route = stages("alpha", "beta");
  route[0].eligibleFailures = ["service"];
  await engine.save({ name: "Stage policy", stages: route });
  const snapshot = await restart().read();
  assert.deepEqual(snapshot.presets[0].revisions[0].stages[0].eligibleFailures, ["service"]);
  assert.equal(snapshot.presets[0].revisions[0].stages[1].eligibleFailures, undefined);
  await assign(engine, rows[0], snapshot.presets[0]);
  const [binding] = (await engine.read()).bindings;
  await engine.save({ id: snapshot.presets[0].id, revision: 1, name: "Stage policy", stages: stages("alpha", "beta") });
  await assert.rejects(prepare(engine, binding), /eligible for this stage/);
  const confirm = () => engine.prepare({ ...binding, stageId: binding.next.stage.id, ownerStopped: true,
    failureClass: "service" });
  for (const [index, category] of ["completed", "cancelled", "approval", "test-failure"].entries()) {
    await engine.observe({ ...rows[0], category, at: 5_000 + index, message: category, source: "fixture" });
    await assert.rejects(confirm(), /latest Orca outcome/);
  }
  assert.equal((await storage.get(storeKey)).journal.length, 0);
  await engine.observe({ ...rows[0], category: "unknown-failure", at: 5_100,
    message: "Orca reported a failure", source: "fixture" });
  await confirm();
  const [pending] = (await restart().read()).bindings;
  assert.equal(pending.presetRevision, 1);
  assert.equal(pending.stageIndex, 0);
  assert.equal(pending.lastFailure.message, "Orca reported a failure");
  assert.equal((await storage.get(storeKey)).journal[0].failureClass, "service");
});

test("A12: migration has no samples or active routes, keeps old storage, drafts require primary", async () => {
  const settings = { presets: [
    { name: "Default", revision: 0, workers: [{ agent: "gamma", enabled: true }] },
    { name: "Shift work", revision: 2, workers: [{ agent: "beta", model: "prior", enabled: true }] },
    { name: "shift work", revision: 1, workers: [{ agent: "other", enabled: true }] }] };
  const oldRoute = { mode: "armed", data: "opaque-history" };
  const { engine, storage, restart } = setup([
    ["delivery-control-settings-v1", settings], ["delivery-control-route-v1", oldRoute],
    ["delivery-control-draft-v1", { version: 2, policy: { revision: 1, roles: { worker: { models: [
      { provider_hint: "alpha", enabled: true, rank: 2, alias: "Former option" },
      { provider_hint: "beta", enabled: true, rank: 1 },
    ] } } } }]
  ]);
  const state = await engine.read();
  assert.deepEqual(state.presets, []);
  assert.deepEqual(state.bindings, []);
  assert.deepEqual(state.migration.drafts.map(row => row.name), ["Shift work", "shift work (2)", "Previous routing draft"]);
  assert.deepEqual(state.migration.drafts[2].stages.map(row => row.agentProfileId), ["", "beta", "alpha"]);
  const [draft] = state.migration.drafts;
  assert.equal(draft.stages[0].agentProfileId, "");
  await assert.rejects(engine.save(draft), /changed/);
  await assert.rejects(engine.save({ ...draft, id: null, draftId: draft.id }), /installed agent/);
  await engine.save({ ...draft, id: null, draftId: draft.id,
    stages: [{ ...draft.stages[0], agentProfileId: "alpha" }, draft.stages[1]] });
  assert.equal((await restart().read()).migration.drafts.length, 2);
  assert.deepEqual(await storage.get("delivery-control-route-v1"), oldRoute);
  assert.deepEqual(await storage.get("delivery-control-settings-v1"), settings);
});

test("Orca adapter: explicit local scope, no guessing, ambiguity, terminal status correlation", async () => {
  const terminal = { orcaSessionId: "native", title: "Native", agent: "alpha", kind: "terminal",
    worktreeId: "identity", hostId: local, paneKey: "pane-a", state: "done", updatedAt: 10 };
  let workspace = { id: "identity", hostId: local };
  const agents = [terminal];
  const bridge = createOrcaBridge({ call: async method => method === "workspace.readContext"
    ? { workspaceId: workspace.id } : { workspaces: [workspace] } }, async ([group, action, id]) => {
    assert.equal(group, "agent");
    if (action === "installed") return { agents: profiles };
    if (action === "list") return { agents, truncated: false, hostScope: { hostIds: [local] } };
    assert.equal(id, "orca_session_id:" + terminal.orcaSessionId);
    return { orcaSessionId: id, places: agents };
  });
  const data = await bridge.discover();
  assert.equal(data.sessions[0].focusedWorkspace, true);
  assert.equal(data.sessions[0].model, null);
  await bridge.verifyPlace(data.sessions[0]);
  const payload = { workspaceListId: workspace.id, paneKey: terminal.paneKey, receivedAt: 10, state: "done",
    mainAgent: { outcome: "failure" } };
  assert.equal((await bridge.observe(payload)).category, "unknown-failure");
  assert.equal(await bridge.observe({ ...payload, receivedAt: 9 }), null);
  agents.push({ ...terminal, paneKey: "pane-b" });
  assert.equal((await bridge.discover()).sessions[0].unique, false);
  await assert.rejects(bridge.verifyPlace(data.sessions[0]), /location or state changed/);
  workspace = { ...workspace, hostId: "ssh:remote" };
  assert.match((await bridge.discover()).error, /paired/);
});

test("Real CLI: discover live identities and use two independent binding revisions in disposable storage",
  { skip: process.env.DELIVERY_LIVE_READ !== "1" }, async () => {
    // CLI discovery and decisions are real. The in-memory store is isolated from the
    // installed plugin, all workspace settings and the Orca sessions themselves.
    const bridge = createOrcaBridge({ call: async () => null });
    const data = await bridge.discover();
    assert.equal(data.error, null);
    assert.equal(data.truncated, false);
    assert.equal(data.hostId, "local");
    const sources = data.sessions.filter(row => row.unique &&
      data.profiles.some(profile => profile.id === row.profileId)).slice(0, 2);
    assert.equal(sources.length, 2);
    const source = sources.find(row => row.state === "done");
    if (source) await bridge.verifyPlace(source);
    assert.ok(data.profiles.length >= 2);
    const storage = makeStore();
    const engine = createEngine({ storage, bridge });
    for (const [index, row] of sources.entries()) {
      await engine.save({ name: "Isolated readback " + index, stages: stages(row.profileId, data.profiles[index].id) });
    }
    const presets = (await engine.read()).presets;
    await assign(engine, sources[0], presets[0]);
    await assign(engine, sources[1], presets[1]);
    const restarted = createEngine({ storage, bridge });
    const { bindings } = await restarted.read();
    assert.deepEqual(bindings.map(row => row.presetRevision), [1, 1]);
    assert.deepEqual(bindings.map(row => row.next.stage.agentProfileId), data.profiles.slice(0, 2).map(row => row.id));
    assert.notEqual(bindings[0].routeId, bindings[1].routeId);
    assert.equal(bindings.every(row => !row.enabled), true);
    console.log("Verified local Orca CLI discovery for " + data.sessions.length + " session rows and " +
      data.profiles.length + " installed agent profiles. Two real identities used separate pinned routes in isolated storage.");
  });


test("Actual previous plugin settings: import the backed-up draft into an isolated store",
  { skip: !process.env.DELIVERY_LEGACY_BACKUP }, async () => {
    const persisted = JSON.parse(await readFile(process.env.DELIVERY_LEGACY_BACKUP, "utf8"));
    const { engine, storage } = setup(Object.entries(persisted));
    const state = await engine.read();
    assert.equal(state.presets.length, 0);
    assert.equal(state.bindings.length, 0);
    assert.ok(state.migration.count > 0);
    const draft = state.migration.drafts.find(row => row.name === "Previous routing draft");
    assert.equal(draft.stages[0].agentProfileId, "");
    assert.ok(draft.stages.length > 1);
    for (const [key, value] of Object.entries(persisted)) assert.deepEqual(await storage.get(key), value);
    console.log("Imported one inactive draft from the real backup. Original values matched byte-preserved source.");
  });
