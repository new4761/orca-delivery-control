import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const local = "local";
const text = value => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) : "";
function sessionId(value) {
  if (typeof value !== "string") return null;
  const bare = value.replace(/^orca_session_id:/, "");
  return /^[a-z0-9_-]{1,160}$/i.test(bare) ? "orca_session_id:" + bare : null;
}

async function readOrca(args) {
  const env = { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    ...(process.env.TMPDIR && { TMPDIR: process.env.TMPDIR }) };
  const executables = [
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    join(homedir(), "Applications/Orca.app/Contents/Resources/bin/orca"),
    "/usr/local/bin/orca", "/opt/homebrew/bin/orca"
  ];
  for (const executable of executables) {
    try {
      const { stdout } = await run(executable, [...args, "--environment", local, "--json"],
        { env, timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
      const data = JSON.parse(stdout);
      if (data.ok === true && data.result) return data.result;
    } catch (error) {
      if (error.code === "ENOENT") continue;
    }
    break;
  }
  // Never expose subprocess output, which can contain native conversation content.
  throw new Error("Local Orca discovery is unavailable.");
}

function projectSessions(response, workspaceId) {
  const { agents, hostScope, truncated } = response;
  if (!Array.isArray(agents) || typeof truncated !== "boolean" ||
      hostScope?.hostIds?.length !== 1 || hostScope.hostIds[0] !== local) {
    throw new Error("Orca did not verify the local execution host.");
  }
  const counts = new Map();
  for (const row of agents) {
    const id = sessionId(row?.orcaSessionId);
    if (row?.hostId === local && id) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  const seen = new Set();
  const sessions = agents.flatMap(row => {
    const id = sessionId(row?.orcaSessionId);
    if (row?.hostId !== local || !id || !row.worktreeId) return [];
    const key = JSON.stringify([row.hostId, row.worktreeId, id]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ key, id, hostId: local, workspaceId: row.worktreeId,
      title: text(row.title) || "Untitled session", workspace: text(row.workspace) || "Orca workspace",
      profileId: text(row.agent) || null, state: text(row.state) || "unknown", kind: row.kind,
      unique: counts.get(id) === 1, focusedWorkspace: row.worktreeId === workspaceId,
      model: null, effort: null, updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0 }];
  });
  sessions.sort((a, b) => Number(b.focusedWorkspace) - Number(a.focusedWorkspace) || b.updatedAt - a.updatedAt);
  return { sessions, truncated };
}

export function createOrcaBridge(host, command = readOrca) {
  async function discover() {
    const initial = { hostId: local, sessions: [], profiles: [], truncated: false,
      error: null, focusedWorkspaceKnown: false };
    try {
      // Use the host-context lookup to avoid treating a paired workspace as local.
      const context = await host.call("workspace.readContext");
      const workspaces = context?.workspaceId ? await host.call("workspace.list") : null;
      const workspace = workspaces?.workspaces.find(row => row.id === context.workspaceId);
      if (workspace?.hostId && workspace.hostId !== local) {
        return { ...initial, hostId: workspace.hostId, error: "Session routing on paired execution hosts is unavailable." };
      }
      if (context?.workspaceId && !workspace && workspaces?.truncated) {
        return { ...initial, error: "Orca could not verify the focused execution host." };
      }
      const [installed, listed] = await Promise.all([
        command(["agent", "installed"]), command(["agent", "list"])
      ]);
      // The installed CLI provides agent IDs and display names. It exposes no
      // supported model/effort catalog or availability receipt for native handoff.
      const profiles = installed.agents.flatMap(agent => {
        if (typeof agent?.id !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(agent.id)) return [];
        return [{ id: agent.id, name: text(agent.name) || agent.id, manualOnly: true }];
      });
      return { ...initial, ...projectSessions(listed, workspace?.id),
        focusedWorkspaceKnown: Boolean(workspace?.id), profiles };
    } catch {
      return { ...initial, error: "Orca session discovery is unavailable. Refresh to retry." };
    }
  }

  async function verifyPlace(session) {
    const shown = await command(["agent", "show", session.id]);
    const place = shown.places?.length === 1 ? shown.places[0] : null;
    if (sessionId(shown.orcaSessionId) !== session.id || !place || place.hostId !== session.hostId ||
        place.worktreeId !== session.workspaceId || place.agent !== session.profileId ||
        sessionId(place.orcaSessionId) !== session.id || place.state !== session.state) {
      throw new Error("The Orca session location or state changed. Refresh and check ownership.");
    }
  }

  async function observe(payload) {
    // Orca's sessionId is the resume ID, not the public CLI route identity.
    // Correlate by the exact workspace and pane, using only a unique terminal row.
    if (!payload?.workspaceListId || !payload.paneKey || !Number.isFinite(payload.receivedAt)) return null;
    const result = await command(["agent", "list"]);
    const candidates = result.agents.filter(row => row?.kind === "terminal" && row.hostId === local &&
      row.worktreeId === payload.workspaceListId && row.paneKey === payload.paneKey && row.state === payload.state &&
      row.updatedAt === payload.receivedAt && sessionId(row.orcaSessionId));
    if (result.truncated || result.hostScope?.hostIds?.length !== 1 || result.hostScope.hostIds[0] !== local ||
        candidates.length !== 1) return null;
    const [row] = candidates;
    const outcome = payload.mainAgent?.outcome;
    const entries = {
      success: ["completed", "Orca reported successful completion"],
      cancellation: ["cancelled", "Orca reported cancellation"],
      failure: ["unknown-failure", "Orca reported a failure without a provider error class"],
      superseded: ["superseded", "Orca reported that the turn was superseded"],
      interruption: ["interrupted", "Orca reported an interruption"]
    };
    const [category, message] = Object.hasOwn(entries, outcome) ? entries[outcome] :
      payload.state === "working" ? ["working", "Orca reported an active turn"] :
      ["unknown", "Orca reported a status change without a confirmed outcome"];
    return { hostId: local, workspaceId: row.worktreeId, id: sessionId(row.orcaSessionId), profileId: row.agent,
      at: payload.receivedAt, category, message, source: "orca.agent.status.changed" };
  }

  return { discover, verifyPlace, observe };
}
