import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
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

async function runtimeProfile() {
  const inherited = process.env.ORCA_USER_DATA_PATH;
  let pinned;
  try {
    const path = new URL("../supervisor-profile.json", import.meta.url);
    pinned = JSON.parse(await readFile(path, "utf8")).profile;
    if (typeof pinned !== "string" || !isAbsolute(pinned)) throw new Error("Invalid packaged profile.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (pinned && inherited && await realpath(inherited) !== pinned) {
    throw new Error("This package is enrolled for a different Orca profile.");
  }
  const profilePath = pinned ?? inherited;
  if (typeof profilePath !== "string" || !isAbsolute(profilePath)) {
    return null;
  }
  return realpath(profilePath);
}

async function reconcile(signal) {
  const profile = await runtimeProfile();
  if (!profile) return { status: "runtime_unverified", tasks: [] };
  const dir = join(profile, "plugins-data", "local.delivery-control", "supervised");
  const enrollment = join(dir, "enrollment.json");
  try {
    await privatePath(dir, true);
    await privatePath(enrollment, false);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "not_enrolled", tasks: [] };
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
  ], { cwd: packageRoot, env, signal, timeout: 180_000, maxBuffer: 1024 * 1024 });
  const snapshot = JSON.parse(stdout);
  if (!Array.isArray(snapshot.tasks)) throw new Error("Supervisor report is invalid.");
  return { status: "observed", tasks: snapshot.tasks };
}

export function startSupervisor(onChange) {
  const controller = new AbortController();
  let latest = { status: "starting", tasks: [] };
  let timer;
  let delay = interval;

  async function tick() {
    const previous = latest;
    try {
      latest = await reconcile(controller.signal);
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
    read: () => latest,
    stop() {
      clearTimeout(timer);
      controller.abort();
    },
  };
}
