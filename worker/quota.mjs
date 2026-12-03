import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createSessionRouting } from "./session-routing.mjs";
import { createLauncher } from "./launcher.mjs";
import { build, contract, version } from "./build.mjs";
import { providerRead, reviewItem, listBots, listItems } from "./provider-read.mjs";
import { runtimeProfile, startSupervisor } from "./supervisor.mjs";
import { createCooldownTracker, decideLaunchFailover } from "./launch-failover.mjs";

const run = promisify(execFile);
const agentId = /^[a-z][a-z0-9._-]{0,79}$/;
const windows = ["session", "weekly", "monthly", "fableWeekly"];

function epochMillis(value) {
  return Number.isSafeInteger(value) && value >= 1e12 && value < 1e13 ? value : null;
}

function quotaWindow(window) {
  if (!Number.isFinite(window?.usedPercent) || window.usedPercent < 0 ||
      !Number.isSafeInteger(window.windowMinutes) || window.windowMinutes <= 0) return null;
  return { usedPercent: window.usedPercent, minutes: window.windowMinutes, resetsAt: epochMillis(window.resetsAt) };
}

// Orca's tracker rows carry no account ID. A row is scoped to the account an Orca launch
// uses only when the tracker reads the host runtime and the provider has no managed
// account selected (the system default). Anything else cannot qualify a dispatch.
function trackerScope(result, provider) {
  const target = result.rateLimits?.[provider + "Target"];
  if (target != null && target?.runtime !== "host") return "remote-runtime";
  const accounts = result[provider];
  if (accounts == null) return "host-system";
  if (typeof accounts !== "object" || Array.isArray(accounts)) return "unknown";
  if (accounts.activeAccountId != null || accounts.activeAccountIdsByRuntime?.host != null) return "managed-account";
  return "host-system";
}

export function quotaSnapshot(reply) {
  const pools = reply?.result?.rateLimits;
  if (reply?.ok !== true || !pools || typeof pools !== "object" || Array.isArray(pools)) {
    throw new Error("Orca account tracker is unavailable.");
  }
  return Object.keys(pools).filter(key => agentId.test(key) && typeof pools[key]?.provider === "string").map(provider => {
    const pool = pools[provider];
    const matched = pool?.provider === provider;
    const observedAt = matched ? epochMillis(pool.updatedAt) : null;
    const status = matched && ["ok", "error", "unavailable"].includes(pool.status) ? pool.status : "unavailable";
    return { provider, observedAt, status, scope: trackerScope(reply.result, provider),
      windows: status === "ok" && observedAt ? Object.fromEntries(windows.flatMap(name => {
        const value = quotaWindow(pool[name]);
        return value ? [[name, value]] : [];
      })) : {} };
  });
}

