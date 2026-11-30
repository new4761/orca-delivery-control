import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createRouting } from "./routing.mjs";
import { createSessionRouting } from "./session-routing.mjs";
import { createLauncher, nativeAdapter } from "./launcher.mjs";

const run = promisify(execFile);
const providers = ["codex", "claude", "muse"];
const windows = ["session", "weekly", "monthly", "fableWeekly"];

function epochMillis(value) {
  return Number.isSafeInteger(value) && value >= 1e12 && value < 1e13 ? value : null;
}

function quotaWindow(window) {
  if (!Number.isFinite(window?.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100 ||
      !Number.isSafeInteger(window.windowMinutes) || window.windowMinutes <= 0) return null;
  return { usedPercent: window.usedPercent, minutes: window.windowMinutes, resetsAt: epochMillis(window.resetsAt) };
}

export function quotaSnapshot(reply) {
  const pools = reply?.result?.rateLimits;
  if (reply?.ok !== true || !pools || typeof pools !== "object" || Array.isArray(pools)) {
    throw new Error("Orca account tracker is unavailable.");
  }
  return providers.map(provider => {
    const pool = pools[provider];
    const matched = pool?.provider === provider;
    const observedAt = matched ? epochMillis(pool.updatedAt) : null;
    const status = matched && ["ok", "error", "unavailable"].includes(pool.status) ? pool.status : "unavailable";
    return { provider, observedAt, status,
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
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  for (const executable of executables) {
    try {
      const { stdout } = await run(executable, args, {
        env, signal, timeout, maxBuffer: 2 * 1024 * 1024
      });
      return JSON.parse(stdout);
    } catch (error) {
      // Child process errors can contain unfiltered CLI output.
      if (args[0] === "orchestration" && args[1] === "worker-start" &&
          typeof error.code === "number" && typeof error.stdout === "string") {
        try { return JSON.parse(error.stdout); } catch { /* The launch receipt is unavailable. */ }
      }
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
const workerProviders = new Set([...providers, "opencode", "cursor", "antigravity", "grok", "zcode", "omp", "pi"]);

export function activitySnapshot(reply, observedAt = Date.now()) {
  const result = reply?.result;
  // An unscoped read from the plugin worker should return every Run on this host.
  if (reply?.ok !== true || result?.scope?.source !== "all" || !Array.isArray(result?.workers) ||
      typeof result.page?.hasMore !== "boolean") throw new Error("Local Orca worker activity is unavailable.");
  const workers = result.workers.filter(row => row?.projection?.host?.kind === "local").map(row => {
    const provider = row.projection.provider?.id;
    return {
      provider: workerProviders.has(provider) ? provider : null,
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

let poll;

export default function activate(orca) {
  orca.panels.handle("quota.read", (_input, { signal }) => readLocalQuota(signal));
  orca.panels.handle("activity.read", (_input, { signal }) => readLocalActivity(signal));
  const runNative = args => readOrca(args, undefined, 180_000);
  const sessionRouting = createSessionRouting({ storage: orca.storage, adapter: nativeAdapter({ run: runNative }) });
  const launcher = createLauncher({ run: runNative });
  let discoveryCache = { at: 0, value: null };
  orca.panels.handle("sessions.discovery", async () => {
    if (Date.now() - discoveryCache.at < 30_000 && discoveryCache.value) return { result: discoveryCache.value };
    const value = { agents: await launcher.discoverAgents(), accounts: await launcher.discoverAccounts() };
    discoveryCache = { at: Date.now(), value };
    return { result: value };
  });
  for (const [name, handler] of Object.entries(sessionRouting)) {
    orca.panels.handle("sessions." + name, async input => {
      try {
        return { result: (await handler(input)) ?? null };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "The routing action could not be verified." };
      }
    });
  }
  const route = createRouting({ storage: orca.storage, command: readOrca, quota: readLocalQuota });
  const updateBadge = async state => {
    if (!state) return;
    await orca.host.call("statusBar.update", { id: "delivery-failover",
      text: state.mode === "armed" ? "Failover armed" : "Delivery failover",
      visible: ["armed", "launching", "unknown"].includes(state.mode) }).catch(() => {});
  };
  for (const [name, handler] of Object.entries({ settings: route.settings, configure: route.configure, state: route.state, runs: route.runs,
    tasks: route.tasks, arm: route.arm, pause: route.pause, start: route.start })) {
    orca.panels.handle("route." + name, async (input, { signal }) => {
      const result = await handler(input, signal);
      if (result?.mode) await updateBadge(result);
      return result;
    });
  }
  void route.state().then(updateBadge).catch(() => {});
  poll = setInterval(() => { void route.tick().then(updateBadge).catch(() => {}); }, 60_000);
}

export function deactivate() {
  clearInterval(poll);
}
