import assert from "node:assert/strict";
import { mockHost, mount, test } from "orca/testing";
import * as panel from "../ui/panel";
import { createEngine } from "../worker/engine.mjs";
import type { Session } from "../worker/contracts";

const profiles = [
  { id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }, { id: "gamma", name: "Gamma" }
];
const makeSession = (id: string, profileId: string): Session => ({
  id, profileId, key: JSON.stringify(["local", "isolated", id]), hostId: "local", workspaceId: "isolated",
  title: id, workspace: "Isolated workspace", state: "done", kind: "terminal", unique: true,
  focusedWorkspace: true, model: null, effort: null
});
const label = (value: string) => ({ label: value });
const button = (text: string) => ({ type: "Button", text });
const item = (title: string) => ({ type: "ListItem", text: new RegExp("^" + title) });

test("Native panel edits one node, preserves role with priority changes, and pins presets to sessions", async () => {
  const sessions = [makeSession("Source", "alpha"), makeSession("Independent", "alpha")];
  const storage = new Map<string, unknown>();
  const restart = () => createEngine({
    storage: { get: async key => structuredClone(storage.get(key)), set: async (key, value) => {
      storage.set(key, structuredClone(value));
    } },
    bridge: { discover: async () => ({ profiles, sessions, hostId: "local", truncated: false }),
      verifyPlace: async () => {} }
  });
  let engine = restart();
  const requests = Object.fromEntries(["read", "save", "assign", "prepare", "reconcile"].map(name =>
    ["routing." + name, async (input: object) => {
      try { return { result: (await engine[name](input)) ?? null }; }
      catch (error) { return { error: error.message }; }
    }]));
  const mountPanel = () => mount(panel, { host: mockHost({ requests }) });
  let app = await mountPanel();
  try {
    await app.select({ type: "Tabs" }, "presets");
    await app.press(button("New preset"));
    await app.press(button("Save preset"));
    assert.ok(app.find({ text: "Enter a preset name." }));
    await app.type(label("Preset name"), "Ordered route");
    await app.select(label("Agent profile"), "alpha");
    await app.press(button("Add fallback layer"));
    assert.equal(app.findAll(label("Agent profile")).length, 1);
    await app.select(label("Agent profile"), "gamma");
    await app.type(label("Execution role"), "Inspector", { replace: true });
    await app.press(button("Add fallback layer"));
    await app.select(label("Agent profile"), "beta");
    await app.press(button("Move up"));
    assert.equal(app.valueOf(label("Agent profile")), "beta");
    assert.equal(app.valueOf(label("Execution role")), "Worker");
    await app.press(button("Add fallback layer"));
    await app.select(label("Agent profile"), "alpha");
    await app.press(button("Remove"));
    assert.equal(app.findAll(label("Agent profile")).length, 0);
    await app.press(item("Fallback 2 · Gamma"));
    assert.equal(app.valueOf(label("Execution role")), "Inspector");
    assert.equal(app.find(label("Use preset defaults")), null);
    await app.toggle({ type: "Collapsible", label: "Failure conditions" });
    await app.toggle(label("Use preset defaults"));
    await app.toggle(label("Usage or quota exhaustion"));
    await app.press(button("Save preset"));
    engine = restart();
    const [preset] = (await engine.read()).presets;
    assert.deepEqual(preset.revisions[0].stages.map(stage => [stage.agentProfileId, stage.role]), [
      ["alpha", "Leader"], ["beta", "Worker"], ["gamma", "Inspector"]
    ]);
    assert.deepEqual(preset.revisions[0].stages[2].eligibleFailures, ["rate-limit", "service"]);

    await app.select({ type: "Tabs" }, "sessions");
    await app.select(label("Assign preset revision"), preset.id);
    await app.press(button("Assign preset"));
    await app.select(label("Choose an Orca session"), sessions[1].key);
    await app.select(label("Assign preset revision"), preset.id);
    await app.press(button("Assign preset"));
    await app.select({ type: "Tabs" }, "presets");
    assert.ok(app.find({ text: /2 sessions/ }));
    await app.press(button("Edit"));
    assert.equal(app.findAll(label("Agent profile")).length, 0);
    await app.press(item("Fallback 1 · Beta"));
    await app.press(button("Move down"));
    await app.press(button("Save preset"));
    const snapshot = await engine.read();
    assert.deepEqual(snapshot.bindings.map(binding => [binding.presetRevision, binding.next.stage.agentProfileId]),
      [[1, "beta"], [1, "beta"]]);
    assert.ok(app.find({ text: /2 on earlier revisions/ }));
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.warnings, []);

    await app.unmount();
    app = await mountPanel();
    await app.toggle({ type: "Collapsible", label: "Handoff to next" });
    assert.equal(app.find(button("Prepare native handoff"))?.disabled, true);
    await app.select(label("Verified terminal failure"), "quota");
    await app.toggle(label("I verified this failure left work unfinished. The source has stopped writing and all supervised work is settled."));
    await app.press(button("Prepare native handoff"));
    engine = restart();
    assert.equal((await engine.read()).bindings[0].stageIndex, 0);
    assert.ok(app.find({ type: "Card", text: /^Reconcile native handoff/ }));
    const next = makeSession("Successor", "beta");
    sessions.push(next);
    await app.press(button("Refresh sessions"));
    await app.select(label("Successor session"), next.id);
    await app.toggle(label("I verified Orca delivered the context to this successor and the original session and supervised work are stopped."));
    await app.press(button("Confirm native handoff"));
    const [binding] = (await restart().read()).bindings;
    assert.equal(binding.activeSessionId, next.id);
    assert.equal(binding.stageIndex, 1);
    assert.equal(binding.presetRevision, 1);
    assert.equal(app.valueOf(label("Choose an Orca session")), next.key);
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.warnings, []);
  } finally {
    await app.unmount();
  }
});
