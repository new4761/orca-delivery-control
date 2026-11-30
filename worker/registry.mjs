import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const defaults = JSON.parse(readFileSync(new URL("./routing-defaults.json", import.meta.url), "utf8"));
const idPattern = /^[a-z][a-z0-9_.-]{0,79}$/;
export const id = value => typeof value === "string" && idPattern.test(value);
const scalar = value => typeof value === "string" && !!value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
const list = (items, validate) => Array.isArray(items) && items.length <= 64 &&
  new Set(items).size === items.length && items.every(validate);
export const revision = value => Number.isSafeInteger(value) && value > 0;
export function find(rows, key, n) {
  const matches = rows.filter(row => row.id === key && (n === undefined || row.revision === n));
  return matches.length === 1 ? matches[0] : undefined;
}
const recent = (rows, key) => rows.findLast(row => row.id === key);
const policies = ["hold", "skip", "probe"];
const recoveries = ["stay", "manual", "safe"];
const surfaces = ["chat", "terminal"];
const agentId = (value) => value == null ||
  (typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(value));
const freeText = (value, max) => value == null ||
  (typeof value === "string" && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value));
const roles = new Set(["single", "leader", "worker"]);
const adapters = ["fixture", "orca-agent", "gateway"];
const capabilities = ["workspace", "tools", "checkpoint", "fence", "coordinate"];
const identity = row => id(row.id) && scalar(row.label);
const versioned = (rows, row, previous) => {
  const current = recent(rows, row.id);
  if ((current?.revision ?? 0) !== previous) throw Error("Configuration changed. Reload and review the latest revision.");
  if (current?.archived) throw Error("Archived configuration cannot be edited.");
  rows.push({ ...row, revision: previous + 1 });
};

// A native picker selection is stored in the same pinned deployment registry as legacy routes.
// These records carry no credential and grant no launch capability.
function nativeCandidate(config, row) {
  const { agent, account, model, effort, surface } = row.native;
  if (!agent || !agentId(agent) || !/^(system|managed-[0-9a-f]{16})$/.test(account) ||
      (model !== null && (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/.test(model))) ||
      (effort !== null && (!model || !id(effort))) || (surface !== null && !surfaces.includes(surface))) {
    throw Error("Review the native stage selections.");
  }
  const native = { agent, account, model, effort, surface };
  const agentKey = "native." + agent, accountKey = agentKey + "." + account;
  const key = "native." + createHash("sha256").update(JSON.stringify(native)).digest("hex").slice(0, 32);
  const ensure = (rows, record) => {
    const current = recent(rows, record.id);
    if (!current) rows.push({ ...record, discovered: true });
    else if (!current.discovered || current.archived) throw Error("The native profile reference is unavailable.");
  };
  ensure(config.providers, { id: agentKey, label: agent, adapter: "orca-agent" });
  ensure(config.accounts, { id: accountKey, label: account, provider: agentKey, buckets: [], credentialRef: null });
  ensure(config.deployments, { id: key, revision: 1, label: model ?? "Orca default", account: accountKey,
    host: "local", model, efforts: [effort ?? "default"], capabilities: [], native });
  return { ...row, deployment: key, revision: 1, agent, surface, effort: effort ?? "default" };
}

const roleNames = mode => mode === "single" ? ["single"] : ["leader", "worker"];

// Append one new snapshot per affected workflow, including when both roles use the same preset.
// Assigned sessions continue to resolve the exact workflow snapshot they started with.
export function syncWorkflowPresets(config) {
  const routes = new Map(config.routes.map(route => [route.id, route]));
  const workflows = new Map(config.workflows.map(workflow => [workflow.id, workflow]));
  let changed = false;
  for (const workflow of workflows.values()) {
    if (workflow.archived) continue;
    const updates = {};
    for (const role of roleNames(workflow.mode)) {
      const ref = workflow[role];
      const latest = routes.get(ref?.route);
      if (latest && !latest.archived && ref.revision !== latest.revision) {
        updates[role] = { route: latest.id, revision: latest.revision };
      }
    }
    if (Object.keys(updates).length) {
      versioned(config.workflows, { ...workflow, ...updates }, workflow.revision);
      changed = true;
    }
  }
  return changed;
}

