// Native Orca launcher: Delivery Control never spawns agent CLIs itself.
// Discovery and execution go through Orca's public CLI (`orca agent installed`,
// `orca account list`, `orca agent launch`), so Orca stays the source of truth
// for agents, accounts, models and the effective launch configuration.
import { execFile } from "node:child_process";

export function createLauncher({ run } = {}) {
  const exec = run ?? ((args) => new Promise((resolve, reject) => {
    execFile("orca", args, { timeout: 180_000, maxBuffer: 4_000_000 }, (error, stdout) => {
      if (error && !stdout) return reject(Error("Orca CLI unavailable: " + error.message));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(Error("Orca CLI returned an unreadable launch receipt.")); }
    });
  }));

  async function discoverAgents() {
    try {
      const out = await exec(["agent", "installed", "--json"]);
      const rows = out?.result?.agents ?? out?.agents ?? [];
      return rows.filter(row => typeof row?.id === "string")
        .map(row => ({ id: row.id, name: row.name ?? row.id, isDefault: row.default === true }));
    } catch { return []; }
  }

  // Managed accounts (when the user registered any) carry Orca's dynamic
  // model/effort catalog. Harnesses using their own native auth report none;
  // their models then come from the harness itself, never a hardcoded list.
  async function discoverAccounts() {
    try {
      const out = await exec(["account", "list", "--json"]);
      const result = out?.result ?? {};
      if (Array.isArray(result.accounts)) return result.accounts;
      return Object.entries(result).filter(([, value]) => Array.isArray(value?.accounts))
        .flatMap(([provider, value]) => value.accounts.map(account => ({ ...account, provider,
          active: account.id === value.activeAccountId })));
    } catch { return []; }
  }

  // Requested stage -> native launch arguments. Optional fields are omitted
  // (never substituted) so Orca applies its own defaults; the receipt then
  // reports what Orca actually did.
  function buildArgs(stage, { worktree, prompt } = {}) {
    if (!stage?.agent) throw Error("Choose an agent harness for this stage.");
    if (stage.effort && !stage.model) throw Error("Reasoning effort requires a selected model.");
    if (stage.surface && !["chat", "terminal"].includes(stage.surface)) {
      throw Error("Launch surface must be chat or terminal.");
    }
    const args = ["agent", "launch", "--agent", stage.agent, "--json"];
    if (worktree) args.push("--worktree", "path:" + worktree);
    if (stage.model) args.push("--model", stage.model);
    if (stage.effort) args.push("--effort", stage.effort);
    if (stage.surface) args.push("--surface", stage.surface);
    if (prompt) args.push("--prompt", prompt);
    return args;
  }

  // Tolerantly read the native receipt: session/terminal identity, the surface
  // Orca actually used and its explanation when it fell back.
  function parseReceipt(out) {
    const result = out?.result ?? out ?? {};
    const receipt = result.receipt ?? {};
    const outcome = result.outcome ?? {};
    // Terminal launches identify by outcome.handle; chat launches by session id.
    // receipt.preferred vs receipt.mode is Orca's own surface-fallback evidence.
    return {
      sessionId: result.orcaSessionId ?? result.sessionId ?? outcome.sessionId ?? null,
      terminalId: outcome.handle ?? result.terminalId ?? result.terminalHandle ?? null,
      outcomeKind: outcome.kind ?? receipt.mode ?? null,
      preferredSurface: receipt.preferred ?? null,
      surfaceReason: receipt.reason ?? null,
      detail: receipt.detail ?? outcome.detail ?? null,
      operationId: result.operationId ?? null,
      worktreeId: result.worktreeId ?? null,
      raw: result,
    };
  }

  async function launch(stage, options = {}) {
    const args = buildArgs(stage, options);
    const out = await exec(args);
    const receipt = parseReceipt(out);
    return { requested: { ...stage }, args, ...receipt };
  }

  return { discoverAgents, discoverAccounts, buildArgs, parseReceipt, launch, exec };
}

// Adapter for the session-routing engine. Execution, fencing and liveness all
// go through Orca's native CLI; anything Orca cannot report stays unknown and
// the engine holds instead of guessing.
export function nativeAdapter(launcherOptions = {}) {
  const launcher = createLauncher(launcherOptions);
  const attempts = new Map();
  const handoffPrompt = (operation) => [
    operation.task,
    operation.instructions ? "Preset instructions: " + operation.instructions : "",
    operation.checkpoint ? "Continue from checkpoint " + operation.checkpoint + ". Do not repeat completed work." : "",
    "You are the sole execution owner for this task now. Preserve the original task, progress, file changes and test results, and provide test evidence before completion.",
  ].filter(Boolean).join("\n\n");
  return {
    kind: "orca-agent",
    async launch(operation) {
      const stage = { agent: operation.agent, model: operation.deployment.model, effort: operation.effort, surface: operation.surface };
      const result = await launcher.launch(stage, { worktree: operation.worktree, prompt: handoffPrompt(operation) });
      const receipt = { operation: operation.id, attempt: result.sessionId ?? result.terminalId ?? null,
        deployment: operation.deployment.id, model: result.raw?.model ?? operation.deployment.model,
        effort: operation.effort, checkpoint: operation.checkpoint, session: operation.session,
        role: operation.role, epoch: operation.epoch, task: operation.task, worktree: operation.worktree,
        agent: stage.agent, surface: result.outcomeKind ?? stage.surface ?? null,
        preferredSurface: result.preferredSurface ?? null, detail: result.detail ?? null,
        orcaSessionId: result.sessionId ?? null, terminalId: result.terminalId ?? null };
      if (receipt.attempt) attempts.set(receipt.attempt, receipt);
      return receipt.attempt ? receipt : null;
    },
    async reconcile(operation) {
      for (const receipt of attempts.values()) if (receipt.operation === operation.id) return receipt;
      return null;
    },
    async quiesce(receipt) {
      if (!receipt?.terminalId) return false;
      try { await launcher.exec(["terminal", "close", receipt.terminalId, "--json"]); return true; }
      catch { return false; }
    },
    async canAct(receipt, epoch) {
      if (!receipt || receipt.epoch !== epoch) return false;
      try {
        if (receipt.orcaSessionId) {
          const out = await launcher.exec(["agent", "show", receipt.orcaSessionId, "--json"]);
          const state = out?.result?.state ?? out?.state;
          return state !== "stopped" && state !== "exited";
        }
        if (receipt.terminalId) {
          await launcher.exec(["terminal", "show", receipt.terminalId, "--json"]);
          return true;
        }
        return false;
      } catch { return false; }
    },
  };
}
