import { defaultSettings, models, pickWorker, probeCooldown, probeScope, triggers, validSettings } from "./settings.mjs";
import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";

const settingsKey = "delivery-control-settings-v1";
const routeKey = "delivery-control-route-v1";
const museCooldownKey = "delivery-control-muse-cooldown-v1";
// One persisted missing-usage probe slot per provider and verified scope.
const probeKey = "delivery-control-probe-v1";
const probeSlot = agent => agent + ":host-system";
const runId = /^run_[A-Za-z0-9_-]{1,128}$/;
const taskId = /^task_[A-Za-z0-9_-]{1,128}$/;
const dispatchId = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const legacyLaunch = { agent: "muse", model: "muse-spark-1.3", effort: "high" };
const hash = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const text = value => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160) : "";

function requireMatch(condition, message) {
  if (!condition) throw new RouteError(message);
}

class RouteError extends Error {}

function targetInput(input) {
  const { run, task, worktree } = input ?? {};
  requireMatch(typeof run === "string" && runId.test(run) && typeof task === "string" && taskId.test(task),
    "Choose an Orca run and a ready task.");
  requireMatch(typeof worktree === "string" && worktree.length <= 4096 &&
    isAbsolute(worktree) && !/[\x00-\x1f\x7f]/.test(worktree), "Enter the absolute path to an Orca worktree in Orca.");
  return { run, task, worktree: normalize(worktree).replace(/\/$/, "") || "/" };
}

function museCooldown(pools, now) {
  const pool = pools.find(row => row.provider === "muse");
  if (pool?.status !== "ok" || !Number.isFinite(pool.observedAt) || pool.observedAt > now) return 0;
  let reset = 0;
  for (const [name, minutes] of [["session",300], ["weekly",10080]]) {
    const w = pool.windows?.[name];
    if (w?.minutes === minutes && w.usedPercent === 100 && Number.isSafeInteger(w.resetsAt) && w.resetsAt > now) {
      reset = Math.max(reset, w.resetsAt);
    }
  }
  return reset;
}

const messages = {
  tracker_unavailable: "The local quota tracker is unavailable. Retry when Orca can read quota.",
  unknown: "Orca could not confirm the launch. Check the task in Orca before taking further action."
};

