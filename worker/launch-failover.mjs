import { defaults, find } from "./registry.mjs";

const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const SAFE_ARG = /^[A-Za-z0-9._:/@-]{1,120}$/;

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function safeToken(value) {
  return typeof value === "string" && SAFE_ARG.test(value) ? value : null;
}

function readingFor(readings, agent) {
  if (!Array.isArray(readings) || typeof agent !== "string") return null;
  return readings.find(r => r && r.agent === agent) ?? null;
}

function isFresh(reading, now, maxAgeMs) {
  if (!reading || !Number.isFinite(reading.observedAt)) return false;
  const age = now - reading.observedAt;
  return age >= -60_000 && age <= maxAgeMs;
}

export function isProviderExhausted(readings, agent, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, cooldowns = null) {
  if (cooldowns && typeof cooldowns === "object") {
    const entry = cooldowns[agent];
    if (entry && Number.isFinite(entry.until) && entry.until > now) return true;
  }
  const r = readingFor(readings, agent);
  if (!isFresh(r, now, maxAgeMs)) return false;
  if (r.status === "limited" || r.status === "failover" || r.status === "quota_exhausted") return true;
  if (r.windows && typeof r.windows === "object") {
    return Object.values(r.windows).some(w => {
      const pct = w?.used_percent ?? w?.usedPercent;
      return Number.isFinite(pct) && pct >= 100;
    });
  }
  return false;
}

export function createCooldownTracker(defaultDurationMs = 15 * 60_000) {
  const terminalAgents = new Map();
  const active = new Map();

  function prune(now) {
    for (const [agent, entry] of active) {
      if (!Number.isFinite(entry.until) || entry.until <= now) active.delete(agent);
    }
  }

  return {
    trackLaunch(terminalId, agent) {
      if (typeof terminalId !== "string" || !terminalId || typeof agent !== "string" || !agent) return;
      terminalAgents.set(terminalId, agent);
      if (terminalAgents.size > 200) {
        const oldest = terminalAgents.keys().next().value;
        if (oldest) terminalAgents.delete(oldest);
      }
    },
    trip(agent, durationMs = defaultDurationMs, reason = "recent_turn_failure", now = Date.now()) {
      if (typeof agent !== "string" || !agent || !Number.isFinite(durationMs) || durationMs <= 0) return null;
      const entry = { until: now + durationMs, reason: String(reason) };
      active.set(agent, entry);
      return entry;
    },
    clear(agent) {
      if (typeof agent === "string") active.delete(agent);
    },
    recordStatusEvent(event, now = Date.now()) {
      const outcome = event?.mainAgent?.outcome;
      if (outcome !== "failure" && outcome !== "success") return null;
      const agent = (typeof event?.terminalId === "string" && terminalAgents.get(event.terminalId)) || null;
      if (!agent) return null;
      if (outcome === "failure") {
        const entry = this.trip(agent, defaultDurationMs, "recent_turn_failure", now);
        return { action: "tripped", agent, ...entry };
      }
      if (active.has(agent)) {
        active.delete(agent);
        return { action: "cleared", agent };
      }
      return null;
    },
    snapshot(now = Date.now()) {
      prune(now);
      return Object.fromEntries([...active.entries()].map(([agent, entry]) => [agent, { ...entry }]));
    },
  };
}

export function isProviderHealthy(readings, agent, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS) {
  const r = readingFor(readings, agent);
  if (!isFresh(r, now, maxAgeMs)) return false;
  if (r.status !== "ready" && r.status !== "healthy") return false;
  if (r.windows && typeof r.windows === "object") {
    const blocked = Object.values(r.windows).some(w => {
      const pct = w?.used_percent ?? w?.usedPercent;
      return Number.isFinite(pct) && pct >= 100;
    });
    if (blocked) return false;
  }
  return true;
}

function latestById(rows) {
  const latest = new Map();
  for (const row of rows ?? []) {
    if (!row?.id) continue;
    const prev = latest.get(row.id);
    if (!prev || (row.revision ?? 0) > (prev.revision ?? 0)) latest.set(row.id, row);
  }
  return [...latest.values()].filter(r => !r.archived);
}

function latestActiveRoutes(config) {
  const routes = latestById(Array.isArray(config?.routes) ? config.routes : defaults.routes);
  const workflows = latestById(Array.isArray(config?.workflows) ? config.workflows : defaults.workflows);
  const activeRouteIds = new Set();
  for (const wf of workflows) {
    for (const role of ["worker", "leader", "single"]) {
      if (wf[role]?.route) activeRouteIds.add(wf[role].route);
    }
  }
  return [
    ...routes.filter(r => activeRouteIds.has(r.id)),
    ...routes.filter(r => !activeRouteIds.has(r.id)),
  ];
}

