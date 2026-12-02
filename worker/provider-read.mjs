import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);

export async function providerRead(agents, signal) {
  const home = homedir();
  const env = { HOME: home, PATH: [join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":") };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  const { stdout } = await exec("python3", ["-B", "-m", "delivery_control.provider_panel", ...agents], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env, signal, timeout: 35_000, maxBuffer: 512_000,
  });
  return JSON.parse(stdout);
}

export async function reviewItem(number, read, expectedBot) {
  if (!Number.isSafeInteger(number) || number < 1) throw Error("Enter a local Bot item number.");
  const args = ["--environment", "local", "--json"];
  const item = (await read(["bot", "item", "show", String(number), ...args])).result?.item;
  if (item?.number !== number || !item.owner?.botId || (expectedBot && item.owner.botId !== expectedBot)) throw Error("The item's Bot could not be verified.");
  const links = item.links.filter(l => l.kind === "dispatch" && /^ctx_[a-z0-9]+$/.test(l.ref));
  const candidates = [];
  for (const {ref} of links) {
    const record = (await read(["orchestration", "worker-show", "--dispatch", ref, "--full", ...args])).result;
    const d = record?.dispatch, w = record?.worker;
    if (d?.id === ref && w?.dispatchId === ref && d.hostScope?.kind === "local" && d.hostScope.hostId === "local" &&
        d.status === "dispatched" && d.runId && d.taskId && w.worktreeId && w.worktreeId === w.startOptions?.resolvedWorktreeId) {
      const checkpoint = /^odc checkpoint ([0-9a-f]{64})$/.exec(d.progressNote ?? "")?.[1] ?? null;
      const effective = w.startOptions.launch?.effective;
      const fields = ["agent","model","effort"];
      const launch = effective && fields.every(key => effective[key] == null ||
        (typeof effective[key] === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/.test(effective[key]))) ?
        Object.fromEntries(fields.map(key => [key, effective[key] ?? null])) : null;
      const resource = record.terminalResource;
      candidates.push({ dispatch: ref, run: d.runId, task: d.taskId, worktree: w.worktreeId,
        checkpoint, launch, ownsTerminal: resource?.ownerDispatchId === ref && resource?.ownershipState === "owned" });
    }
  }
  return { item: number, bot: item.owner.botId, candidates };
}

export async function listBots(read) {
  const { bots } = (await read(["bot", "list", "--environment", "local", "--json"])).result;
  return bots.filter(b => typeof b.id === "string" && typeof b.name === "string" && !b.server && !b.on && !b.onClient)
    .map(({id, name}) => ({id, name}));
}

export async function listItems(input, read) {
  const bot = (await listBots(read)).find(b => b.id === input?.bot);
  if (!bot) throw Error("Local Bot unavailable.");
  if (input.cursor != null && (typeof input.cursor !== "string" || input.cursor.length > 2048))
    throw Error("Invalid item cursor.");
  const args = ["bot", "item", "list", "--bot", bot.name, "--all", "--limit", "100",
    "--environment", "local", "--json"];
  if (input.cursor) args.push("--cursor", input.cursor);
  const {result} = await read(args);
  if (result?.botId !== bot.id || !Array.isArray(result.items)) throw Error("Bot ownership changed.");
  return { items: result.items.filter(i => i.owner?.botId === bot.id && Number.isSafeInteger(i.number))
    .map(({number,title,status}) => ({number,title,status})), cursor: result.nextCursor ?? null };
}