export function createRouting({ storage, command, quota, now = Date.now }) {
  let busy = false;
  let backgroundCheck = null;
  const attemptKey = ({ run, task }) => "delivery-control-attempt-v1." + hash([run, task]);

  async function library() {
    const value = await storage.get(settingsKey) ?? {active: "Default", presets: [defaultSettings]};
    requireMatch(Array.isArray(value.presets) && value.presets.every(validSettings),
      "Saved routing presets could not be read.");
    const settings = value.presets.find(preset => preset.name === value.active);
    requireMatch(settings, "The active routing preset is missing.");
    return {settings, presets: value.presets, models, triggers};
  }

  async function taskPolicy(input) {
    const {settings} = await library();
    requireMatch(input.revision === undefined || input.revision === settings.revision,
      "Routing settings changed. Refresh and review the saved rules.");
    return settings;
  }

  async function verified(args, signal, timeout) {
    const reply = await command([...args, "--environment", "local", "--json"], signal, timeout);
    const runtime = reply?._meta?.runtimeId;
    requireMatch(reply?.ok === true && reply.result && typeof runtime === "string" && runtime,
      "Orca did not return a verified local record.");
    return [reply.result, runtime];
  }

  async function orchestration(args, signal, timeout) {
    return verified(["orchestration", ...args, "--full"], signal, timeout);
  }

  async function runs(_input, signal) {
    const [result] = await orchestration(["run-list", "--limit", "50"], signal);
    requireMatch(Array.isArray(result.runs), "Orca could not list the recent runs.");
    return { runs: result.runs.filter(row => runId.test(row.id)).map(row =>
      ({ id: row.id, title: text(row.objective) || row.id })) };
  }

  async function tasks(input, signal) {
    const run = input?.run;
    requireMatch(typeof run === "string" && runId.test(run), "Choose an Orca run.");
    const [result, runtime] = await orchestration(["task-list", "--run", run, "--ready"], signal);
    requireMatch(Array.isArray(result.tasks), "Orca could not list ready tasks in this run.");
    const ready = result.tasks.filter(row => row.run_id === run && row.status === "ready" &&
      !row.dispatch_id && !row.assignee_handle && taskId.test(row.id));
    if (ready.length === 0) return { tasks: [] };
    const attempted = new Set((await workersFor(run, runtime, signal)).map(row => row.taskId));
    return { tasks: ready.filter(row => !attempted.has(row.id)).map(row =>
      ({ id: row.id, title: text(row.task_title || row.display_name) || row.id })) };
  }

  async function workersFor(run, runtime, signal) {
    const seen = new Set();
    const workers = [];
    let cursor;
    do {
      const options = cursor ? ["--cursor", cursor] : [];
      const [listing, listingRuntime] = await orchestration(["worker-list", "--run", run,
        "--include-remote", "--limit", "100", ...options], signal);
      const warnings = listing.warnings ?? [];
      requireMatch(listingRuntime === runtime && listing.scope?.run === run &&
        Array.isArray(listing.workers) && typeof listing.page?.hasMore === "boolean" &&
        Array.isArray(warnings) && warnings.every(warning => listing.page.hasMore &&
          /^Showing \d+ of \d+ Dispatches, newest first; more are on later pages\. Follow page\.nextCursor with --cursor\.$/.test(warning)),
        "Orca could not verify the task’s complete worker history.");
      workers.push(...listing.workers.filter(row => row.runId === run));
      if (!listing.page.hasMore) return workers;
      cursor = listing.page.nextCursor;
      requireMatch(typeof cursor === "string" && cursor && !seen.has(cursor),
        "Orca returned incomplete worker history.");
      seen.add(cursor);
    } while (true);
  }

  async function verifyTarget(input, signal, previous) {
    const target = targetInput(input);
    requireMatch(!await storage.get(attemptKey(target)),
      "A launch was already recorded for this task. Check the dispatch in Orca.");
    const [[result, runtime], [workspace, workspaceRuntime]] = await Promise.all([
      orchestration(["task-list", "--run", target.run], signal),
      verified(["worktree", "show", "--worktree", "path:" + target.worktree], signal)
    ]);
    const local = workspace.worktree;
    requireMatch(runtime === workspaceRuntime && local?.path === target.worktree && local.hostId === "local" &&
      local.environment?.id === "local" && !local.isArchived && !local.isBare && typeof local.id === "string",
      "Choose an available worktree in Orca.");
    const matches = result.tasks?.filter(row => row.id === target.task && row.run_id === target.run);
    const task = matches?.[0];
    requireMatch(matches?.length === 1 && task.status === "ready" && typeof task.spec === "string" &&
      task.spec.trim() && !task.dispatch_id && !task.assignee_handle, "The selected task must be ready and unassigned.");
    const fingerprint = hash([local.id, local.instanceId, task.spec, task.deps]);
    requireMatch(!previous || (previous.runtime === runtime && previous.fingerprint === fingerprint),
      "The Orca runtime, worktree, or task changed. Review the target and enable failover again.");
    requireMatch(!(await workersFor(target.run, runtime, signal)).some(row => row.taskId === target.task),
      "This task has dispatch history. Use Orca to recover or retry that dispatch.");
    return { ...target, runtime, fingerprint, worktreeId: local.id,
      title: text(task.task_title || task.display_name) || target.task };
  }

  async function save(target, mode, message, receipt, decisions) {
    const record = { target, mode, message, receipt: receipt ?? null, updatedAt: now(),
      ...(decisions ? { decisions } : {}) };
    await storage.set(routeKey, record);
    return publicState(record);
  }

  function publicState(record) {
    if (!record) return { mode: "off", message: "Choose a ready task to enable routing." };
    const { target, mode, message, receipt, updatedAt, decisions } = record;
    return { mode: mode === "confirming" ? "unknown" : mode, message, receipt, updatedAt, decisions: decisions ?? [],
      target: { run: target.run, task: target.task, worktree: target.worktree, title: target.title,
        preset:target.policy?.name ?? "Default", revision: target.policy?.revision ?? 0, model: target.launch?.model,
        decision: target.decision ?? null } };
  }

  async function state() {
    const record = await storage.get(routeKey);
    if (!busy && record?.mode === "confirming") {
      return exclusive(async () => {
        const latest = await storage.get(routeKey);
        return latest?.mode === "confirming" ? confirmLaunch(latest) : publicState(latest);
      });
    }
    if (!busy && record?.mode === "launching") {
      return publicState({ ...record, mode: "unknown", message: messages.unknown });
    }
    return publicState(record);
  }

  async function exclusive(action, inBackground = false) {
    if (busy) {
      if (inBackground) return;
      return { error: "Failover is checking or launching a worker. Refresh its status in a moment." };
    }
    busy = true;
    try {
      return await action();
    } catch (error) {
      return { error: error instanceof RouteError ? error.message :
        "Orca could not verify the requested operation. Refresh the status and check the target." };
    } finally {
      busy = false;
    }
  }

  async function launch(target, gate) {
    const launchOptions = gate.launch;
    target = { ...target, launch: launchOptions, decision: gate.reason ?? null };
    if (gate.probe) {
      // The scoped probe slot is consumed before the attempt, so a crash cannot grant a second one.
      const probes = await storage.get(probeKey) ?? {};
      await storage.set(probeKey, { ...probes, [probeSlot(gate.probe)]: now() + probeCooldown });
    }
    // The durable marker stays even across a crash or an ambiguous launch response.
    await storage.set(attemptKey(target), { recordedAt: now() });
    await save(target, "launching", "Starting " + launchOptions.model + " in Orca.");
    let receipt = null;
    try {
      const [started, runtime] = await orchestration(["worker-start", "--run", target.run, "--task", target.task,
        "--worktree", "path:" + target.worktree, "--agent", launchOptions.agent, "--model", launchOptions.model,
        "--effort", launchOptions.effort, "--timeout-ms", "15000"], undefined, 20_000);
      requireMatch(runtime === target.runtime && typeof started.dispatchId === "string" &&
        dispatchId.test(started.dispatchId), messages.unknown);
      receipt = started.dispatchId;
      requireMatch(started.state === "ready", messages.unknown);
    } catch {
      return save(target, "unknown", messages.unknown, receipt);
    }
    // Persist a ready receipt before its independent readback. Refresh can retry the read.
    const record = { target, mode: "confirming", receipt, updatedAt: now(),
      message: "Orca returned a launch receipt. Refresh status to verify the dispatch." };
    await storage.set(routeKey, record);
    return confirmLaunch(record);
  }

  async function confirmLaunch(record) {
    const { target, receipt } = record;
    const launchOptions = target.launch ?? legacyLaunch;
    try {
      const [{ dispatch, worker }, workerRuntime] = await orchestration(["worker-show", "--dispatch", receipt]);
      const launch = worker?.startOptions?.launch;
      requireMatch(workerRuntime === target.runtime && dispatch?.id === receipt && dispatch.taskId === target.task &&
        dispatch.runId === target.run && dispatch.hostScope?.kind === "local" && dispatch.hostScope.hostId === "local" &&
        worker?.dispatchId === receipt && worker.worktreeId === target.worktreeId &&
        ["requested", "effective"].every(kind => Object.entries(launchOptions).every(([field, value]) =>
          launch?.[kind]?.[field] === value)), messages.unknown);
    } catch {
      return publicState(record);
    }
    return save(target, "started", "Orca started " + launchOptions.model + " for this task.", receipt);
  }

  async function checkQuota(signal, settings, manual = false) {
    const savedReset = await storage.get(museCooldownKey) ?? 0;
    let pools;
    try {
      pools = await quota(signal);
    } catch {
      return {message: messages.tracker_unavailable};
    }
    const checkedAt = now();
    const reset = museCooldown(pools, checkedAt);
    if (reset > savedReset) await storage.set(museCooldownKey, reset);
    const probes = await storage.get(probeKey) ?? {};
    return pickWorker(settings, pools, checkedAt, Math.max(reset, savedReset), manual,
      agent => Number.isFinite(probes[probeSlot(agent)]) && probes[probeSlot(agent)] > checkedAt);
  }

  async function pause() {
    const check = backgroundCheck;
    if (check) {
      check.controller.abort();
      await check.completed;
    }
    return exclusive(async () => {
      const record = await storage.get(routeKey);
      if (record?.mode !== "armed") return publicState(record);
      return save(record.target, "paused", "Automatic failover is paused.");
    });
  }

  async function tick() {
    if (busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    const completed = exclusive(async () => {
      const record = await storage.get(routeKey);
      if (record?.mode !== "armed" || signal.aborted) return;
      const settings = record.target.policy ?? defaultSettings;
      requireMatch(validSettings(settings), "Invalid task routing rules.");
      const gate = await checkQuota(signal, settings);
      if (signal.aborted) return;
      if (!gate.launch) return save(record.target, "armed", gate.message, null, gate.decisions);
      let target;
      try {
        target = await verifyTarget(record.target, signal, record.target);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RouteError) return save(record.target, "paused", error.message);
        return save(record.target, "armed", "Waiting for Orca to verify the selected task.");
      }
      if (signal.aborted) return;
      const finalGate = await checkQuota(signal, settings);
      if (signal.aborted) return;
      if (!finalGate.launch) return save(record.target, "armed", finalGate.message, null, finalGate.decisions);
      backgroundCheck = null;
      return launch({...target, policy: settings}, finalGate);
    }, true);
    backgroundCheck = { controller, completed };
    return completed.finally(() => {
      if (backgroundCheck?.controller === controller) backgroundCheck = null;
    });
  }

  return {
    state, runs, tasks, pause, tick,
    settings: library,
    configure: input => exclusive(async () => {
      requireMatch(validSettings(input), "Select at least one valid worker and quota trigger.");
      const {settings: current, presets} = await library();
      requireMatch(input.revision === current.revision, "Settings changed elsewhere. Reload the saved rules.");
      // Saving is the owner's review, so the stored probe permission is scoped from here on.
      const settings = {name:input.name, revision: current.revision + 1, trigger: input.trigger, probeMuse: input.probeMuse, probeScope,
        workers: input.workers.map(({agent, model, enabled}) => ({agent, model, enabled}))};
      const updated = presets.filter(preset => preset.name !== settings.name).concat(settings);
      await storage.set(settingsKey, {active: settings.name, presets: updated});
      return {settings, presets: updated, models, triggers};
    }),
    arm: (input, signal) => exclusive(async () => {
      const settings = await taskPolicy(input);
      const exhaustedByTrigger = settings.trigger === "both" ? ["claude","codex"] : [settings.trigger];
      requireMatch(settings.workers.some(row => row.enabled && !exhaustedByTrigger.includes(row.agent)),
        "Enable a worker outside the quota trigger, or select the ready-task trigger.");
      const target = {...await verifyTarget(input, signal), policy: settings};
      if (signal?.aborted) return;
      return save(target, "armed", "Automatic failover is enabled. Orca checks quota every minute.");
    }),
    start: (input, signal) => exclusive(async () => {
      const settings = await taskPolicy(input);
      const target = {...await verifyTarget(input, signal), policy: settings};
      const gate = await checkQuota(signal, settings, true);
      if (!gate.launch) return {error: gate.message};
      if (signal?.aborted) return;
      return launch(target, gate);
    })
  };
}
