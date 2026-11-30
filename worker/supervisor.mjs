import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const orcaBin = "/Applications/Orca.app/Contents/Resources/bin";
const interval = 5_000;

async function privatePath(path, isDirectory) {
  const info = await lstat(path);
  if (!(isDirectory ? info.isDirectory() : info.isFile()) ||
      (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
    throw new Error("Supervisor configuration is not private.");
  }
}

export async function runtimeProfile() {
  const inherited = process.env.ORCA_USER_DATA_PATH;
  // Regular installs live in <profile>/plugins/<publisher.id>/<content hash>.
  const installedRoot = await realpath(packageRoot);
  const plugin = dirname(installedRoot);
  const plugins = dirname(plugin);
  let installed;
  if (/^[a-f0-9]{64}$/.test(basename(installedRoot)) && basename(plugins) === "plugins" &&
      /^[a-zA-Z0-9_-]+\.delivery-control$/.test(basename(plugin))) {
    installed = dirname(plugins);
    const runtime = await lstat(join(installed, "orca-runtime.json"));
    if (!runtime.isFile() || runtime.uid !== process.getuid()) throw new Error("Runtime profile is unverified.");
  }
  let pinned;
  try {
    const path = new URL("../supervisor-profile.json", import.meta.url);
    pinned = JSON.parse(await readFile(path, "utf8")).profile;
    if (typeof pinned !== "string" || !isAbsolute(pinned)) throw new Error("Invalid packaged profile.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const binding = installed ?? pinned;
  if ((installed && pinned && installed !== pinned) || (binding && inherited && await realpath(inherited) !== binding)) {
    throw new Error("This package is enrolled for a different Orca profile.");
  }
  const profilePath = binding ?? inherited;
  if (typeof profilePath !== "string" || !isAbsolute(profilePath)) {
    return null;
  }
  return realpath(profilePath);
}

async function ledgerHistory(directory, signal) {
  const ledger = join(directory, "ledger");
  const db = join(ledger, "supervisor.sqlite3");
  try {
    await privatePath(ledger, true);
    await privatePath(db, false);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (await realpath(db) !== db) throw new Error("Ledger path changed.");
  const {stdout} = await exec("/usr/bin/python3", ["-B", "-m", "delivery_control", "--state", ledger, "supervised-history"],
    {cwd: packageRoot, signal, timeout: 5000});
  return JSON.parse(stdout);
}

async function reconcile(signal, botOnly) {
  const profile = await runtimeProfile();
  if (!profile) return { status: "runtime_unverified", tasks: [] };
  const dir = join(profile, "plugins-data", "local.delivery-control", botOnly ? "bot-supervised" : "supervised");
  const enrollment = join(dir, "enrollment.json");
  try {
    await privatePath(dir, true);
    await privatePath(enrollment, false);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "not_enrolled", tasks: [], events: await ledgerHistory(dir, signal) };
    throw error;
  }
  if (await realpath(dir) !== dir) throw new Error("Supervisor directory is not canonical.");

  const home = homedir();
  const orca = process.env.ORCA_CLI_COMMAND;
  const paths = [
    typeof orca === "string" && isAbsolute(orca) ? dirname(orca) : orcaBin,
    join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
  ];
  const env = { HOME: home, PATH: paths.join(delimiter), ORCA_USER_DATA_PATH: profile };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  if (process.env.LANG) env.LANG = process.env.LANG;
  const { stdout } = await exec("python3", [
    "-B", "-m", "delivery_control", "--state", join(dir, "ledger"),
    "supervised-serve", "--enrollment", enrollment, "--apply", "--once", "--report",
    ...(botOnly ? ["--bot-only"] : []),
  ], { cwd: packageRoot, env, signal, timeout: 180_000, maxBuffer: 1024 * 1024 });
  const snapshot = JSON.parse(stdout);
  if (!Array.isArray(snapshot.tasks)) throw new Error("Supervisor report is invalid.");
  return { status: "observed", tasks: snapshot.tasks, events: snapshot.events ?? [] };
}

export function startSupervisor(onChange, { botOnly = false } = {}) {
  const controller = new AbortController();
  let latest = { status: "starting", tasks: [] };
  let timer;
  let delay = interval;
  let lastTick = 0;
  let observedAt = null;

  async function tick() {
    const previous = latest;
    timer = undefined;
    lastTick = Date.now();
    try {
      latest = await reconcile(controller.signal, botOnly);
      observedAt = Date.now();
      delay = interval;
    } catch {
      latest = { status: "unavailable", tasks: [] };
      delay = Math.min(delay * 2, 60_000);
    }
    if (!controller.signal.aborted && JSON.stringify(previous) !== JSON.stringify(latest)) onChange(latest);
    if (!controller.signal.aborted) timer = setTimeout(tick, delay);
  }

  void tick();
  return {
    read: () => ({ ...latest, observedAt }),
    wake(event) {
      if (!timer || controller.signal.aborted || !event.workspaceListId ||
          !latest.tasks.some(task => task.worktree_id === event.workspaceListId)) return;
      clearTimeout(timer);
      timer = setTimeout(tick, Math.max(0, lastTick + 1000 - Date.now()));
    },
    stop() {
      clearTimeout(timer);
      controller.abort();
    },
  };
}
