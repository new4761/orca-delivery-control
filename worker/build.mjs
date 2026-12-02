import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
const root = new URL("../", import.meta.url);
export const version = JSON.parse(readFileSync(new URL("orca-plugin.json", root))).version;
const hash = createHash("sha256");
const paths = ["orca-plugin.json"];
for (const [dir, pattern] of [["worker", /\.(mjs|json)$/], ["delivery_control", /\.(py|json)$/]]) {
  paths.push(...readdirSync(new URL(dir + "/", root)).filter(path => pattern.test(path)).map(path => dir + "/" + path));
}
for (const path of paths.sort()) hash.update(path + "\0").update(readFileSync(new URL(path, root))).update("\0");
const panel = readFileSync(new URL("panel/index.html", root), "utf8");
hash.update(panel.replace(/"build": "[0-9a-f]{64}"/, '"build": "' + "0".repeat(64) + '"'));
export const build = hash.digest("hex");
export const contract = 1;
