// Quota observations are scoped by an adapter. An unverified or stale row cannot supply capacity.

// The pooled provider bucket is the probe scope. A verified deployment revision is used
// only when its account exposes no shared bucket.
export function probeScopes(account, deploymentScope) {
  return account.buckets.length ? account.buckets.map(bucket => "bucket:" + bucket) : [deploymentScope];
}

const scopeKey = /^(bucket:[a-z][a-z0-9_.-]{0,79}|deployment:[a-z][a-z0-9_.-]{0,79}:[1-9][0-9]{0,15})$/;

// Earlier releases prefixed each probe key with its route ID, which gave every route its
// own budget for the same bucket. Fold those records onto the shared scope, keeping the
// latest deadline. A record that cannot be attributed to one scope holds every probe for
// one cooldown instead of being dropped.
export function migrateProbes(probes, now, cooldown) {
  const merged = {};
  let holdUntil = 0;
  for (const [key, value] of Object.entries(probes ?? {})) {
    const scope = scopeKey.test(key) ? key : key.includes(":") ? key.slice(key.indexOf(":") + 1) : null;
    const deadline = Number.isFinite(value) ? value : now + cooldown;
    if (!scope || !scopeKey.test(scope)) {
      holdUntil = Math.max(holdUntil, now + cooldown);
      continue;
    }
    merged[scope] = Math.max(merged[scope] ?? 0, deadline);
  }
  return { probes: merged, holdUntil };
}

export function selectCandidate({ policy, observations, probeUsed, now, role, supported, prefer }) {
  const decisions = [];
  const waitUntil = [];
  const chain = [...policy.candidates];
  if (prefer) chain.sort((a, b) => Number(b.deployment.id === prefer) - Number(a.deployment.id === prefer));
  for (const candidate of chain) {
    const { deployment, account, provider } = candidate;
    const required = ["workspace", "tools", "checkpoint", "fence", ...(role === "leader" ? ["coordinate"] : [])];
    const key = deployment.id;
    const note = reason => decisions.push({ deployment: key, reason });
    if (!candidate.enabled) { note("disabled"); continue; }
    if (!deployment.model || !supported(provider.adapter) || !deployment.efforts.includes(candidate.effort) ||
        !required.every(capability => deployment.capabilities.includes(capability))) {
      note("unverified capability");
      return { mode: "held", reason: "The deployment model, adapter or required capabilities are unverified.", decisions };
    }
    const deploymentScope = "deployment:" + key + ":" + deployment.revision;
    const scopes = [deploymentScope, ...account.buckets.map(bucket => "bucket:" + bucket)];
    const evidence = observations.filter(row => scopes.includes(row.scope) && row.verified === true &&
      Number.isFinite(row.observedAt) && row.observedAt <= now && row.expiresAt > now);
    const cooldowns = evidence.filter(row => row.status === "unavailable" && (row.retryAt ?? Infinity) > now);
    if (cooldowns.length) {
      const next = Math.max(...cooldowns.map(row => row.retryAt ?? Infinity));
      if (Number.isFinite(next)) waitUntil.push(next);
      note("quota or cooldown");
      continue;
    }
    if (evidence.some(row => row.status === "blocked")) {
      note("adapter reported a blocker");
      return { mode: "held", reason: "Adapter reported a blocker.", decisions };
    }
    const available = evidence.some(row => row.scope === deploymentScope && row.status === "available");
    if (!available) {
      const unknown = candidate.unknown ?? policy.route.unknown;
      if (unknown === "skip") { note("unknown quota; skipped"); continue; }
      // One probe slot per quota scope and cooldown, shared by every route, session and
      // deployment that draws on it. The route's own policy only decides whether it may probe.
      const probeKeys = probeScopes(account, deploymentScope);
      if (unknown === "hold" || probeKeys.some(probeUsed)) {
        note("unknown quota; held");
        return { mode: "waiting", reason: "Waiting for a fresh quota observation.", decisions };
      }
      note("bounded quota probe");
      return { mode: "selected", candidate, probeKeys, decisions };
    }
    note("selected");
    return { mode: "selected", candidate, probeKeys: [], decisions };
  }
  return { mode: "waiting", reason: "No eligible deployment. Waiting for capacity or configuration.",
    retryAt: waitUntil.length ? Math.min(...waitUntil) : null, decisions };
}
