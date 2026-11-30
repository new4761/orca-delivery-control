import test from "node:test";
import assert from "node:assert/strict";
import { createSessionRouting, fixtureAdapter } from "../worker/session-routing.mjs";

const skills = ["workspace", "tools", "checkpoint", "fence", "coordinate"];
const entry = deployment => ({ deployment, revision: 1, effort: "high", enabled: true });

async function setup() {
  const data = new Map();
  const storage = { async get(key) { return structuredClone(data.get(key)); },
    async set(key, value) { data.set(key, structuredClone(value)); } };
  let time = 10_000;
  const now = () => time;
  const restart = () => createSessionRouting({ storage, now });
  const api = restart();
  const save = (kind, value, previous = 0) => api.save({ kind, value: { label: value.id, ...value }, previous });
  await save("provider", { id: "custom", adapter: "fixture" });
  await save("account", { id: "account-a", provider: "custom", buckets: ["shared"] });
  await save("account", { id: "account-b", provider: "custom", buckets: ["scope-b"] });
  for (const [id, account] of [["primary", "account-a"], ["peer", "account-a"], ["fallback", "account-b"]]) {
    await save("deployment", { id, model: "custom/" + id, account, host: "fixture-host", efforts: ["high"], capabilities: skills });
  }
  const route = (id, chain, unknown = "hold", previous = 0) => save("route", {
    id, candidates: chain.map(entry), unknown, retryLimit: 1
  }, previous);
  const workflow = (id, lead, worker, n = 1) => save("workflow", worker ? { id, mode: "leader_worker", workers: 1,
    leader: { route: lead, revision: n }, worker: { route: worker, revision: 1 } }
    : { id, mode: "single", single: { route: lead, revision: n } });
  const assign = (id, workflow) => api.assign({ id, label: id, workflow: { id: workflow, revision: 1 },
    task: "task-" + id, worktree: "tree-" + id, workerTask: "worker-task-" + id, workerWorktree: "worker-tree-" + id, fixture: true });
  const observe = (deployment, status = "available", bucket, minutes = 10) =>
    api.observe({ deployment, revision: 1, status, bucket, minutes });
  const args = (session, role = "single", epoch = 0) => ({ session, role, epoch });
  const slot = async (session, role = "single", service = api) =>
    (await service.read()).sessions.find(row => row.id === session).roles.find(row => row.role === role);
  await route("standard", ["primary", "peer", "fallback"]);
  await workflow("standalone", "standard");
  return { api, storage, data, save, route, workflow, assign, observe, args, slot, restart, advance(ms) { time += ms; } };
}

test("T01–T04 T13 configured provider, multiple models and exact shared quota scope", async () => {
  const s = await setup();
  await s.assign("one", "standalone");
  for (const id of ["primary", "peer", "fallback"]) await s.observe(id);
  await s.observe("primary", "unavailable", "shared");
  assert.equal(await s.api.dispatch(s.args("one")), "active");
  assert.equal((await s.slot("one")).attempt.model, "custom/fallback");
  const decision = (await s.api.read()).journal.find(row => row.type === "launch intent");
  assert.deepEqual(decision.decisions.map(row => row.deployment), ["primary", "peer", "fallback"]);
  assert.deepEqual(decision.decisions.map(row => row.reason), ["quota or cooldown", "quota or cooldown", "selected"]);
  const initial = (await s.slot("one")).attempt;
  await s.api.checkpoint({ ...s.args("one", "single", 1), boundary: "coding" });
  await s.observe("fallback", "unavailable");
  await s.api.recover({ ...s.args("one", "single", 1), reason: "quota" });
  await s.observe("primary", "unknown", "shared");
  assert.equal(await s.api.dispatch(s.args("one", "single", 1)), "active");
  const next = (await s.slot("one")).attempt;
  assert.equal(next.model, "custom/primary");
  assert.equal(next.task, initial.task);
  assert.equal(next.worktree, initial.worktree);
  assert.ok(next.checkpoint);
});