function resolveCandidate(config, candidate) {
  const deployments = Array.isArray(config?.deployments) ? config.deployments : defaults.deployments;
  const accounts = Array.isArray(config?.accounts) ? config.accounts : defaults.accounts;
  const deployment = find(deployments, candidate.deployment, candidate.revision)
    ?? find(defaults.deployments, candidate.deployment, candidate.revision);
  const account = deployment && (find(accounts, deployment.account) ?? find(defaults.accounts, deployment.account));
  const rawProvider = account?.provider ?? null;
  const providerAgent = rawProvider ? rawProvider.replace(/^native\./, "") : null;
  const agent = candidate.agent ?? deployment?.native?.agent ?? providerAgent;
  const model = safeToken(deployment?.native?.model ?? deployment?.model ?? null);
  const rawEffort = deployment?.native?.effort ?? (candidate.effort && candidate.effort !== "default" ? candidate.effort : null);
  const effort = safeToken(rawEffort);
  return { agent, model, effort };
}

export function buildAgentCommand(agent, model = null, effort = null) {
  const safeModel = safeToken(model);
  const safeEffort = safeToken(effort);
  switch (agent) {
    case "muse": {
      const parts = ["muse"];
      if (safeModel) parts.push("--model", shellQuote(safeModel));
      if (safeEffort) parts.push("--variant", shellQuote(safeEffort));
      return parts.join(" ");
    }
    case "codex": {
      const parts = ["codex"];
      if (safeModel) parts.push("-m", shellQuote(safeModel));
      if (safeEffort) parts.push("-c", shellQuote(`model_reasoning_effort=${safeEffort}`));
      return parts.join(" ");
    }
    case "claude": {
      const parts = ["claude"];
      if (safeModel) parts.push("--model", shellQuote(safeModel));
      return parts.join(" ");
    }
    case "pi": {
      const parts = ["pi"];
      if (safeModel) parts.push("--model", shellQuote(safeModel));
      if (safeEffort) parts.push("--thinking", shellQuote(safeEffort));
      return parts.join(" ");
    }
    case "antigravity": {
      const parts = ["agy"];
      if (safeModel) parts.push("--model", shellQuote(safeModel));
      if (safeEffort) parts.push("--effort", shellQuote(safeEffort));
      return parts.join(" ");
    }
    default:
      return null;
  }
}

export function decideLaunchFailover({
  event,
  readings,
  config = defaults,
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  allowUnknownFallback = false,
  cooldowns = null,
}) {
  const agent = event?.agent;
  if (typeof agent !== "string" || !agent) return { action: "pass", reason: "invalid_agent" };
  if (event?.env?.ODC_NO_FAILOVER === "1") return { action: "pass", reason: "opt_out" };
  if (!isProviderExhausted(readings, agent, now, maxAgeMs, cooldowns)) {
    return { action: "pass", reason: "not_exhausted" };
  }
  const cfg = config?.config && typeof config.config === "object" ? config.config : config;
  const routes = latestActiveRoutes(cfg);
  const pickCandidate = (route, candidates, requireHealthy) => {
    for (const candidate of candidates) {
      if (!candidate.agent || candidate.agent === agent) continue;
      if (requireHealthy) {
        if (isProviderExhausted(readings, candidate.agent, now, maxAgeMs, cooldowns)) continue;
        if (!isProviderHealthy(readings, candidate.agent, now, maxAgeMs)) continue;
      } else if (isProviderExhausted(readings, candidate.agent, now, maxAgeMs, cooldowns)) {
        continue;
      }
      const command = buildAgentCommand(candidate.agent, candidate.model, candidate.effort);
      if (!command) continue;
      return {
        action: "rewrite",
        from: agent,
        to: candidate.agent,
        route: route.id,
        model: candidate.model,
        effort: candidate.effort,
        command,
        env: {
          ...(event.env ?? {}),
          ODC_FAILOVER_FROM: agent,
          ODC_FAILOVER_TO: candidate.agent,
          ODC_FAILOVER_ROUTE: route.id,
          ODC_NO_FAILOVER: "1",
        },
      };
    }
    return null;
  };
  for (const route of routes) {
    const enabled = (route.candidates ?? []).filter(c => c?.enabled === true).map(c => resolveCandidate(cfg, c));
    if (!enabled.length || enabled[0].agent !== agent) continue;
    const fallbacks = enabled.slice(1);
    const allowUnknown = allowUnknownFallback || route.unknown === "skip" || route.unknown === "probe";
    const picked = pickCandidate(route, fallbacks, !allowUnknown);
    if (picked) return picked;
  }
  return { action: "pass", reason: "no_healthy_fallback" };
}
