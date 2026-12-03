export const models = {
  muse: {"muse-spark-1.3": "Muse Spark 1.3"},
  codex: {"gpt-6.1-terra": "Terra 6.1", "gpt-6.2-sol": "Sol 6.2", "gpt-6.2-astra": "Astra 6.2"},
  claude: {"claude-sonnet-5-5": "Sonnet 5.5", "claude-opus-5-5": "Opus 5.5"}
};

export const triggers = {
  both: "Claude and Codex reach their limits",
  codex: "Codex reaches its limit",
  claude: "Claude reaches its limit",
  ready: "Selected task is ready"
};

// Muse probing is off by default. When an owner enables it, the probe is limited to the
// one documented case where Orca reports a fresh, scoped Muse row with no usage windows.
export const probeScope = "missing-usage";
export const probeCooldown = 15 * 60_000;

export const defaultSettings = {
  name: "Default", revision: 0, trigger: "both", probeMuse: false, probeScope,
  workers: Object.entries(models).map(([agent, list]) =>
    ({agent, model: Object.keys(list)[0], enabled: agent === "muse"}))
};

export function validSettings(value) {
  return value && typeof value.name === "string" && value.name === value.name.trim() &&
    value.name.length > 0 && value.name.length <= 48 && !/[\x00-\x1f\x7f]/.test(value.name) && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    Object.hasOwn(triggers, value.trigger) && typeof value.probeMuse === "boolean" &&
    (value.probeScope === undefined || value.probeScope === probeScope) &&
    Array.isArray(value.workers) && value.workers.length === Object.keys(models).length &&
    value.workers.every(row => row && Object.hasOwn(models, row.agent) &&
      Object.hasOwn(models[row.agent], row.model) && typeof row.enabled === "boolean") &&
    new Set(value.workers.map(row => row.agent)).size === value.workers.length &&
    value.workers.some(row => row.enabled);
}

// A preset saved before scoped probing existed keeps its choice but cannot probe until an
// owner reviews and saves it again.
export const probeAuthorized = settings => settings.probeMuse === true && settings.probeScope === probeScope;

const required = [["session", 300], ["weekly", 10080]];
const fresh = (pool, now) => Number.isFinite(pool.observedAt) && pool.observedAt <= now && now - pool.observedAt <= 300_000;
const reported = (window, minutes) => window?.minutes === minutes && Number.isFinite(window.usedPercent) &&
  window.usedPercent >= 0;
const resets = (window, now) => Number.isSafeInteger(window.resetsAt) && window.resetsAt > now;

// Classify one provider row. Only "verified" can supply capacity for a dispatch:
// every applicable window is reported, fresh, under its limit and resets in the future,
// and the reading is scoped to the account an Orca launch would use on this host.
export function allowance(pools, provider, now) {
  const pool = pools.find(row => row.provider === provider);
  if (!pool) return "unreported";
  if (pool.status === "error") return "provider_error";
  if (pool.status !== "ok") return "unavailable";
  if (!fresh(pool, now)) return "stale";
  const rows = required.map(([name, minutes]) => [pool.windows?.[name], minutes]);
  if (rows.some(([window, minutes]) => reported(window, minutes) && window.usedPercent >= 100)) return "exhausted";
  if (pool.scope !== "host-system") return "scope_unverified";
  if (Object.keys(pool.windows ?? {}).length === 0) return "missing_usage";
  if (rows.every(([window, minutes]) => reported(window, minutes) && window.usedPercent < 100 && resets(window, now))) {
    return "verified";
  }
  return "partial";
}

export function pickWorker(settings, pools, now, museReset, manual = false, probeUsed = () => false) {
  const windowFor = (provider, exhausted) => {
    const pool = pools.find(row => row.provider === provider);
    if (pool?.status !== "ok" || !fresh(pool, now)) return false;
    return required.some(([name, minutes]) => {
      const w = pool.windows?.[name];
      return w?.minutes === minutes && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 &&
        w.usedPercent <= 100 && resets(w, now) && (exhausted ? w.usedPercent === 100 : w.usedPercent < 100);
    });
  };
  const waiting = settings.trigger === "both" ? ["codex", "claude"] :
    settings.trigger === "ready" ? [] : [settings.trigger];
  if (!manual && waiting.some(agent => !windowFor(agent, true))) {
    return {message: "Waiting for fresh quota readings that confirm the selected trigger.", decisions: []};
  }
  const decisions = [];
  for (const {agent, model, enabled} of settings.workers) {
    if (!enabled) continue;
    if (agent === "muse" && museReset > now) { decisions.push({agent, reason: "known_cooldown"}); continue; }
    // A reported limit without a reset cannot establish available capacity.
    const pool = pools.find(row => row.provider === agent);
    const state = ["session", "weekly"].some(name => pool?.windows?.[name]?.usedPercent >= 100 &&
      pool.windows[name].resetsAt == null) ? "exhausted" : allowance(pools, agent, now);
    if (state === "verified") {
      decisions.push({agent, reason: "verified_allowance"});
      return {launch: {agent, model, effort: "high"}, reason: "verified_allowance", decisions};
    }
    if (state === "missing_usage" && agent === "muse" && probeAuthorized(settings)) {
      if (probeUsed(agent)) { decisions.push({agent, reason: "probe_slot_used"}); continue; }
      decisions.push({agent, reason: "missing_usage_probe"});
      return {launch: {agent, model, effort: "high"}, probe: agent, reason: "missing_usage_probe", decisions};
    }
    decisions.push({agent, reason: state});
  }
  return {decisions, message: museReset > now && settings.workers.filter(row => row.enabled).every(row => row.agent === "muse") ?
    "Muse is out of quota. Waiting for its next available window." : "Waiting for an enabled worker with available quota."};
}