test("T05 T06 T19 leader and worker recover independently and fenced executors cannot act", async () => {
  const s = await setup();
  await s.route("worker-route", ["peer", "fallback"]);
  await s.workflow("team", "standard", "worker-route");
  await s.assign("team-one", "team");
  for (const id of ["primary", "peer", "fallback"]) await s.observe(id);
  await assert.rejects(s.api.dispatch(s.args("team-one", "worker")), /leader state/);
  await s.api.dispatch(s.args("team-one", "leader"));
  await s.api.dispatch(s.args("team-one", "worker"));
  const beforeLeader = await s.slot("team-one", "leader");
  const beforeWorker = await s.slot("team-one", "worker");
  assert.notEqual(beforeLeader.attempt.worktree, beforeWorker.attempt.worktree);
  const worker = s.args("team-one", "worker", 1);
  await s.api.checkpoint({ ...worker, boundary: "implementation" });
  await s.observe("peer", "unavailable");
  await s.api.recover({ ...worker, reason: "quota" });
  await s.restart().dispatch(worker);
  const afterWorker = await s.slot("team-one", "worker");
  assert.equal(afterWorker.attempt.model, "custom/fallback");
  assert.deepEqual(await s.slot("team-one", "leader"), beforeLeader);
  const leader = s.args("team-one", "leader", 1);
  await s.api.checkpoint({ ...leader, boundary: "planning" });
  await s.observe("primary", "unavailable", "shared");
  await s.api.recover({ ...leader, reason: "quota" });
  await s.restart().dispatch(leader);
  assert.deepEqual(await s.slot("team-one", "worker"), afterWorker);
  assert.equal((await s.slot("team-one", "leader")).attempt.role, "leader");
  assert.equal(await fixtureAdapter(s.storage).canAct(beforeLeader.attempt, 1), false);
  assert.equal(await fixtureAdapter(s.storage).canAct(beforeWorker.attempt, 1), false);
  assert.equal(await fixtureAdapter(s.storage).canAct(afterWorker.attempt, 2), true);
});

test("T07–T11 exact pins across edits and restart, reservation and missing reference hold", async () => {
  const s = await setup();
  await s.assign("old", "standalone");
  await s.route("standard", ["fallback"], "hold", 1);
  await s.workflow("second", "standard", null, 2);
  await s.assign("new", "second");
  await s.observe("primary"); await s.observe("fallback");
  await s.restart().dispatch(s.args("old"));
  await s.restart().dispatch(s.args("new"));
  assert.equal((await s.slot("old")).attempt.model, "custom/primary");
  assert.equal((await s.slot("new")).attempt.model, "custom/fallback");
  await assert.rejects(s.api.assign({ id: "other", label: "Other", fixture: true, task: "task-old", worktree: "other-tree",
    workflow: { id: "standalone", revision: 1 } }), /reserved/);
  await assert.rejects(s.api.assign({ id: "native", fixture: false }), /Native launches run through Orca/);
  await s.assign("missing", "standalone");
  await s.api.archive({ kind: "route", id: "standard", revision: 2 });
  await assert.rejects(s.assign("archived", "standalone"), /unavailable/);
  const key = [...s.data.keys()].find(key => key === "delivery-control-session-routing-v1");
  const broken = s.data.get(key);
  broken.config.routes = broken.config.routes.filter(row => row.id !== "standard" || row.revision !== 1);
  assert.equal(await s.api.dispatch(s.args("missing")), "waiting or held");
  assert.match((await s.slot("missing")).reason, /Pinned routing preset revision/);
});

