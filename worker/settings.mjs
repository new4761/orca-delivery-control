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

export const defaultSettings = {
  name: "Default", revision: 0, trigger: "both", probeMuse: true,
  workers: Object.entries(models).map(([agent, list]) =>
    ({agent, model: Object.keys(list)[0], enabled: agent === "muse"}))
};

export function validSettings(value) {
  return value && typeof value.name === "string" && value.name === value.name.trim() &&
    value.name.length > 0 && value.name.length <= 48 && !/[\x00-\x1f\x7f]/.test(value.name) && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    Object.hasOwn(triggers, value.trigger) && typeof value.probeMuse === "boolean" &&
    Array.isArray(value.workers) && value.workers.length === Object.keys(models).length &&
    value.workers.every(row => row && Object.hasOwn(models, row.agent) &&
      Object.hasOwn(models[row.agent], row.model) && typeof row.enabled === "boolean") &&
    new Set(value.workers.map(row => row.agent)).size === value.workers.length &&
    value.workers.some(row => row.enabled);
}

export function pickWorker(settings, pools, now, museReset, manual = false) {
  const windowFor = (provider, exhausted) => {
    const pool = pools.find(row => row.provider === provider);
    if (pool?.status !== "ok" || !Number.isFinite(pool.observedAt) ||
        pool.observedAt > now || now - pool.observedAt > 300_000) return false;
    return [["session",300], ["weekly",10080]].some(([name, minutes]) => {
      const w = pool.windows?.[name];
      return w?.minutes === minutes && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 &&
        w.usedPercent <= 100 && Number.isSafeInteger(w.resetsAt) && w.resetsAt > now &&
        (exhausted ? w.usedPercent === 100 : w.usedPercent < 100);
    });
  };
  const waiting = settings.trigger === "both" ? ["codex", "claude"] :
    settings.trigger === "ready" ? [] : [settings.trigger];
  if (!manual && waiting.some(agent => !windowFor(agent, true))) {
    return {message: "Waiting for fresh quota readings that confirm the selected trigger."};
  }
  for (const {agent, model, enabled} of settings.workers) {
    if (!enabled || (agent === "muse" && museReset > now) || windowFor(agent, true)) continue;
    // A reported limit without a reset cannot establish available capacity.
    const pool = pools.find(row => row.provider === agent);
    if (["session","weekly"].some(name => pool?.windows?.[name]?.usedPercent === 100 &&
        pool.windows[name].resetsAt == null)) continue;
    if (windowFor(agent, false) || (agent === "muse" && settings.probeMuse)) {
      return {launch: {agent, model, effort: "high"}};
    }
  }
  return {message: museReset > now && settings.workers.filter(row => row.enabled).every(row => row.agent === "muse") ?
    "Muse is out of quota. Waiting for its next available window." : "Waiting for an enabled worker with available quota."};
}
