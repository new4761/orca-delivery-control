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
const tab = name => page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name, exact: true });
// Since 0.10.4 Workflows is a top tab; the other fixture sections sit behind Advanced configuration.
async function nav(name) {
  if (name === "Workflows") return tab("Workflows").click();
  if (!(await label("Section").count())) {
    await tab("Providers").click();
    await page.getByText("Advanced configuration", { exact: true }).click();
    await btn("Fixture lab").click();
  }
  await label("Section").selectOption(name);
}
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
  await label((team ? "Leader" : "Single agent") + " routing preset").selectOption("fixture-priority:1");
  if (team) await label("Worker routing preset").selectOption("fixture-priority-copy:1");
  await btn("Save workflow").click();
  await saved();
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
  await page.getByText("Advanced configuration", {exact:true}).click();
  await btn("Fixture lab").click();
  await page.getByText("Fixture available", { exact: true }).waitFor();
  await btn("Set up leader + workers").click();
  assert.equal(await tab("Workflows").getAttribute("aria-current"), "page");
  assert.equal(await page.getByRole("radio", { name: "Leader + workers", exact: true }).isChecked(), true);
  assert.equal(await label("Leader routing preset").inputValue(), "deep-reasoning:1");
  assert.equal(await label("Worker routing preset").inputValue(), "balanced:1");
  assert.ok(await page.getByText(/Wonder 1\.0 · high/).isVisible());
  assert.ok(await page.getByText(/Muse Spark 1\.3 · high/).isVisible());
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
  await saved("Saved a new revision. Existing sessions keep their pinned version.");
  controller = createSessionRouting({ storage });
  await page.reload();
  await page.getByText("Advanced configuration", {exact:true}).click();
  await btn("Fixture lab").click();
  await page.getByText("Fixture available", { exact: true }).waitFor();
  await nav("Sessions");
  const solo = page.locator("section").filter({ has: page.getByRole("heading", { name: "Solo rehearsal" }) });
  await solo.getByRole("button", { name: "Dispatch fixture" }).click();
  await solo.getByText("Effective · fixture/model-b · high", { exact: true }).waitFor();
  // Issue #1: the displayed evidence is the fixture executor's own receipt.
  const soloReceipt = (await controller.read()).sessions.find(row => row.label === "Solo rehearsal").roles[0].attempt;
  assert.match(soloReceipt.attempt, /^fixture-/);
  assert.equal(soloReceipt.model + " · " + soloReceipt.effort, "fixture/model-b · high");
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
  // Issue #1: the same panel against the packaged, configuration-only controller offers no fixture execution.
  const packagedStore = new Map();
  const packaged = createSessionRouting({ configurationOnly: true, storage: {
    async get(key) { return structuredClone(packagedStore.get(key)); },
    async set(key, value) { packagedStore.set(key, structuredClone(value)); } } });
  const production = await browser.newPage({ viewport: { width: 360, height: 800 } });
  const productionErrors = [];
  production.on("pageerror", error => productionErrors.push(error.message));
  await production.exposeFunction("requestPackaged", async (name, value) => {
    const command = name.startsWith("sessions.") ? name.slice("sessions.".length) : null;
    if (!command || typeof packaged[command] !== "function") return { error: "No handler for " + name };
    try { return { result: (await packaged[command](value)) ?? null }; }
    catch (error) { return { error: error.message }; }
  });
  await production.addInitScript(() => { window.orca = { plugin: { request: (name, value) => window.requestPackaged(name, value) } }; });
  await production.goto(panel.href);
  await production.getByText("Advanced configuration", { exact: true }).click();
  assert.equal(await production.getByRole("button", { name: "Fixture lab", exact: true }).count(), 0);
  await production.getByRole("button", { name: "Legacy registry", exact: true }).click();
  assert.deepEqual(await production.getByLabel("Section", { exact: true }).locator("option").allTextContents(),
    ["Providers & models", "Workflows", "Routing presets", "History"]);
  assert.equal(await production.getByRole("button", { name: /fixture/i }).count(), 0);
  await production.screenshot({ path: fileURLToPath(new URL("packaged-registry.png", archive)), fullPage: true });
  assert.deepEqual(productionErrors, []);
  const disconnected = await browser.newPage();
  await disconnected.goto(panel.href);
  await disconnected.getByText("Supervisor disconnected", { exact: true }).waitFor();
  console.log("Six workflow sections verified at five widths in both themes. Config, pins, receipts and recovery use the actual fixture controller.");
} finally { await browser.close(); }
