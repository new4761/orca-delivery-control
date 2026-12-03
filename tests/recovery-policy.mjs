// Issue #6: the pinned recovery policy and stage instructions drive the fixture controller.
import test from "node:test";
import assert from "node:assert/strict";
import { createSessionRouting, failbackDwell, fixtureAdapter } from "../worker/session-routing.mjs";

const skills = ["workspace", "tools", "checkpoint", "fence", "coordinate"];
const minute = 60_000;

async function setup({ quiesce } = {}) {
  const data = new Map();
  const storage = { async get(key) { return structuredClone(data.get(key)); },
    async set(key, value) { data.set(key, structuredClone(value)); } };
  let time = 100_000;
  const now = () => time;
  const adapter = () => {
    const base = fixtureAdapter(storage);
    return quiesce ? { ...base, quiesce: receipt => quiesce(receipt, base) } : base;
  };
  const api = createSessionRouting({ storage, now, adapter: adapter() });
  const save = (kind, value, previous = 0) => api.save({ kind, value: { label: value.id, ...value }, previous });
  await save("provider", { id: "custom", adapter: "fixture" });
  await save("account", { id: "account-a", provider: "custom", buckets: ["pool-a"] });
  await save("account", { id: "account-b", provider: "custom", buckets: ["pool-b"] });
  for (const [id, account] of [["primary", "account-a"], ["fallback", "account-b"]]) {
    await save("deployment", { id, model: "custom/" + id, account, host: "fixture-host", efforts: ["high"], capabilities: skills });
  }
  const route = (id, recovery, extra = {}, previous = 0) => save("route", {
    id, recovery, unknown: "hold", retryLimit: 1, instructions: extra.instructions ?? "",
    candidates: [
      { deployment: "primary", revision: 1, effort: "high", enabled: true, notes: extra.primaryNotes },
      { deployment: "fallback", revision: 1, effort: "high", enabled: true, notes: extra.fallbackNotes },
    ] }, previous);
  const observe = (deployment, status, minutes = 60) => api.observe({ deployment, revision: 1, status, minutes });
  const slot = async (session, role = "single") =>
    (await api.read()).sessions.find(row => row.id === session).roles.find(row => row.role === role);
  const args = async (session, role = "single") => ({ session, role, epoch: (await slot(session, role)).epoch });
  // Primary is out of quota, so the role starts on the fallback stage.
  async function onFallback(session, role = "single") {
    await observe("primary", "unavailable");
    await observe("fallback", "available");
    assert.equal(await api.dispatch(await args(session, role)), "active");
    assert.equal((await slot(session, role)).attempt.deployment, "fallback");
  }
  const checkpoint = async (session, role = "single", boundary = "b" + time) =>
    api.checkpoint({ ...await args(session, role), boundary });
  return { api, save, route, observe, slot, args, onFallback, checkpoint, advance(ms) { time += ms; } };
}

async function single(s, recovery, extra) {
  await s.route("chain", recovery, extra);
  await s.save("workflow", { id: "flow", mode: "single", single: { route: "chain", revision: 1 } });
  await s.api.assign({ id: "one", label: "one", workflow: { id: "flow", revision: 1 }, task: "task-one",
    worktree: "tree-one", fixture: true });
}