async function readOrca(args, signal, timeout = 8_000) {
  // Use fixed local CLI locations and no environment overrides from the panel.
  const executables = ["/Applications/Orca.app/Contents/Resources/bin/orca",
    join(homedir(), "Applications/Orca.app/Contents/Resources/bin/orca"),
    "/usr/local/bin/orca", "/opt/homebrew/bin/orca"];
  const env = { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const profile = await runtimeProfile();
  if (!profile) throw new Error("The local Orca runtime profile could not be verified.");
  env.ORCA_USER_DATA_PATH = profile;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  for (const executable of executables) {
    try {
      const { stdout } = await run(executable, args, {
        env, signal, timeout, maxBuffer: 2 * 1024 * 1024
      });
      return JSON.parse(stdout);
    } catch (error) {
      // Child process errors can contain unfiltered CLI output.
      if (error.code !== "ENOENT") break;
    }
  }
  throw new Error("The local Orca command could not be verified.");
}

export async function readLocalQuota(signal) {
  // Account discovery is host-local and rejects environment selectors.
  return quotaSnapshot(await readOrca(["account", "list", "--json"], signal));
}

const dispatchStates = ["pending", "dispatched", "completed", "failed", "cancelled", "revoked"];
const terminalStates = ["active", "reclaimable", "retained", "released", "release_pending", "release_unknown"];
export function activitySnapshot(reply, observedAt = Date.now()) {
  const result = reply?.result;
  // An unscoped read from the plugin worker should return every Run on this host.
  if (reply?.ok !== true || result?.scope?.source !== "all" || !Array.isArray(result?.workers) ||
      typeof result.page?.hasMore !== "boolean") throw new Error("Local Orca worker activity is unavailable.");
  const workers = result.workers.filter(row => row?.projection?.host?.kind === "local").map(row => {
    const provider = row.projection.provider?.id;
    return {
      provider: dispatchStates.includes(row.dispatchStatus) && typeof provider === "string" && agentId.test(provider) ? provider : null,
      dispatch: dispatchStates.includes(row.dispatchStatus) ? row.dispatchStatus : null,
      terminal: terminalStates.includes(row.terminalState) ? row.terminalState : null,
      observedAt: epochMillis(row.projection.evidence?.lastObservedAt)
    };
  });
  return { observedAt, workers, hasMore: result.page.hasMore };
}

export async function readLocalActivity(signal) {
  const reply = await readOrca(["orchestration", "worker-list", "--environment", "local", "--limit", "20", "--full", "--json"], signal);
  return activitySnapshot(reply);
}

let supervisor;
let subscription;
let launchHook;
let healthTimer;

export default function activate(orca) {
  return activateWith(orca);
}

// Dependencies are injectable so the packaged wiring can be tested without starting the
// resident supervisor, provider readers or the Orca CLI.
export function activateWith(orca, {
  startSupervisor: start = startSupervisor,
  providerRead: readProviders = providerRead,
  run: runNative = args => readOrca(args, undefined, 15_000),
  manifest = () => readFile(new URL("../orca-plugin.json", import.meta.url), "utf8"),
  healthInterval = 60_000,
} = {}) {
  if (supervisor) return;
  // A worker-owned status item activates the resident even with its HTML panel closed.
  supervisor = start(snapshot => {
    void orca.host.call("statusBar.update", { id: "delivery-supervisor", visible: snapshot.tasks.length > 0,
      text: "Watched workers · " + snapshot.tasks.length }).catch(() => {});
  }, { botOnly: true, includeSupervised: true });
  orca.panels.handle("supervisor.read", () => ({ ...supervisor.read(), build, version, contract }));
  const failoverHistory = [];
  const cooldowns = createCooldownTracker(15 * 60_000);
  let cachedReadings = [];
  let cachedReadingsAt = 0;
  let cachedConfig = null;
  async function refreshLaunchCache() {
    try {
      const [readings, stored] = await Promise.all([
        readProviders(["codex", "muse", "claude"]).catch(() => null),
        orca.storage?.get?.("delivery-control-session-routing-v1").catch(() => null),
      ]);
      if (Array.isArray(readings)) {
        cachedReadings = readings;
        cachedReadingsAt = Date.now();
      }
      if (stored && typeof stored === "object") cachedConfig = stored;
    } catch {
      // Keep last cached readings; never throw from background refresh.
    }
  }
  void refreshLaunchCache();
  healthTimer = setInterval(() => { void refreshLaunchCache(); }, healthInterval);
  healthTimer.unref?.();
  orca.panels.handle("failover.status", () => ({
    observedAt: cachedReadingsAt || null,
    providers: cachedReadings.map(({ agent, status, observedAt, reason }) => ({
      agent: agent ?? null,
      status: status ?? "unknown",
      observedAt: observedAt ?? null,
      reason: reason ?? null,
    })),
    cooldowns: cooldowns.snapshot(),
    history: failoverHistory.slice(0, 25),
  }));
  orca.panels.handle("failover.cooldown", input => {
    const agent = typeof input?.agent === "string" ? input.agent : "";
    if (!agentId.test(agent)) return { ok: false, error: "Invalid agent id." };
    if (input?.clear) {
      cooldowns.clear(agent);
      return { ok: true, cooldowns: cooldowns.snapshot() };
    }
    const minutes = Number.isFinite(input?.minutes) && input.minutes > 0 && input.minutes <= 240 ? input.minutes : 15;
    cooldowns.trip(agent, minutes * 60_000, "manual_cooldown");
    return { ok: true, cooldowns: cooldowns.snapshot() };
  });
  // Packages with an already-declared status subscription or launch hook activate them here.
  const active = supervisor;
  void manifest().then(raw => {
    const manifest = JSON.parse(raw);
    if (active === supervisor && manifest.contributes?.events?.some(e => e.on === "agent.status.changed")) {
      subscription = orca.events.on("agent.status.changed", event => {
        const update = cooldowns.recordStatusEvent(event);
        if (update?.action === "tripped") {
          orca.log?.(`Cooldown tripped for ${update.agent} (${update.reason}) until ${new Date(update.until).toISOString()}`);
        } else if (update?.action === "cleared") {
          orca.log?.(`Cooldown cleared for ${update.agent} after successful turn`);
        }
        active.wake(event);
      });
    }
    if (active === supervisor && typeof orca.hooks?.on === "function" &&
        manifest.contributes?.hooks?.some(h => h.event === "agent.launch.before")) {
      launchHook = orca.hooks.on("agent.launch.before", (event, next) => {
        const decision = decideLaunchFailover({
          event,
          readings: cachedReadings,
          config: cachedConfig ?? undefined,
          allowUnknownFallback: true,
          cooldowns: cooldowns.snapshot(),
        });
        if (decision.action !== "rewrite") {
          cooldowns.trackLaunch(event.terminalId, event.agent);
          return next(event);
        }
        cooldowns.trackLaunch(event.terminalId, decision.to);
        failoverHistory.unshift({
          at: Date.now(), from: decision.from, to: decision.to, route: decision.route,
          model: decision.model, effort: decision.effort, workspaceId: event.workspaceId ?? null,
        });
        if (failoverHistory.length > 25) failoverHistory.length = 25;
        orca.log?.(`Pre-launch failover: ${decision.from} -> ${decision.to} (route ${decision.route})`);
        return next({ ...event, command: decision.command, env: decision.env });
      });
    }
  }).catch(() => {});
  orca.panels.handle("quota.read", (_input, { signal }) => readLocalQuota(signal));
  orca.panels.handle("activity.read", (_input, { signal }) => readLocalActivity(signal));
  const sessionRouting = createSessionRouting({ storage: orca.storage, configurationOnly: true });
  const launcher = createLauncher({ run: runNative });
  let discoveryCache;
  let loading;
  async function discovery() {
    if (discoveryCache && Date.now() - discoveryCache.at < 60_000) return discoveryCache;
    const [agents, accounts] = await Promise.all([launcher.discoverAgents(), launcher.discoverAccounts()]);
    const readings = await readProviders(agents.map(a => a.id)).catch(() => []);
    if (Array.isArray(readings) && readings.length) {
      cachedReadings = readings;
      cachedReadingsAt = Date.now();
    }
    discoveryCache = { at: Date.now(), agents, accounts, readings, build };
    return discoveryCache;
  }
  orca.panels.handle("sessions.discovery", async () => {
    loading ??= discovery().finally(() => { loading = null; });
    return { result: await loading };
  });
  orca.panels.handle("workers.bots", () => listBots(runNative));
  orca.panels.handle("workers.items", input => listItems(input, runNative));
  orca.panels.handle("workers.review", input => reviewItem(input?.item, runNative, input?.bot));
  for (const [name, handler] of Object.entries(sessionRouting)) {
    orca.panels.handle("sessions." + name, async input => {
      try {
        const result = (await handler(input)) ?? null;
        if (name === "configure" || name === "archive") {
          void orca.storage?.get?.("delivery-control-session-routing-v1")
            .then(stored => { if (stored && typeof stored === "object") cachedConfig = stored; })
            .catch(() => {});
        }
        return { result };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "The routing action could not be verified." };
      }
    });
  }
}

export function deactivate() {
  clearInterval(healthTimer);
  healthTimer = undefined;
  launchHook?.dispose?.();
  launchHook = undefined;
  subscription?.dispose();
  subscription = undefined;
  supervisor?.stop();
  supervisor = undefined;
}
