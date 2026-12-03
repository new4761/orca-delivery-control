// Issue #1: fixture Sessions are isolated from native execution in the packaged worker.
import test from "node:test";
import assert from "node:assert/strict";
import { activateWith, deactivate } from "../worker/quota.mjs";
import { createSessionRouting, historicalSession } from "../worker/session-routing.mjs";

const stateKey = "delivery-control-session-routing-v1";
const effectful = /^(launch|close|stop|worker-start|worker-stop|terminal|send|agent-launch|run-create|task-create)$/;

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return { data, get: async key => structuredClone(data.get(key)), set: async (key, value) => { data.set(key, structuredClone(value)); } };
}

function activatePackaged(storage) {
  const handlers = new Map();
  const native = [];
  const orca = {
    storage, log() {},
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    host: { call: async () => {} },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
  };
  activateWith(orca, {
    startSupervisor: () => ({ read: () => ({ status: "not_enrolled", tasks: [] }), wake() {}, stop() {} }),
    providerRead: async () => [],
    manifest: async () => JSON.stringify({ contributes: {} }),
    healthInterval: 3_600_000,
    run: async args => {
      native.push(args);
      if (args[0] === "agent" && args[1] === "installed") return { result: { agents: [{ id: "muse" }] } };
      if (args[0] === "account" && args[1] === "list") return { result: {} };
      throw Error("Unexpected native command " + args.join(" "));
    },
  });
  const call = async (name, input) => handlers.get(name)(input, { signal: new AbortController().signal });
  return { handlers, native, call };
}

// A v0.8.0-style row: recorded as a fixture, but its receipt came from the native launcher.
const legacyNativeRow = {
  id: "legacy", label: "legacy", task: "task-legacy", worktree: "tree-legacy", fixture: true, revision: 1,
  workflow: { id: "missing", revision: 1 },
  roles: [{ role: "single", phase: "active", epoch: 1, checkpoint: null, task: "task-legacy", worktree: "tree-legacy",
    attempt: { operation: "op", attempt: "terminal-7", model: "muse-spark-1.3", effort: "high", terminalId: "terminal-7" },
    intent: null }],
};

test("packaged Sessions expose configuration only and make zero native launch or close calls", async t => {
  t.after(() => deactivate());
  const storage = memoryStorage();
  const { handlers, native, call } = activatePackaged(storage);
  const sessions = [...handlers.keys()].filter(name => name.startsWith("sessions.")).sort();
  assert.deepEqual(sessions, ["sessions.archive", "sessions.discovery", "sessions.migrate", "sessions.read", "sessions.save"]);
  for (const fixtureOnly of ["assign", "observe", "dispatch", "reconcile", "checkpoint", "recover", "failback", "retire", "wake"]) {
    assert.equal(handlers.has("sessions." + fixtureOnly), false, fixtureOnly);
  }
  const read = (await call("sessions.read")).result;
  assert.equal(read.adapterKind, "supervisor");
  assert.match(read.nativeBlocker, /enrolled Bot supervisor/);
  // Saving a Fixture provider is configuration; it grants no execution path.
  const saved = await call("sessions.save", { kind: "provider", value: { id: "lab", label: "Lab", adapter: "fixture" }, previous: 0 });
  assert.equal(saved.error, undefined);
  await call("sessions.migrate", {});
  await call("sessions.discovery");
  assert.ok(native.length > 0, "discovery used the injected native reader");
  assert.deepEqual(native.filter(args => args.some(part => effectful.test(part))), []);
  assert.deepEqual([...new Set(native.map(args => args.slice(0, 2).join(" ")))].sort(), ["account list", "agent installed"]);
});