test("T12 unknown hold, skip and bounded shared probe across restarts", async () => {
  const s = await setup();
  await s.assign("one", "standalone");
  await s.observe("fallback");
  await s.api.dispatch(s.args("one"));
  assert.equal((await s.slot("one")).phase, "waiting");
  await s.route("skip-route", ["primary", "fallback"], "skip");
  await s.workflow("skips", "skip-route");
  await s.assign("skipped", "skips");
  await s.api.dispatch(s.args("skipped"));
  assert.equal((await s.slot("skipped")).attempt.deployment, "fallback");
  await s.route("probe-route", ["primary"], "probe");
  await s.workflow("probes", "probe-route");
  await s.assign("first", "probes");
  await s.assign("second", "probes");
  await s.api.dispatch(s.args("first"));
  assert.equal((await s.slot("first")).phase, "active");
  await s.restart().dispatch(s.args("second"));
  assert.equal((await s.slot("second")).phase, "waiting");
  s.advance(15 * 60_000 + 1);
  await s.restart().dispatch(s.args("second"));
  assert.equal((await s.slot("second")).phase, "active");
});

test("T14–T16 transient retry delay, same-model context and four-hour rotation", async () => {
  const s = await setup();
  await s.assign("one", "standalone");
  await s.observe("primary", "available", null, 600);
  await s.observe("peer", "available", null, 600);
  await s.api.dispatch(s.args("one"));
  const checkpoint = epoch => s.api.checkpoint({ ...s.args("one", "single", epoch), boundary: "implementation" });
  const recover = (epoch, reason) => s.api.recover({ ...s.args("one", "single", epoch), reason, seconds: 60 });
  await checkpoint(1);
  await assert.rejects(recover(1, "deadline"), /boundary/);
  await recover(1, "transient");
  await assert.rejects(s.api.dispatch(s.args("one", "single", 1)), /cannot dispatch/);
  s.advance(60_001);
  await s.api.dispatch(s.args("one", "single", 1));
  assert.equal((await s.slot("one")).attempt.model, "custom/primary");
  await checkpoint(2);
  await recover(2, "transient");
  await s.api.dispatch(s.args("one", "single", 2));
  assert.equal((await s.slot("one")).attempt.model, "custom/peer");
  await checkpoint(3);
  s.advance(4 * 60 * 60_000);
  await recover(3, "deadline");
  await s.api.dispatch(s.args("one", "single", 3));
  assert.equal((await s.slot("one")).attempt.model, "custom/peer");
  await checkpoint(4);
  await recover(4, "context");
  await s.api.dispatch(s.args("one", "single", 4));
  assert.equal((await s.slot("one")).attempt.model, "custom/peer");
});

test("T20 T29 ambiguous launch reconciles from a durable effect; mismatch remains held", async () => {
  const s = await setup();
  await s.observe("primary");
  await s.assign("one", "standalone");
  await s.assign("two", "standalone");
  assert.equal(await s.api.dispatch({ ...s.args("one"), fault: "receipt-lost" }), "reconcile");
  assert.equal((await s.slot("one")).phase, "reconcile");
  await assert.rejects(s.restart().dispatch(s.args("one", "single", 1)), /Resolve its receipt/);
  await s.restart().reconcile(s.args("one", "single", 1));
  assert.equal((await s.slot("one")).phase, "active");
  const first = (await s.slot("one")).attempt;
  assert.equal(await fixtureAdapter(s.storage).canAct(first, 1), true);
  assert.equal(await s.api.dispatch({ ...s.args("two"), fault: "effective-mismatch" }), "held");
  const mismatch = (await s.slot("two")).attempt;
  assert.equal(await fixtureAdapter(s.storage).canAct(mismatch, 1), false);
  assert.ok((await s.api.read()).journal.some(row => row.type === "receipt mismatch" && row.receipt.effort !== row.requested.effort));
});

test("T25 T26 closed sessions cannot wake; legacy snapshot is idempotent and stays inactive", async () => {
  const s = await setup();
  const policy = { name: "Old", trigger: "both", revision: 2 };
  const reservation = { mode: "armed", target: { policy } };
  await s.storage.set("delivery-control-settings-v1", { presets: [policy] });
  await s.storage.set("delivery-control-route-v1", reservation);
  await s.api.migrate();
  const first = await s.api.read();
  s.advance(500);
  await s.restart().migrate();
  assert.deepEqual((await s.api.read()).legacy, first.legacy);
  assert.deepEqual(await s.storage.get("delivery-control-route-v1"), reservation);
  assert.equal(first.sessions.length, 0);
  await s.assign("closed", "standalone");
  await s.api.retire({ session: "closed", previous: 1 });
  await assert.rejects(s.restart().dispatch(s.args("closed")), /closed/);
});

