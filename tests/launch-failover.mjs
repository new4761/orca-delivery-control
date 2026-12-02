import assert from "node:assert/strict";
import test from "node:test";

import { buildAgentCommand, createCooldownTracker, decideLaunchFailover } from "../worker/launch-failover.mjs";

const now = 1_760_000_000_000;
const fresh = now - 10_000;

test("rewrites exhausted codex launch to healthy muse fallback from default preset", () => {
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: { FOO: "bar" } },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh, windows: { weekly: { used_percent: 100 } } },
      { agent: "muse", status: "ready", observedAt: fresh, windows: { five_hour: { used_percent: 10 } } },
    ],
    now,
  });
  assert.equal(decision.action, "rewrite");
  assert.equal(decision.from, "codex");
  assert.equal(decision.to, "muse");
  assert.equal(decision.route, "codex-to-wonder");
  assert.equal(decision.command, "muse --variant 'high'");
  assert.equal(decision.env.FOO, "bar");
  assert.equal(decision.env.ODC_FAILOVER_FROM, "codex");
  assert.equal(decision.env.ODC_FAILOVER_TO, "muse");
  assert.equal(decision.env.ODC_NO_FAILOVER, "1");
});

test("passes through when primary agent is healthy", () => {
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "ready", observedAt: fresh },
      { agent: "muse", status: "ready", observedAt: fresh },
    ],
    now,
  });
  assert.equal(decision.action, "pass");
  assert.equal(decision.reason, "not_exhausted");
});

test("never rewrites on stale or unknown quota readings", () => {
  const stale = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: now - 10 * 60_000 },
      { agent: "muse", status: "ready", observedAt: fresh },
    ],
    now,
  });
  assert.equal(stale.action, "pass");
  assert.equal(stale.reason, "not_exhausted");

  const unknown = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "unknown", observedAt: fresh },
      { agent: "muse", status: "ready", observedAt: fresh },
    ],
    now,
  });
  assert.equal(unknown.action, "pass");
  assert.equal(unknown.reason, "not_exhausted");
});

test("passes through when no healthy fallback exists", () => {
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "limited", observedAt: fresh },
    ],
    now,
  });
  assert.equal(decision.action, "pass");
  assert.equal(decision.reason, "no_healthy_fallback");
});

test("respects ODC_NO_FAILOVER=1 opt-out guard", () => {
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: { ODC_NO_FAILOVER: "1" } },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "ready", observedAt: fresh },
    ],
    now,
  });
  assert.equal(decision.action, "pass");
  assert.equal(decision.reason, "opt_out");
});

test("uses latest non-archived custom native preset with model and effort", () => {
  const config = {
    providers: [],
    accounts: [],
    deployments: [
      { id: "d1", revision: 1, account: "a1", model: "gpt-6.1-terra", native: { agent: "codex", model: "gpt-6.1-terra", effort: "high" } },
      { id: "d2", revision: 1, account: "a2", model: "muse-spark-1.3", native: { agent: "muse", model: "muse-spark-1.3", effort: "max" } },
    ],
    routes: [
      {
        id: "archived-route", revision: 1, archived: true,
        candidates: [{ deployment: "d1", revision: 1, effort: "high", enabled: true }],
      },
      {
        id: "team-route", revision: 1,
        candidates: [
          { deployment: "d1", revision: 1, effort: "high", enabled: true },
          { deployment: "d2", revision: 1, effort: "max", enabled: true },
        ],
      },
    ],
  };
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "ready", observedAt: fresh },
    ],
    config,
    now,
  });
  assert.equal(decision.action, "rewrite");
  assert.equal(decision.route, "team-route");
  assert.equal(decision.command, "muse --model 'muse-spark-1.3' --variant 'max'");
});

