import { randomUUID } from "node:crypto";

const legacyKeys = [
  "delivery-control-settings-v1", "delivery-control-route-v1",
  "delivery-control-muse-cooldown-v1", "delivery-control-session-routing-v1",
  "delivery-control-draft-v1", "delivery-control-presets-v1", "delivery-control-snapshot-v1"
];
const stockRoutes = new Set(["deep-reasoning", "balanced"]);
const array = value => Array.isArray(value) ? value : [];
const profileId = value => typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value);
const label = value => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 100) : "";
const fallback = (agentProfileId, role, model, effort) =>
  profileId(agentProfileId) ? [{ id: randomUUID(), role, agentProfileId,
    legacyOptions: [label(model), label(effort)].filter(Boolean).join(" · ") }] : [];
const policyStages = policy => ["leader", "worker"].flatMap(role => array(policy?.roles?.[role]?.models)
  .filter(row => row?.enabled === true)
  .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
  .flatMap(row => fallback(row.provider_hint, role === "leader" ? "Leader" : "Worker",
    row.provider_model_id ?? row.alias, row.effort)));

export async function migrate(storage, now) {
  const entries = await Promise.all(legacyKeys.map(async key => [key, await storage.get(key)]));
  const old = Object.fromEntries(entries);
  const drafts = [];
  const names = new Set();
  function add(rawName, stages) {
    const base = label(rawName);
    if (!base || base.toLowerCase() === "default fixture" || !stages.length) return;
    let name = base;
    for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = base.slice(0, 90) + " (" + suffix + ")";
    names.add(name.toLowerCase());
    drafts.push({ id: randomUUID(), name, stages: [{ id: randomUUID(), role: "Leader", agentProfileId: "" }, ...stages] });
  }
  for (const preset of array(old["delivery-control-settings-v1"]?.presets)) {
    if (preset?.revision > 0 || (preset?.name && preset.name !== "Default")) {
      add(preset.name, array(preset.workers).flatMap(row => row?.enabled === true
        ? fallback(row.agent, "Worker", row.model) : []));
    }
  }
  const config = old["delivery-control-session-routing-v1"]?.config;
  const latest = new Map();
  for (const route of array(config?.routes)) {
    if (route?.id && (latest.get(route.id)?.revision ?? 0) < route.revision) latest.set(route.id, route);
  }
  for (const route of latest.values()) {
    if (route.archived || (route.revision === 1 && stockRoutes.has(route.id))) continue;
    add(route.label, array(route.candidates).flatMap(candidate => {
      if (candidate?.enabled !== true) return [];
      const deployment = array(config.deployments).find(row =>
        row && row.id === candidate.deployment && row.revision === candidate.revision);
      const account = deployment && array(config.accounts).find(row => row?.id === deployment.account);
      const provider = account && array(config.providers).find(row => row?.id === account.provider);
      return provider ? fallback(provider.id, "Fallback", deployment.model ?? deployment.label, candidate.effort) : [];
    }));
  }
  for (const preset of array(old["delivery-control-presets-v1"]?.presets)) {
    const policy = array(preset?.versions).at(-1)?.policy;
    add(preset?.name, policyStages(policy));
  }
  const draft = old["delivery-control-draft-v1"];
  if (draft?.version > 0 || draft?.revision > 1) {
    add("Previous routing draft", policyStages(draft.policy ?? draft));
  }
  // The old keys are the lossless archive. VNext never reads them again or writes to them.
  return { migratedAt: now, archivedKeys: entries.filter(([, value]) => value != null).map(([key]) => key), drafts };
}