test("a simultaneous dispatch admits only one operation; gateway capability claims do not enable agent execution", async () => {
  const s = await setup();
  await s.assign("one", "standalone"); await s.observe("primary");
  const results = await Promise.allSettled([s.api.dispatch(s.args("one")), s.api.dispatch(s.args("one"))]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  assert.equal((await s.api.read()).journal.filter(row => row.type === "launch intent").length, 1);
  await s.save("provider", { id: "http", adapter: "gateway" });
  await s.save("account", { id: "http-account", provider: "http", buckets: [] });
  await s.save("deployment", { id: "request-only", model: "http/model", account: "http-account",
    host: "remote", efforts: ["high"], capabilities: skills });
  await s.route("http-route", ["request-only"], "probe");
  await s.workflow("http-work", "http-route");
  await s.assign("http-session", "http-work");
  await s.api.dispatch(s.args("http-session"));
  assert.equal((await s.slot("http-session")).phase, "held");
  assert.equal((await s.api.read()).journal.filter(row => row.type === "launch intent").length, 1);
});

test("preset instructions, recovery and stage notes pin with the revision; legacy routes stay valid", async () => {
  const s = await setup();
  await s.api.save({ kind: "route", previous: 0, value: { id: "instructed", label: "Instructed",
    candidates: [{ deployment: "primary", revision: 1, effort: "high", enabled: true, notes: "Stage note" },
      { deployment: "fallback", revision: 1, effort: "high", enabled: true }],
    unknown: "hold", retryLimit: 1, instructions: "Continue unfinished work.", recovery: "stay" } });
  await s.workflow("instructed-work", "instructed");
  await s.assign("pinned", "instructed-work");
  await s.api.save({ kind: "route", previous: 1, value: { id: "instructed", label: "Instructed",
    candidates: [{ deployment: "fallback", revision: 1, effort: "high", enabled: true }],
    unknown: "hold", retryLimit: 1, instructions: "Changed later.", recovery: "safe" } });
  const pinned = (await s.api.read()).config.routes.find(row => row.id === "instructed" && row.revision === 1);
  assert.equal(pinned.instructions, "Continue unfinished work.");
  assert.equal(pinned.recovery, "stay");
  assert.equal(pinned.candidates[0].notes, "Stage note");
  const legacy = (await s.api.read()).config.routes.find(row => row.id === "standard");
  assert.equal(legacy.instructions ?? "", "");
  await assert.rejects(s.api.save({ kind: "route", previous: 0, value: { id: "bad", label: "Bad",
    candidates: [{ deployment: "primary", revision: 1, effort: "high", enabled: true }],
    unknown: "hold", retryLimit: 1, recovery: "auto" } }), /enabled candidates/);
});

test("checkpoint preserves an exact wait across restart and fences without launching on a wrong wake", async () => {
  const s = await setup();
  await s.observe("primary");
  await s.assign("one", "standalone");
  await s.api.dispatch(s.args("one"));
  const args = s.args("one", "single", 1);
  await s.api.waitFor({ ...args, kind: "ci", target: "pr-35-head-a" });
  await s.api.checkpoint({ ...args, boundary: "ci-wait" });
  await s.api.recover({ ...args, reason: "context" });
  const restarted = s.restart();
  assert.deepEqual((await s.slot("one")).checkpoint.wait, { kind: "ci", target: "pr-35-head-a" });
  await assert.rejects(restarted.dispatch(args), /Resolve its receipt/);
  const wake = { ...args, target: "pr-35-head-a", kind: "ci", event: "event-a", verifiedFixture: true };
  await assert.rejects(restarted.wake({ ...wake, target: "pr-35-wrong" }), /does not match/);
  await restarted.wake(wake);
  await assert.rejects(restarted.wake(wake), /does not match/);
  assert.equal(await restarted.dispatch(args), "active");
});
