// Issue #7: one unknown-quota probe per shared provider bucket and cooldown, across routes.
import test from "node:test";
import assert from "node:assert/strict";
import { createSessionRouting } from "../worker/session-routing.mjs";
import { migrateProbes } from "../worker/route-selection.mjs";

const stateKey = "delivery-control-session-routing-v1";
const skills = ["workspace", "tools", "checkpoint", "fence", "coordinate"];
const cooldown = 15 * 60_000;

async function setup(seed) {
  const data = new Map();
  const storage = { async get(key) { return structuredClone(data.get(key)); },
    async set(key, value) { data.set(key, structuredClone(value)); } };
  let time = 50_000;
  const now = () => time;
  const restart = () => createSessionRouting({ storage, now });
  let api = restart();
  const save = (kind, value) => api.save({ kind, value: { label: value.id, ...value }, previous: 0 });
  await save("provider", { id: "custom", adapter: "fixture" });
  await save("account", { id: "pooled", provider: "custom", buckets: ["shared"] });
  await save("account", { id: "separate", provider: "custom", buckets: ["own"] });
  await save("account", { id: "unpooled", provider: "custom", buckets: [] });
  for (const [id, account] of [["alpha", "pooled"], ["beta", "pooled"], ["gamma", "separate"], ["delta", "unpooled"]]) {
    await save("deployment", { id, model: "custom/" + id, account, host: "fixture-host", efforts: ["high"], capabilities: skills });
  }
  for (const [route, deployment] of [["route-a", "alpha"], ["route-b", "beta"], ["route-a2", "alpha"],
    ["route-c", "gamma"], ["route-d", "delta"]]) {
    await save("route", { id: route, candidates: [{ deployment, revision: 1, effort: "high", enabled: true }],
      unknown: "probe", retryLimit: 1 });
    await save("workflow", { id: "flow-" + route, mode: "single", single: { route, revision: 1 } });
  }
  if (seed) {
    const state = data.get(stateKey);
    seed(state, time);
    data.set(stateKey, state);
    api = restart();
  }
  let n = 0;
  const session = async route => {
    const id = "s" + (++n) + "-" + route;
    await api.assign({ id, label: id, workflow: { id: "flow-" + route, revision: 1 }, task: "task-" + id,
      worktree: "tree-" + id, fixture: true });
    return id;
  };
  const dispatch = async (id, service = api) => {
    await service.dispatch({ session: id, role: "single", epoch: 0 });
    return (await service.read()).sessions.find(row => row.id === id).roles[0].phase;
  };
  return { api, data, restart, session, dispatch, advance(ms) { time += ms; }, now };
}

test("two routes and two deployments sharing one bucket consume one probe per cooldown", async () => {
  const s = await setup();
  const a = await s.session("route-a");
  const b = await s.session("route-b");
  const a2 = await s.session("route-a2");
  assert.equal(await s.dispatch(a), "active");
  // route-b draws on the same pooled bucket through a different deployment.
  assert.equal(await s.dispatch(b), "waiting");
  // Another named route on the same deployment also waits.
  assert.equal(await s.dispatch(a2), "waiting");
  assert.deepEqual(Object.keys((await s.api.read()).probes), ["bucket:shared"]);
  // The budget survives a restart.
  assert.equal(await s.dispatch(b, s.restart()), "waiting");
  s.advance(cooldown + 1);
  assert.equal(await s.dispatch(b, s.restart()), "active");
  assert.equal(await s.dispatch(a2), "waiting");
});

test("concurrent dispatches over one bucket admit a single probe", async () => {
  const s = await setup();
  const ids = [await s.session("route-a"), await s.session("route-b"), await s.session("route-a2")];
  const phases = await Promise.all(ids.map(id => s.dispatch(id)));
  assert.equal(phases.filter(phase => phase === "active").length, 1);
  assert.equal(phases.filter(phase => phase === "waiting").length, 2);
});

test("independent scopes do not block one another; verified allowance uses no probe", async () => {
  const s = await setup();
  assert.equal(await s.dispatch(await s.session("route-a")), "active");
  assert.equal(await s.dispatch(await s.session("route-c")), "active");
  // Without a bucket the verified deployment revision is the scope.
  assert.equal(await s.dispatch(await s.session("route-d")), "active");
  assert.equal(await s.dispatch(await s.session("route-d")), "waiting");
  assert.deepEqual(Object.keys((await s.api.read()).probes).sort(),
    ["bucket:own", "bucket:shared", "deployment:delta:1"]);
  await s.api.observe({ deployment: "beta", revision: 1, status: "available", minutes: 10 });
  assert.equal(await s.dispatch(await s.session("route-b")), "active");
  const probes = (await s.api.read()).probes;
  assert.equal(Object.keys(probes).length, 3);
});

test("legacy per-route probe keys migrate to the shared bucket with the latest deadline", async () => {
  const s = await setup((state, time) => {
    delete state.probeScheme;
    state.probes = { "route-a:bucket:shared": time + 60_000, "route-b:bucket:shared": time + 5 * 60_000 };
  });
  const state = (await s.api.read());
  assert.deepEqual(state.probes, { "bucket:shared": s.now() + 5 * 60_000 });
  assert.equal(state.probeScheme, 2);
  assert.equal(JSON.parse(JSON.stringify(s.data.get(stateKey))).probeScheme, 2, "migration is persisted");
  assert.equal(await s.dispatch(await s.session("route-c")), "active");
  assert.equal(await s.dispatch(await s.session("route-a")), "waiting");
  s.advance(5 * 60_000 + 1);
  assert.equal(await s.dispatch(await s.session("route-a")), "active");
});

test("malformed legacy probe records hold every probe for one cooldown", async () => {
  const s = await setup((state, time) => {
    delete state.probeScheme;
    state.probes = { "orphan": time + 60_000, "route-c:bucket:own": "not a time" };
  });
  const state = await s.api.read();
  assert.equal(state.probeHold, s.now() + cooldown);
  assert.equal(state.probes["bucket:own"], s.now() + cooldown);
  assert.equal(await s.dispatch(await s.session("route-a")), "waiting");
  s.advance(cooldown + 1);
  assert.equal(await s.dispatch(await s.session("route-a")), "active");
});

test("migrateProbes keeps scopes whose route IDs look like scope prefixes", () => {
  const { probes, holdUntil } = migrateProbes({
    "bucket:shared": 10, "bucket:bucket:shared": 30, "deployment:deployment:x:2": 5, "bucket:deployment:x:2": 7,
  }, 0, 100);
  assert.deepEqual(probes, { "bucket:shared": 30, "deployment:x:2": 7 });
  assert.equal(holdUntil, 0);
});
