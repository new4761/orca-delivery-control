import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";

const routeKey = "delivery-control-route-v1";
const runId = /^run_[A-Za-z0-9_-]{1,128}$/;
const taskId = /^task_[A-Za-z0-9_-]{1,128}$/;
const dispatchId = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const launchOptions = { agent: "muse", model: "muse-spark-1.3", effort: "high" };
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
    isAbsolute(worktree) && !/[\x00-\x1f\x7f]/.test(worktree), "Enter the absolute path to an Orca worktree on this Mac.");
  return { run, task, worktree: normalize(worktree).replace(/\/$/, "") || "/" };
}

export function quotaGate(pools, now) {
  const knownWindows = (provider, lengths) => {
    const pool = pools.find(item => item.provider === provider);
    if (pool?.status !== "ok" || !Number.isFinite(pool.observedAt) ||
        pool.observedAt > now || now - pool.observedAt > 300_000) return [];
    return Object.entries(lengths).flatMap(([name, minutes]) => {
      const window = pool.windows?.[name];
      return window?.minutes === minutes && window.resetsAt > now ? [window.usedPercent] : [];
    });
  };
  const codex = knownWindows("codex", { session: 300, weekly: 10080 });
  const claude = knownWindows("claude", { session: 300, weekly: 10080 });
  const muse = knownWindows("muse", { session: 300, weekly: 10080 });
  if (muse.includes(100)) return "muse_exhausted";
  if (!codex.includes(100) || !claude.includes(100)) return "waiting_for_leaders";
  return "ready";
}

const messages = {
  muse_exhausted: "Muse is out of quota. Waiting for its next available window.",
  waiting_for_leaders: "Waiting for fresh quota readings that confirm both Claude and Codex are exhausted.",
  unknown: "Orca could not confirm the launch. Check the task in Orca before taking further action."
};

export function createRouting({ storage, command, quota, now = Date.now }) {
  let busy = false;
  let backgroundCheck = null;
  const attemptKey = ({ run, task }) => "delivery-control-attempt-v1." + hash([run, task]);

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
      "Choose an available worktree on this Mac.");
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

  async function save(target, mode, message, receipt) {
    const record = { target, mode, message, receipt: receipt ?? null, updatedAt: now() };
    await storage.set(routeKey, record);
    return publicState(record);
  }

  function publicState(record) {
    if (!record) return { mode: "off", message: "Choose the work to route on this Mac." };
    const { target, mode, message, receipt, updatedAt } = record;
    return { mode, message, receipt, updatedAt,
      target: { run: target.run, task: target.task, worktree: target.worktree, title: target.title } };
  }

  async function state() {
    const record = await storage.get(routeKey);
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

  async function launch(target) {
    // The durable marker stays even across a crash or an ambiguous launch response.
    await storage.set(attemptKey(target), { recordedAt: now() });
    await save(target, "launching", "Starting one Muse worker in Orca.");
    let receipt = null;
    try {
      const [started, runtime] = await orchestration(["worker-start", "--run", target.run, "--task", target.task,
        "--worktree", "path:" + target.worktree, "--agent", launchOptions.agent, "--model", launchOptions.model,
        "--effort", launchOptions.effort, "--timeout-ms", "15000"], undefined, 20_000);
      requireMatch(runtime === target.runtime && typeof started.dispatchId === "string" &&
        dispatchId.test(started.dispatchId), messages.unknown);
      receipt = started.dispatchId;
      requireMatch(started.state === "ready", messages.unknown);
      const [{ dispatch, worker }, workerRuntime] = await orchestration(["worker-show", "--dispatch", receipt]);
      const launch = worker?.startOptions?.launch;
      requireMatch(workerRuntime === runtime && dispatch?.id === receipt && dispatch.taskId === target.task &&
        dispatch.runId === target.run && dispatch.hostScope?.kind === "local" && dispatch.hostScope.hostId === "local" &&
        worker?.dispatchId === receipt && worker.worktreeId === target.worktreeId &&
        ["requested", "effective"].every(kind => Object.entries(launchOptions).every(([field, value]) =>
          launch?.[kind]?.[field] === value)), messages.unknown);
    } catch {
      return save(target, "unknown", messages.unknown, receipt);
    }
    return save(target, "started", "Orca started one Muse worker for this task.", receipt);
  }

  const readPools = signal => quota(signal).catch(() => []);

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
      const pools = await readPools(signal);
      if (signal.aborted) return;
      const gate = quotaGate(pools, now());
      if (gate !== "ready") return save(record.target, "armed", messages[gate]);
      let target;
      try {
        target = await verifyTarget(record.target, signal, record.target);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RouteError) return save(record.target, "paused", error.message);
        return save(record.target, "armed", "Waiting for Orca to verify the selected task.");
      }
      if (signal.aborted) return;
      const finalGate = quotaGate(pools, now());
      if (finalGate !== "ready") return save(record.target, "armed", messages[finalGate]);
      backgroundCheck = null;
      return launch(target);
    }, true);
    backgroundCheck = { controller, completed };
    return completed.finally(() => {
      if (backgroundCheck?.controller === controller) backgroundCheck = null;
    });
  }

  return {
    state, runs, tasks, pause, tick,
    arm: (input, signal) => exclusive(async () => {
      const target = await verifyTarget(input, signal);
      if (signal?.aborted) return;
      return save(target, "armed", "Automatic failover is enabled. Orca checks quota every minute.");
    }),
    start: (input, signal) => exclusive(async () => {
      const target = await verifyTarget(input, signal);
      if (quotaGate(await readPools(signal), now()) === "muse_exhausted") return { error: messages.muse_exhausted };
      if (signal?.aborted) return;
      return launch(target);
    })
  };
}