test("buildAgentCommand quotes model and effort safely across supported CLIs", () => {
  assert.equal(buildAgentCommand("codex", "gpt-6.2-sol", "medium"), "codex -m 'gpt-6.2-sol' -c 'model_reasoning_effort=medium'");
  assert.equal(buildAgentCommand("claude", "claude-opus-4-6", "high"), "claude --model 'claude-opus-4-6'");
  assert.equal(buildAgentCommand("pi", "openai/gpt-5", "high"), "pi --model 'openai/gpt-5' --thinking 'high'");
  assert.equal(buildAgentCommand("antigravity", "gemini-4-neon", "low"), "agy --model 'gemini-4-neon' --effort 'low'");
  assert.equal(buildAgentCommand("unknown-cli", "m", "e"), null);
});

test("allowUnknownFallback prefers healthy candidates first and falls back to non-exhausted unknown/unsupported providers", () => {
  const config = {
    providers: [],
    accounts: [],
    deployments: [
      { id: "d-codex", revision: 1, account: "a1", model: "gpt-6.2-sol", native: { agent: "codex", model: "gpt-6.2-sol", effort: "high" } },
      { id: "d-muse", revision: 1, account: "a2", model: "muse-spark-1.3", native: { agent: "muse", model: "muse-spark-1.3", effort: "xhigh" } },
      { id: "d-agy", revision: 1, account: "a3", model: "gemini-4-neon", native: { agent: "antigravity", model: "gemini-4-neon", effort: "low" } },
    ],
    routes: [
      {
        id: "bot-worker", revision: 1, unknown: "hold",
        candidates: [
          { deployment: "d-codex", revision: 1, effort: "high", enabled: true },
          { deployment: "d-muse", revision: 1, effort: "xhigh", enabled: true },
          { deployment: "d-agy", revision: 1, effort: "low", enabled: true },
        ],
      },
    ],
  };
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "unknown", observedAt: null },
      { agent: "antigravity", status: "unsupported", observedAt: null },
    ],
    config,
    now,
    allowUnknownFallback: true,
  });
  assert.equal(decision.action, "rewrite");
  assert.equal(decision.to, "muse");
  assert.equal(decision.command, "muse --model 'muse-spark-1.3' --variant 'xhigh'");

  // When muse is confirmed limited, skips muse and picks antigravity
  const skipLimited = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "limited", observedAt: fresh },
      { agent: "antigravity", status: "unsupported", observedAt: null },
    ],
    config,
    now,
    allowUnknownFallback: true,
  });
  assert.equal(skipLimited.action, "rewrite");
  assert.equal(skipLimited.to, "antigravity");
  assert.equal(skipLimited.command, "agy --model 'gemini-4-neon' --effort 'low'");
});

test("unwraps storage envelope and prioritizes routes referenced by active workflows", () => {
  const storageEnvelope = {
    config: {
      providers: [],
      accounts: [],
      deployments: [
        { id: "d-old-codex", revision: 1, account: "a1", model: null, native: { agent: "codex", model: null, effort: "high" } },
        { id: "d-old-muse", revision: 1, account: "a2", model: null, native: { agent: "muse", model: null, effort: "high" } },
        { id: "d-sol", revision: 1, account: "a1", model: "gpt-6.2-sol", native: { agent: "codex", model: "gpt-6.2-sol", effort: "high" } },
        { id: "d-spark", revision: 1, account: "a2", model: "muse-spark-1.3", native: { agent: "muse", model: "muse-spark-1.3", effort: "xhigh" } },
      ],
      workflows: [
        { id: "bot-team", revision: 1, mode: "leader_worker", worker: { route: "bot-worker", revision: 1 }, leader: { route: "bot-leader", revision: 1 } },
      ],
      routes: [
        {
          id: "codex-to-wonder", revision: 1, unknown: "hold",
          candidates: [
            { deployment: "d-old-codex", revision: 1, effort: "high", enabled: true },
            { deployment: "d-old-muse", revision: 1, effort: "high", enabled: true },
          ],
        },
        {
          id: "bot-worker", revision: 1, unknown: "hold",
          candidates: [
            { deployment: "d-sol", revision: 1, effort: "high", enabled: true },
            { deployment: "d-spark", revision: 1, effort: "xhigh", enabled: true },
          ],
        },
      ],
    },
    sessions: [],
  };
  const decision = decideLaunchFailover({
    event: { agent: "codex", command: "codex", env: {} },
    readings: [
      { agent: "codex", status: "limited", observedAt: fresh },
      { agent: "muse", status: "unknown", observedAt: null },
    ],
    config: storageEnvelope,
    now,
    allowUnknownFallback: true,
  });
  assert.equal(decision.action, "rewrite");
  assert.equal(decision.route, "bot-worker");
  assert.equal(decision.command, "muse --model 'muse-spark-1.3' --variant 'xhigh'");
});