test("Safe switches exactly once at the proven boundary under one fake timeline", async () => {
  const s = await setup();
  await single(s, "safe");
  await s.onFallback("one");
  await s.observe("primary", "available");
  // Inside the dwell window: no switch.
  s.advance(minute);
  assert.equal((await s.checkpoint("one")).reason, "failback cooldown");
  s.advance(failbackDwell);
  // Busy work (an open wait) prevents a switch.
  await s.api.waitFor({ ...await s.args("one"), kind: "ci", target: "build-7" });
  assert.equal((await s.checkpoint("one")).reason, "no proven checkpoint boundary");
  await s.api.wake({ ...await s.args("one"), kind: "ci", target: "build-7", event: "ci-done", verifiedFixture: true });
  // Unknown higher-rank availability prevents a switch.
  await s.observe("primary", "unknown");
  assert.equal((await s.checkpoint("one")).reason, "no higher-ranked stage with fresh availability");
  await s.observe("primary", "available");
  const switched = await s.checkpoint("one");
  assert.deepEqual(switched, { returned: true, policy: "safe", target: "primary" });
  assert.equal((await s.slot("one")).phase, "handoff");
  assert.equal(await s.api.dispatch(await s.args("one")), "active");
  const now = await s.slot("one");
  assert.equal(now.attempt.deployment, "primary");
  assert.ok(now.attempt.checkpoint, "the replacement resumes from the saved checkpoint");
  s.advance(failbackDwell);
  assert.equal((await s.checkpoint("one")).returned, false, "already on the primary: no second switch");
  const fenced = (await s.api.read()).journal.filter(row => row.type === "executor fenced");
  assert.equal(fenced.length, 1);
});

test("Manual waits for explicit approval at the same boundary", async () => {
  const s = await setup();
  await single(s, "manual");
  await s.onFallback("one");
  await s.observe("primary", "available");
  s.advance(failbackDwell);
  const waiting = await s.checkpoint("one");
  assert.equal(waiting.reason, "awaiting approval");
  const slot = await s.slot("one");
  assert.equal(slot.phase, "active");
  assert.equal(slot.failbackPending.target, "primary");
  assert.ok((await s.api.read()).watchdog.due.some(item => item.reason === "failback awaiting approval"));
  // A later checkpoint renews the request at the new boundary; approval applies there.
  const stale = { ...await s.args("one"), approve: true };
  await s.checkpoint("one", "single", "later");
  const approved = await s.api.failback(stale);
  assert.deepEqual(approved, { returned: true, policy: "manual", target: "primary" });
  assert.equal(await s.api.dispatch(await s.args("one")), "active");
  assert.equal((await s.slot("one")).attempt.deployment, "primary");
  await assert.rejects(s.api.failback({ ...await s.args("one"), approve: true }), /No failback is waiting/);
});

test("Stay leaves an eligible incumbent alone", async () => {
  const s = await setup();
  await single(s, "stay");
  await s.onFallback("one");
  await s.observe("primary", "available");
  s.advance(failbackDwell * 3);
  assert.equal((await s.checkpoint("one")).reason, "stay on the current stage");
  assert.equal((await s.slot("one")).attempt.deployment, "fallback");
  assert.equal((await s.slot("one")).failbackPending ?? null, null);
  await assert.rejects(s.api.failback({ ...await s.args("one"), approve: true }), /No failback is waiting/);
});

test("an incomplete fence keeps the checkpoint and the incumbent until the fence is verified", async () => {
  let fenceWorks = false;
  const s = await setup({ quiesce: async (receipt, base) => fenceWorks && base.quiesce(receipt) });
  await single(s, "safe");
  await s.onFallback("one");
  await s.observe("primary", "available");
  s.advance(failbackDwell);
  const result = await s.checkpoint("one", "single", "boundary-b");
  assert.equal(result.returned, false);
  assert.match(result.reason, /not yet fenced/);
  let slot = await s.slot("one");
  // The checkpoint and the fence intent are durable; the incumbent is not replaced.
  assert.equal(slot.checkpoint.boundary, "boundary-b");
  assert.deepEqual([slot.phase, slot.attempt.deployment, slot.fenceIntent.reason], ["fencing", "fallback", "failback"]);
  assert.ok((await s.api.read()).watchdog.due.some(item => item.reason === "executor fence"));
  await assert.rejects(s.api.dispatch(await s.args("one")), /cannot dispatch/);
  // Verifying the fence later completes the same return.
  fenceWorks = true;
  await s.api.recover(await s.args("one"));
  slot = await s.slot("one");
  assert.deepEqual([slot.phase, slot.preference], ["handoff", "primary"]);
  assert.equal(await s.api.dispatch(await s.args("one")), "active");
  assert.equal((await s.slot("one")).attempt.deployment, "primary");
});