export function configure(config, { kind, value, previous = 0 }) {
  if (!value || !identity(value)) throw Error("Enter a name and valid ID.");
  const { id: key, label } = value;
  switch (kind) {
    case "provider": {
      if (!adapters.includes(value.adapter) || find(config.providers, key)) throw Error("Choose an adapter and new provider ID.");
      config.providers.push({ id: key, label, adapter: value.adapter });
      break;
    }
    case "account": {
      if (!find(config.providers, value.provider) || find(config.accounts, key) ||
          !list(value.buckets, id) || (value.credentialRef != null && !id(value.credentialRef))) {
        throw Error("Choose a provider, a new account ID and valid references.");
      }
      config.accounts.push({ id: key, label, provider: value.provider, buckets: value.buckets,
        credentialRef: value.credentialRef ?? null });
      break;
    }
    case "deployment": {
      if (!find(config.accounts, value.account) || !id(value.host) ||
          (value.model !== null && (!scalar(value.model) || !/^[A-Za-z0-9][A-Za-z0-9_./:@-]*$/.test(value.model))) ||
          !list(value.efforts, id) || !value.efforts.length || !list(value.capabilities, x => capabilities.includes(x))) {
        throw Error("Choose an account and enter valid host, model, effort and capability settings.");
      }
      versioned(config.deployments, { id: key, label, account: value.account, host: value.host,
        model: value.model, efforts: value.efforts, capabilities: value.capabilities }, previous);
      break;
    }
    case "route": {
      const rows = value.candidates;
      if (!Array.isArray(rows) || !rows.some(x => x?.enabled === true) ||
          !policies.includes(value.unknown) || !Number.isInteger(value.retryLimit) || value.retryLimit < 0 || value.retryLimit > 5 ||
          !freeText(value.instructions, 2000) || (value.recovery != null && !recoveries.includes(value.recovery))) {
        throw Error("Choose enabled candidates, an unknown quota policy and a retry limit from 0 to 5.");
      }
      const seen = new Set();
      const candidates = rows.map(input => {
        const row = input?.native ? nativeCandidate(config, input) : input;
        const deployment = row && revision(row.revision) && find(config.deployments, row.deployment, row.revision);
        if (!deployment || recent(config.deployments, row.deployment)?.archived ||
            !deployment.efforts.includes(row.effort) || (!deployment.native && seen.has(deployment.id)) ||
            typeof row.enabled !== "boolean" || (row.unknown != null && !policies.includes(row.unknown)) ||
            !freeText(row.notes, 500) || !agentId(row.agent) ||
            (row.surface != null && !surfaces.includes(row.surface))) {
          throw Error("Remove duplicates or unavailable deployments and check the selected efforts.");
        }
        seen.add(deployment.id);
        const { deployment: key, revision: n, effort, enabled, unknown, notes, agent, surface } = row;
        return { deployment: key, revision: n, effort, enabled, ...(unknown && { unknown }),
          ...(notes ? { notes } : {}), ...(agent ? { agent } : {}), ...(surface ? { surface } : {}) };
      });
      versioned(config.routes, { id: key, label, candidates, unknown: value.unknown, retryLimit: value.retryLimit,
        instructions: value.instructions ?? "", recovery: value.recovery ?? "stay" }, previous);
      break;
    }
    case "workflow": {
      if (!["single", "leader_worker"].includes(value.mode)) throw Error("Choose a workflow topology.");
      const single = value.mode === "single";
      const required = roleNames(value.mode);
      if (!single && value.workers !== 1) throw Error("The controller currently supports one worker slot.");
      const refs = required.map(role => {
        const ref = value[role];
        const route = recent(config.routes, ref?.route);
        if (!route || route.archived || (ref.revision !== undefined &&
            (!revision(ref.revision) || !find(config.routes, ref.route, ref.revision)))) {
          throw Error("Choose an available routing preset for each role.");
        }
        return [role, { route: route.id, revision: route.revision }];
      });
      versioned(config.workflows, { id: key, label, mode: value.mode,
        ...(single ? {} : { workers: value.workers }), ...Object.fromEntries(refs) }, previous);
      break;
    }
    default: throw Error("Unsupported configuration type.");
  }
}

export function archive(config, { kind, id: key, revision: expected }) {
  const rows = { route: config.routes, workflow: config.workflows, deployment: config.deployments }[kind];
  const current = Array.isArray(rows) && recent(rows, key);
  if (!current || current.revision !== expected || current.archived) throw Error("Reload the configuration before archiving.");
  rows.push({ ...current, archived: true, revision: expected + 1 });
}

export function resolve(config, workflowRef, role, existing = true) {
  if (!roles.has(role) || !revision(workflowRef?.revision)) throw Error("Invalid pinned role or workflow revision.");
  const workflow = find(config.workflows, workflowRef.id, workflowRef.revision);
  if (!workflow || workflow.archived || (!existing && recent(config.workflows, workflow.id)?.archived)) {
    throw Error("Pinned workflow revision is unavailable.");
  }
  const ref = workflow[role];
  const route = ref && find(config.routes, ref.route, ref.revision);
  if (!route || route.archived || (!existing && recent(config.routes, route.id)?.archived)) {
    throw Error("Pinned routing preset revision is unavailable.");
  }
  const candidates = route.candidates.map(candidate => {
    const deployment = find(config.deployments, candidate.deployment, candidate.revision);
    const account = deployment && find(config.accounts, deployment.account);
    const provider = account && find(config.providers, account.provider);
    if (!provider || deployment.archived || (!existing && recent(config.deployments, deployment.id)?.archived)) {
      throw Error("Pinned deployment, account or provider is unavailable.");
    }
    return { ...candidate, deployment, account, provider };
  });
  return { route, candidates };
}