test("failure-triggered cooldown fails over Bot leader v6 antigravity -> claude -> codex and clears on success", () => {
  const leaderConfig = {
    config: {
      providers: [],
      accounts: [],
      deployments: [
        { id: "d-agy", revision: 1, account: "a1", model: "gemini-4-neon", native: { agent: "antigravity", model: "gemini-4-neon", effort: "high" } },
        { id: "d-opus", revision: 1, account: "a2", model: "claude-opus-5-5", native: { agent: "claude", model: "claude-opus-5-5", effort: "high" } },
        { id: "d-astra", revision: 1, account: "a3", model: "gpt-6.2-astra", native: { agent: "codex", model: "gpt-6.2-astra", effort: "ultra" } },
      ],
      workflows: [
        { id: "bot-team", revision: 9, mode: "leader_worker", leader: { route: "bot-leader", revision: 6 }, worker: { route: "bot-worker", revision: 4 } },
      ],
      routes: [
        {
          id: "bot-leader", revision: 6, unknown: "hold",
          candidates: [
            { deployment: "d-agy", revision: 1, effort: "high", enabled: true },
            { deployment: "d-opus", revision: 1, effort: "high", enabled: true },
            { deployment: "d-astra", revision: 1, effort: "ultra", enabled: true },
          ],
        },
      ],
    },
  };
  const tracker = createCooldownTracker(15 * 60_000);
  tracker.trackLaunch("term_lead_1", "antigravity");
  const tripped = tracker.recordStatusEvent(
    { terminalId: "term_lead_1", state: "done", mainAgent: { state: "done", outcome: "failure" } },
    now,
  );
  assert.equal(tripped.action, "tripped");
  assert.equal(tripped.agent, "antigravity");

  // antigravity failed -> routes to Claude Opus 5.5
  const toClaude = decideLaunchFailover({
    event: { agent: "antigravity", command: "agy", env: {} },
    readings: [
      { agent: "claude", status: "unknown", observedAt: null },
      { agent: "codex", status: "ready", observedAt: fresh },
    ],
    config: leaderConfig,
    now: now + 1000,
    allowUnknownFallback: true,
    cooldowns: tracker.snapshot(now + 1000),
  });
  assert.equal(toClaude.action, "rewrite");
  assert.equal(toClaude.route, "bot-leader");
  assert.equal(toClaude.to, "claude");
  assert.equal(toClaude.command, "claude --model 'claude-opus-5-5'");

  // Both antigravity (cooldown) and claude (limited) unavailable -> routes to Codex Astra 6.2 ultra
  const toCodex = decideLaunchFailover({
    event: { agent: "antigravity", command: "agy", env: {} },
    readings: [
      { agent: "claude", status: "limited", observedAt: fresh },
      { agent: "codex", status: "ready", observedAt: fresh },
    ],
    config: leaderConfig,
    now: now + 1000,
    allowUnknownFallback: true,
    cooldowns: tracker.snapshot(now + 1000),
  });
  assert.equal(toCodex.action, "rewrite");
  assert.equal(toCodex.to, "codex");
  assert.equal(toCodex.command, "codex -m 'gpt-6.2-astra' -c 'model_reasoning_effort=ultra'");

  // Successful turn clears the cooldown
  const cleared = tracker.recordStatusEvent(
    { terminalId: "term_lead_1", state: "done", mainAgent: { state: "done", outcome: "success" } },
    now + 2000,
  );
  assert.equal(cleared.action, "cleared");
  assert.deepEqual(tracker.snapshot(now + 2000), {});
});
