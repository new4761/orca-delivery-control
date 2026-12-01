import test from "node:test";
import assert from "node:assert/strict";
import { createLauncher, nativeAdapter } from "../worker/launcher.mjs";
import { createSessionRouting } from "../worker/session-routing.mjs";

test("L01 native launch args omit unset options and never substitute", () => {
  const { buildArgs } = createLauncher({ run: async () => ({}) });
  assert.deepEqual(buildArgs({ agent: "codex" }, { worktree: "/tmp/w", prompt: "hi" }),
    ["agent", "launch", "--agent", "codex", "--json", "--worktree", "path:/tmp/w", "--prompt", "hi"]);
  assert.deepEqual(buildArgs({ agent: "muse", model: "muse-wonder-1.0", effort: "high", surface: "chat" }, {}),
    ["agent", "launch", "--agent", "muse", "--json", "--model", "muse-wonder-1.0", "--effort", "high", "--surface", "chat"]);
  assert.throws(() => buildArgs({ agent: "muse", effort: "high" }, {}), /requires a selected model/);
  assert.throws(() => buildArgs({ agent: "muse", surface: "pane" }, {}), /chat or terminal/);
  assert.throws(() => buildArgs({}, {}), /agent harness/);
});

test("L02 receipt parsing reports Orca's effective surface and fallback detail", () => {
  const { parseReceipt } = createLauncher({ run: async () => ({}) });
  const receipt = parseReceipt({ result: { outcome: { kind: "terminal", handle: "term_1" },
    receipt: { mode: "terminal", preferred: "chat", reason: "fallback", detail: "chat unavailable" }, operationId: "op1" } });
  assert.equal(receipt.terminalId, "term_1");
  assert.equal(receipt.outcomeKind, "terminal");
  assert.equal(receipt.preferredSurface, "chat");
  assert.equal(receipt.detail, "chat unavailable");
});

test("L03 native adapter launches through Orca and fences via terminal close", async () => {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[1] === "launch") return { result: { orcaSessionId: "sess-1", terminalId: "term-1", outcome: { kind: "chat" } } };
    if (args[1] === "show") return { result: { state: "working" } };
    return { result: {} };
  };
  const adapter = nativeAdapter({ run });
  assert.equal(adapter.kind, "orca-agent");
  const receipt = await adapter.launch({ id: "op1", session: "s", role: "single", epoch: 1,
    task: "Do the task", instructions: "Keep changes small", checkpoint: "checkpoint-1",
    worktree: "/tmp/w", effort: "high", agent: "muse", surface: "chat",
    deployment: { id: "wonder-live", model: "muse-wonder-1.0" } });
  assert.equal(receipt.attempt, "sess-1");
  assert.equal(receipt.surface, "chat");
  const launchArgs = calls.find(args => args[1] === "launch");
  assert.ok(launchArgs.join(" ").includes("Keep changes small"));
  assert.ok(launchArgs.join(" ").includes("sole execution owner"));
  assert.equal(await adapter.canAct(receipt, 1), true);
  assert.equal(await adapter.canAct(receipt, 2), false);
  assert.equal(await adapter.quiesce(receipt), true);
  assert.ok(calls.some(args => args[0] === "terminal" && args[1] === "close"));
});

test("L04 engine dispatch carries agent, surface and preset instructions to a native adapter", async () => {
  const data = new Map();
  const storage = { async get(key) { return structuredClone(data.get(key)); },
    async set(key, value) { data.set(key, structuredClone(value)); } };
  let seen = null;
  const adapter = { kind: "orca-agent",
    async launch(operation) { seen = operation; return { operation: operation.id, attempt: "a1",
      deployment: operation.deployment.id, model: operation.deployment.model, effort: operation.effort,
      checkpoint: operation.checkpoint, session: operation.session, role: operation.role,
      epoch: operation.epoch, task: operation.task, worktree: operation.worktree }; },
    async reconcile() { return null; }, async quiesce() { return true; }, async canAct() { return true; } };
  const api = createSessionRouting({ storage, adapter, now: () => 10_000 });
  const save = (kind, value, previous = 0) => api.save({ kind, value: { label: value.id, ...value }, previous });
  await save("provider", { id: "wonder", adapter: "orca-agent" });
  await save("account", { id: "wonder-account", provider: "wonder", buckets: [] });
  await save("deployment", { id: "wonder-live", model: "muse-wonder-1.0", account: "wonder-account",
    host: "local", efforts: ["high"], capabilities: ["workspace", "tools", "checkpoint", "fence"] });
  await save("route", { id: "r", candidates: [{ deployment: "wonder-live", revision: 1, effort: "high",
    enabled: true, agent: "muse", surface: "terminal" }], unknown: "hold", retryLimit: 1, instructions: "Native only." });
  await save("workflow", { id: "w", mode: "single", single: { route: "r", revision: 1 } });
  await api.assign({ id: "one", label: "one", workflow: { id: "w", revision: 1 }, task: "task", worktree: "tree-live", native: true });
  await api.observe({ deployment: "wonder-live", revision: 1, status: "available", minutes: 10 });
  assert.equal(await api.dispatch({ session: "one", role: "single", epoch: 0 }), "active");
  assert.equal(seen.agent, "muse");
  assert.equal(seen.surface, "terminal");
  assert.equal(seen.instructions, "Native only.");
});
