import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createSessionRouting } from "../worker/session-routing.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.DELIVERY_PLAYWRIGHT || "playwright");
const manifest = JSON.parse(await readFile(new URL("../orca-plugin.json", import.meta.url), "utf8"));
assert.deepEqual(manifest.contributes.panels.map(({ id, entry }) => [id, entry]),
  [["delivery-control", "panel/index.html"]]);
const browser = await chromium.launch({ headless: true,
  ...(process.env.DELIVERY_CHROME && { executablePath: process.env.DELIVERY_CHROME }) });
const archive = new URL("../.artifacts/generic/", import.meta.url);
const panel = new URL("../" + manifest.contributes.panels[0].entry, import.meta.url);
await mkdir(archive, { recursive: true });
const store = new Map();
const storage = { async get(key) { return structuredClone(store.get(key)); },
  async set(key, value) { store.set(key, structuredClone(value)); } };
let controller = createSessionRouting({ storage });
const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
await page.exposeFunction("requestFixture", async (name, value) => {
  const command = name.split(".")[1];
  try { return { result: (await controller[command](value)) ?? null }; }
  catch (error) { return { error: error.message }; }
});
await page.addInitScript(() => { window.orca = { plugin: { request: (name, value) => window.requestFixture(name, value) } }; });
const label = name => page.getByLabel(name, { exact: true });
const btn = name => page.getByRole("button", { name, exact: true });
const nav = name => label("Section").selectOption(name);
const capture = name => page.screenshot({ path: fileURLToPath(new URL(name + ".png", archive)), fullPage: true });
async function saved(text = "Configuration saved.") {
  await page.getByRole("status").getByText(text, { exact: true }).waitFor();
}
async function fixtureDeployment(name, model) {
  await btn("Add deployment").click();
  await label("Name").fill(name);
  await label("Account").selectOption("fixture-account");
  await label("Canonical model ID").fill(model);
  for (const capability of ["workspace", "tools", "checkpoint", "fence", "coordinate"]) await label(capability).check();
  await btn("Save model deployment").click();
  await saved();
  await btn("Set fixture quota for " + name).click();
  await btn("Record observation").click();
  await saved("Fixture observation recorded.");
}
async function addCandidate(id) {
  await label("Model deployment").selectOption({ value: id + ":1" });
  await btn("Add deployment").click();
}
async function newWorkflow(name, team) {
  await btn("New workflow").click();
  await label("Name").fill(name);
  if (team) await page.getByRole("radio", { name: "Leader + workers", exact: true }).check();
  await label((team ? "Leader" : "Single agent") + " routing preset").selectOption("fixture-priority");
  if (team) await label("Worker routing preset").selectOption("fixture-priority-copy");
  await btn("Save workflow").click();
  await saved("Workflow saved.");
}
async function assign(name, key, team) {
  await btn("Assign fixture").click();
  await label("Name").fill(name);
  await label("Workflow revision").selectOption(key + ":1");
  await label(team ? "Leader task ID" : "Task ID").fill(key + "-task");
  await label(team ? "Leader worktree ID" : "Worktree ID").fill(key + "-tree");
  if (team) {
    await label("Worker task ID").fill(key + "-worker-task");
    await label("Worker worktree ID").fill(key + "-worker-tree");
  }
  await btn("Assign workflow").click();
  await saved("Fixture session configured.");
}
try {
  await page.goto(panel.href);
  await page.getByText("Legacy data", {exact:true}).click();
  await btn("Fixture lab").click();
  await page.getByText("Fixture available", { exact: true }).waitFor();
  await btn("Set up leader + workers").click();
  assert.equal(await label("Section").inputValue(), "Workflows");
  assert.equal(await page.getByRole("radio", { name: "Leader + workers", exact: true }).isChecked(), true);
  assert.equal(await label("Leader routing preset").inputValue(), "deep-reasoning");
  assert.equal(await label("Worker routing preset").inputValue(), "balanced");
  for (const model of ["Wonder 1.0", "Muse Spark 1.3"]) {
    const stage = page.locator(".role-assignment li").filter({hasText:model}).first();
    assert.ok(await stage.isVisible());
    assert.match(await stage.innerText(), /high/);
  }
  assert.deepEqual((await controller.read()).sessions, []);
  await capture("leader-worker-setup");
  await page.getByRole("radio", { name: "Single agent", exact: true }).check();
  assert.equal(await label("Worker routing preset").count(), 0);
  await nav("Providers & models");
  await btn("Add provider").click();
  await label("Name").fill("Fixture provider");
  await btn("Save provider").click();
  await saved();
  await btn("Add account").click();
  await label("Name").fill("Fixture account");
  await label("Provider").selectOption("fixture-provider");
  await btn("Save account").click();
  await saved();
  await fixtureDeployment("Fixture A", "fixture/model-a");
  await fixtureDeployment("Fixture B", "fixture/model-b");
  await nav("Routing presets");
  await btn("New preset").click();
  await label("Name").fill("Fixture priority");
  await addCandidate("fixture-a");
  await addCandidate("fixture-b");
  await btn("Move up Fixture B").focus();
  await page.keyboard.press("Enter");
  assert.match(await page.locator(".rank h3").first().textContent(), /Fixture B/);
  await capture("routing-editor");
  await btn("Save routing preset").click();
  await saved();
  await btn("Duplicate Fixture priority").click();
  await btn("Move down Fixture B").click();
  await btn("Save routing preset").click();
  await saved();
  await nav("Workflows");
  await newWorkflow("Fixture single", false);
  await newWorkflow("Fixture team", true);
  await nav("Sessions");
  await assign("Solo rehearsal", "fixture-single", false);
  await assign("Team rehearsal", "fixture-team", true);
  await nav("Routing presets");
  await btn("Edit Fixture priority").click();
  await btn("Move down Fixture B").click();
  await btn("Save new revision").click();
  await saved();
  controller = createSessionRouting({ storage });
  await page.reload();
  await page.getByText("Legacy data", {exact:true}).click();
  await btn("Fixture lab").click();
  await page.getByText("Fixture available", { exact: true }).waitFor();
  await nav("Sessions");
  const solo = page.locator("section").filter({ has: page.getByRole("heading", { name: "Solo rehearsal" }) });
  await solo.getByRole("button", { name: "Dispatch fixture" }).click();
  await solo.getByText("Effective · fixture/model-b · high", { exact: true }).waitFor();
  const team = page.locator("section").filter({ has: page.getByRole("heading", { name: "Team rehearsal" }) });
  await team.getByRole("button", { name: "Dispatch fixture" }).first().click();
  await team.getByText("Effective · fixture/model-b · high", { exact: true }).waitFor();
  await team.getByRole("button", { name: "Dispatch fixture" }).click();
  await team.getByText("Effective · fixture/model-a · high", { exact: true }).waitFor();
  await solo.getByRole("button", { name: "Save checkpoint" }).click();
  await btn("Save checkpoint").click();
  await saved("Checkpoint saved.");
  await solo.getByRole("button", { name: "Prepare recovery" }).click();
  await label("Recovery reason").selectOption("context");
  await btn("Fence fixture executor").click();
  await saved("Fixture executor fenced.");
  await solo.getByRole("button", { name: "Resume fixture" }).click();
  await solo.getByText("Effective · fixture/model-b · high", { exact: true }).waitFor();
  await nav("History");
  assert.match(await page.locator("main").textContent(), /Requested · fixture\/model-b · high/);
  await page.getByText("Candidate decisions", { exact: true }).first().click();
  await capture("history-decisions");
  for (const width of [360, 375, 500, 768, 1280]) for (const colorScheme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: 810 });
    await page.emulateMedia({ colorScheme });
    for (const section of ["Overview", "Workflows", "Routing presets", "Providers & models", "Sessions", "History"]) {
      await nav(section);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, section);
      if ([360, 500, 1280].includes(width)) await capture(section.replace(/\W+/g, "-").toLowerCase() + "-" + width + "-" + colorScheme);
    }
  }
  assert.deepEqual(errors, []);
  const disconnected = await browser.newPage();
  await disconnected.goto(panel.href);
  await disconnected.getByText("Supervisor disconnected", { exact: true }).waitFor();
  console.log("Six workflow sections verified at five widths in both themes. Config, pins, receipts and recovery use the actual fixture controller.");
} finally { await browser.close(); }