test("Manual approval applies only to the stage that was shown", async () => {
  const s = await setup();
  await s.save("deployment", { id: "middle", model: "custom/middle", account: "account-b", host: "fixture-host",
    efforts: ["high"], capabilities: skills });
  await s.save("route", { id: "three", recovery: "manual", unknown: "hold", retryLimit: 1, instructions: "", candidates: [
    { deployment: "primary", revision: 1, effort: "high", enabled: true },
    { deployment: "middle", revision: 1, effort: "high", enabled: true },
    { deployment: "fallback", revision: 1, effort: "high", enabled: true }] });
  await s.save("workflow", { id: "flow3", mode: "single", single: { route: "three", revision: 1 } });
  await s.api.assign({ id: "m", label: "m", workflow: { id: "flow3", revision: 1 }, task: "t-m", worktree: "w-m", fixture: true });
  await s.observe("primary", "unavailable");
  await s.observe("middle", "unavailable");
  await s.observe("fallback", "available");
  await s.api.dispatch(await s.args("m"));
  await s.observe("middle", "available");
  s.advance(failbackDwell);
  assert.equal((await s.checkpoint("m")).target, "middle");
  // Before approval, a higher stage recovers. Approving must not silently move there.
  await s.observe("primary", "available");
  const again = await s.api.failback({ ...await s.args("m"), approve: true });
  assert.deepEqual([again.returned, again.target, again.reason], [false, "primary", "the eligible stage changed; approve again"]);
  assert.equal((await s.slot("m")).phase, "active");
  const approved = await s.api.failback({ ...await s.args("m"), approve: true });
  assert.deepEqual(approved, { returned: true, policy: "manual", target: "primary" });
});

test("an edit after pinning does not change the assigned revision's policy", async () => {
  const s = await setup();
  await single(s, "safe");
  // Revision 2 switches the preset to Stay. The session stays pinned to revision 1.
  await s.route("chain", "stay", {}, 1);
  await s.onFallback("one");
  await s.observe("primary", "available");
  s.advance(failbackDwell);
  assert.equal((await s.checkpoint("one")).policy, "safe");
  assert.equal((await s.slot("one")).phase, "handoff");
});

test("leader and worker apply their own pinned policy and stage instructions", async () => {
  const s = await setup();
  await s.route("lead-route", "safe", { instructions: "Coordinate only.", primaryNotes: "Lead on primary.",
    fallbackNotes: "Lead on fallback." });
  await s.route("work-route", "stay", { instructions: "Implement the slice.", primaryNotes: "Work on primary.",
    fallbackNotes: "Work on fallback." });
  await s.save("workflow", { id: "team", mode: "leader_worker", workers: 1,
    leader: { route: "lead-route", revision: 1 }, worker: { route: "work-route", revision: 1 } });
  await s.api.assign({ id: "team-one", label: "team", workflow: { id: "team", revision: 1 }, task: "lead-task",
    worktree: "lead-tree", workerTask: "work-task", workerWorktree: "work-tree", fixture: true });
  await s.onFallback("team-one", "leader");
  assert.equal(await s.api.dispatch(await s.args("team-one", "worker")), "active");
  const leader = (await s.slot("team-one", "leader")).attempt;
  const worker = (await s.slot("team-one", "worker")).attempt;
  assert.deepEqual([leader.instructions, leader.stageInstructions], ["Coordinate only.", "Lead on fallback."]);
  assert.deepEqual([worker.instructions, worker.stageInstructions], ["Implement the slice.", "Work on fallback."]);

  await s.observe("primary", "available");
  s.advance(failbackDwell);
  assert.equal((await s.checkpoint("team-one", "leader")).returned, true);
  assert.equal((await s.checkpoint("team-one", "worker")).returned, false);
  assert.equal(await s.api.dispatch(await s.args("team-one", "leader")), "active");
  const returned = (await s.slot("team-one", "leader")).attempt;
  assert.deepEqual([returned.deployment, returned.stageInstructions], ["primary", "Lead on primary."]);
  assert.equal((await s.slot("team-one", "worker")).attempt.deployment, "fallback");
});
