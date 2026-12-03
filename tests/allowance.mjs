// Issue #4: automatic Tasks dispatch needs complete, scoped allowance evidence.
import assert from "node:assert/strict";
import test from "node:test";
import { allowance, defaultSettings, pickWorker, probeAuthorized, validSettings } from "../worker/settings.mjs";
import { createRouting } from "../worker/routing.mjs";

const now = 1796080000000;
const w = (usedPercent, minutes = 300, resetsAt = now + 60_000) => ({ usedPercent, minutes, resetsAt });
const row = (provider, windows, extra = {}) =>
  ({ provider, status: "ok", observedAt: now, scope: "host-system", windows, ...extra });
const both = (session = 10, weekly = 10) => ({ session: w(session), weekly: w(weekly, 10080) });
const museOnly = (probeMuse, probeScope = "missing-usage") => {
  const settings = { ...defaultSettings, trigger: "ready", probeMuse, probeScope };
  if (!probeScope) delete settings.probeScope;  // A preset saved before scoped probing.
  return settings;
};
const pick = (pools, settings = museOnly(false), probeUsed) => pickWorker(settings, pools, now, 0, false, probeUsed);

test("allowance states are distinct and only complete scoped evidence is verified", () => {
  const cases = {
    unreported: [],
    provider_error: [row("muse", both(), { status: "error" })],
    unavailable: [row("muse", both(), { status: "unavailable" })],
    stale: [row("muse", both(), { observedAt: now - 300_001 })],
    exhausted: [row("muse", both(100, 10))],
    scope_unverified: [row("muse", both(), { scope: "managed-account" })],
    missing_usage: [row("muse", {})],
    partial: [row("muse", { session: w(1) })],
    verified: [row("muse", both())],
  };
  for (const [expected, pools] of Object.entries(cases)) assert.equal(allowance(pools, "muse", now), expected, expected);
  assert.equal(allowance([row("muse", { session: w(1), weekly: w(1, 10080, now - 1) })], "muse", now), "partial");
  assert.equal(allowance([row("muse", both(), { scope: "remote-runtime" })], "muse", now), "scope_unverified");
});

test("issue repro: one fresh 1% session row with no weekly row does not select Muse", () => {
  const result = pick([row("muse", { session: w(1) })]);
  assert.equal(result.launch, undefined);
  assert.deepEqual(result.decisions, [{ agent: "muse", reason: "partial" }]);
});

test("issue repro: a provider error row cannot be probed even with probing on", () => {
  for (const status of ["error", "unavailable"]) {
    const result = pick([row("muse", {}, { status })], museOnly(true));
    assert.equal(result.launch, undefined, status);
  }
});

test("partial, stale, error, mismatch, cooldown and throttle produce no launch", () => {
  const settings = { ...museOnly(true), workers: defaultSettings.workers.map(r => ({ ...r, enabled: true })) };
  const denied = [
    [row("codex", { weekly: w(30, 10080) }), row("claude", { session: w(30) }), row("muse", { weekly: w(5, 10080) })],
    [row("codex", both(), { observedAt: now - 600_000 }), row("claude", both(), { status: "error" })],
    [row("codex", both(), { scope: "managed-account" }), row("claude", both(), { scope: "remote-runtime" })],
    [row("codex", both(100, 10)), row("claude", both(10, 100)), row("muse", { session: w(100, 300, null) })],
  ];
  for (const pools of denied) assert.equal(pickWorker(settings, pools, now, 0).launch, undefined, JSON.stringify(pools));
  // A known Muse cooldown blocks even verified allowance.
  assert.equal(pickWorker(settings, [row("muse", both())], now, now + 60_000).launch, undefined);
});

test("verified scope starts once with its decision reason", () => {
  const result = pick([row("muse", both())]);
  assert.deepEqual(result.launch, { agent: "muse", model: "muse-spark-1.3", effort: "high" });
  assert.equal(result.reason, "verified_allowance");
  assert.equal(result.probe, undefined);
});

test("missing-usage probe needs explicit scoped permission and a free slot", () => {
  const missing = [row("muse", {})];
  assert.equal(pick(missing, museOnly(false)).launch, undefined, "probing is off by default");
  assert.equal(defaultSettings.probeMuse, false);
  assert.equal(pick(missing, museOnly(true, null)).launch, undefined, "legacy unscoped permission needs review");
  assert.equal(probeAuthorized(museOnly(true, null)), false);
  const probe = pick(missing, museOnly(true));
  assert.equal(probe.reason, "missing_usage_probe");
  assert.equal(probe.probe, "muse");
  const used = pick(missing, museOnly(true), agent => agent === "muse");
  assert.equal(used.launch, undefined);
  assert.deepEqual(used.decisions, [{ agent: "muse", reason: "probe_slot_used" }]);
  // Only the documented missing-usage case qualifies: a scoped row with no windows.
  assert.equal(pick([row("muse", {}, { scope: "managed-account" })], museOnly(true)).launch, undefined);
  assert.equal(pick([], museOnly(true)).launch, undefined, "an unreported provider is not missing usage");
});

test("legacy presets stay valid; the scope field is the only accepted value", () => {
  const legacy = { ...defaultSettings, probeMuse: true };
  delete legacy.probeScope;
  assert.ok(validSettings(legacy));
  assert.ok(!validSettings({ ...defaultSettings, probeScope: "anything" }));
});

test("an authorized probe consumes one persisted slot before the attempt and records why", async () => {
  const values = new Map();
  const storage = { get: async key => structuredClone(values.get(key)), set: async (key, value) => { values.set(key, structuredClone(value)); } };
  const target = { run: "run_example", task: "task_one", worktree: "/work/one" };
  const order = [];
  const command = async args => {
    const name = args[1];
    if (name === "worker-start") order.push(["start", values.get("delivery-control-probe-v1")]);
    const result = {
      "task-list": { tasks: [{ id: target.task, run_id: target.run, status: "ready", spec: "s", deps: [] }] },
      show: { worktree: { path: target.worktree, id: "wt", environment: { id: "local" }, hostId: "local" } },
      "worker-list": { scope: { run: target.run }, workers: [], page: { hasMore: false } },
      "worker-start": { state: "ready", dispatchId: "ctx_probe" },
      "worker-show": { dispatch: { id: "ctx_probe", taskId: target.task, runId: target.run, hostScope: { kind: "local", hostId: "local" } },
        worker: { dispatchId: "ctx_probe", worktreeId: "wt", startOptions: { launch: {
          requested: { agent: "muse", model: "muse-spark-1.3", effort: "high" },
          effective: { agent: "muse", model: "muse-spark-1.3", effort: "high" } } } } },
    }[name];
    return { ok: true, _meta: { runtimeId: "rt" }, result };
  };
  const route = createRouting({ storage, command, quota: async () => [row("muse", {})], now: () => now });
  const { settings } = await route.settings();
  const saved = await route.configure({ ...settings, probeMuse: true, trigger: "ready" });
  assert.equal(saved.settings.probeScope, "missing-usage");
  const started = await route.start({ ...target, revision: saved.settings.revision });
  assert.equal(started.mode, "started");
  assert.equal(started.target.decision, "missing_usage_probe");
  assert.deepEqual(order, [["start", { "muse:host-system": now + 15 * 60_000 }]]);
});