test("historical mixed-mode rows are preserved and read-only", async t => {
  t.after(() => deactivate());
  const storage = memoryStorage();
  const lab = createSessionRouting({ storage });
  const seeded = await lab.read();
  await storage.set(stateKey, { ...seeded, nativeBlocker: undefined, adapterKind: undefined, watchdog: undefined,
    sessions: [legacyNativeRow] });

  // Packaged worker: the row is still readable and flagged for review.
  const { call } = activatePackaged(storage);
  const packaged = (await call("sessions.read")).result.sessions;
  assert.equal(packaged.length, 1);
  assert.equal(packaged[0].historical, true);
  assert.deepEqual(packaged[0].roles[0].attempt, legacyNativeRow.roles[0].attempt);

  // Fixture controller: no action can act on it, and its record is not rewritten.
  const before = JSON.stringify((await storage.get(stateKey)).sessions);
  const args = { session: "legacy", role: "single", epoch: 1 };
  for (const action of [() => lab.checkpoint({ ...args, boundary: "b" }), () => lab.recover({ ...args, reason: "context" }),
    () => lab.dispatch(args), () => lab.waitFor({ ...args, kind: "ci", target: "x" }),
    () => lab.assign({ id: "legacy", label: "x", task: "t", worktree: "w", workflow: { id: "x", revision: 1 }, fixture: true, previous: 1 })]) {
    await assert.rejects(action(), /before fixture isolation|read-only/);
  }
  assert.equal(JSON.stringify((await storage.get(stateKey)).sessions), before);
  // Closing it is an acknowledgement only: the recorded receipt is preserved.
  await lab.retire({ session: "legacy", previous: 1 });
  const closed = (await storage.get(stateKey)).sessions[0];
  assert.equal(closed.terminal, true);
  assert.deepEqual(closed.roles[0].attempt, legacyNativeRow.roles[0].attempt);
});

test("an unmarked fixture intent from before the upgrade can still be reconciled", async t => {
  t.after(() => deactivate());
  const storage = memoryStorage();
  const lab = createSessionRouting({ storage });
  const seeded = await lab.read();
  const intent = { id: "op-old", session: "old", role: "single", epoch: 1, task: "t-old", worktree: "w-old",
    checkpoint: null, deployment: { id: "d", model: "m" }, effort: "high" };
  await storage.set("delivery-control-fixture-executor-v1.fixture-op-old", { fenced: false,
    receipt: { operation: "op-old", attempt: "fixture-op-old", deployment: "d", model: "m", effort: "high",
      checkpoint: null, session: "old", role: "single", epoch: 1, task: "t-old", worktree: "w-old" } });
  await storage.set(stateKey, { ...seeded, nativeBlocker: undefined, adapterKind: undefined, watchdog: undefined, sessions: [{
    id: "old", label: "old", task: "t-old", worktree: "w-old", fixture: true, revision: 1, workflow: { id: "x", revision: 1 },
    roles: [{ role: "single", phase: "reconcile", epoch: 1, checkpoint: null, task: "t-old", worktree: "w-old", attempt: null, intent }] }] });
  assert.equal((await lab.read()).sessions[0].historical, undefined);
  assert.equal(await lab.reconcile({ session: "old", role: "single", epoch: 1 }), "active");
});

test("only receipts issued by the fixture executor count as fixture evidence", () => {
  const row = attempt => ({ fixture: true, roles: [{ attempt, intent: null }] });
  assert.equal(historicalSession(row({ attempt: "fixture-abc" })), false);
  assert.equal(historicalSession(row({ attempt: "terminal-1" })), true);
  assert.equal(historicalSession(row(undefined)), false);
  // An older fixture intent without a marker stays reconcilable against the fixture executor.
  assert.equal(historicalSession({ fixture: true, roles: [{ intent: { id: "x" } }] }), false);
  assert.equal(historicalSession({ fixture: true, roles: [{ intent: { id: "x", adapter: "fixture" } }] }), false);
  assert.equal(historicalSession({ fixture: true, roles: [{ intent: { id: "x", adapter: "orca-agent" } }] }), true);
  assert.equal(historicalSession({ roles: [] }), true, "not recorded as a fixture");
});
