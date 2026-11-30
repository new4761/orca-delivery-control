import { createSessionRouting } from "../worker/session-routing.mjs";
import {defaultSettings, models, triggers} from "../worker/settings.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DELIVERY_PLAYWRIGHT || "playwright");
const url = new URL("../panel/index.html", import.meta.url);
const controllerUrl = url.href + "?controller";
const output = new URL("../.artifacts/screenshots/", import.meta.url);
await mkdir(output, {recursive:true});
const chrome = await chromium.launch({
  ...(process.env.DELIVERY_CHROME && {executablePath: process.env.DELIVERY_CHROME}),
  headless: true,
});
const names = ["Overview", "Failover", "Providers", "History"];
const cwd = fileURLToPath(new URL("../", import.meta.url));

function controller(state, ...args) {
  return execFileSync("python3", ["-B", "-m", "delivery_control", "--state", state, ...args],
    {cwd, encoding:"utf8", timeout:5000});
}

async function startWatchdog(state) {
  // Run Python directly here so the test can signal its exact fixture watchdog process.
  const watchdog = spawn("python3", ["-B", "-m", "delivery_control", "--state", state, "run", "--dry-run"],
    {cwd, stdio:["ignore", "pipe", "pipe"]});
  try {
    const ready = once(watchdog.stdout, "data").then(([output]) => {
      assert.match(String(output), /"status": "(waiting|observed)"/);
    });
    const exited = once(watchdog, "exit").then(([code]) => { throw Error("Watchdog exited early: " + code); });
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Watchdog startup timed out")), 5000); });
    try { await Promise.race([ready, exited, timeout]); }
    finally { clearTimeout(timer); }
    return watchdog;
  } catch (error) {
    watchdog.kill("SIGKILL");
    throw error;
  }
}

async function killWatchdog(process) {
  if (process && process.exitCode === null && process.signalCode === null) {
    const stopped = once(process, "exit");
    process.kill("SIGKILL");
    const [,signal] = await stopped;
    assert.equal(signal, "SIGKILL");
  }
}

try {
  const localQuota = await chrome.newContext({viewport:{width:360,height:870}, colorScheme:"dark"});
  const livePanel = await localQuota.newPage();
  const legacy = await createSessionRouting({storage:{get: async () => null}}).read();
  await livePanel.addInitScript(({defaultSettings, models, triggers, legacy}) => {
    let settings = JSON.parse(localStorage.getItem("test-rules")) ?? defaultSettings;
    let requests = 0;
    let route = {mode:"off", message:"Choose a ready task to enable routing."};
    window.routeRequests = [];
    window.orca = {plugin:{async request(name, input) {
      const now = Date.now();
      if (name === "sessions.read") return {result:legacy};
      if (name === "route.settings") return {settings, presets:settings.name === "Default" ? [settings] : [defaultSettings,settings], models, triggers};
      if (name === "route.configure") {
        settings = {...input, revision:settings.revision + 1};
        localStorage.setItem("test-rules", JSON.stringify(settings));
        return {settings, presets:settings.name === "Default" ? [settings] : [defaultSettings,settings], models, triggers};
      }
      if (name === "route.state") return route;
      if (name === "route.runs") return {runs:[{id:"run_one", title:"Release work"}]};
      if (name === "route.tasks") return {tasks:[{id:"task_one", title:"Verify release package"}]};
      if (name === "route.arm" || name === "route.start") {
        window.routeRequests.push([name, input]);
        route = {target:{...input, title:"Verify release package"},
          mode:name === "route.arm" ? "armed" : "started",
          message:name === "route.arm" ? "Automatic failover is enabled." : "Orca started one Muse worker for this task.",
          receipt:name === "route.start" ? "ctx_test" : null};
        return route;
      }
      if (name === "route.pause") {
        route = {...route, mode:"paused", message:"Automatic failover is paused."};
        return route;
      }
      if (name === "activity.read") return {observedAt:now, hasMore:true, workers:[
        {provider:"muse", dispatch:"completed", terminal:"released", observedAt:now},
        {provider:"codex", dispatch:"dispatched", terminal:"active", observedAt:now}
      ]};
      if (name !== "quota.read" || ++requests > 1) throw Error("tracker failed");
      return [
        {provider:"codex", status:"ok", observedAt:now, windows:{weekly:{usedPercent:83, resetsAt:now+3600_000}}},
        {provider:"claude", status:"ok", observedAt:now-3600_000, windows:{weekly:{usedPercent:50}}},
        {provider:"muse", status:"unavailable", observedAt:now, windows:{}}];
    }}};
  }, {defaultSettings, models, triggers, legacy});
  await livePanel.goto(url.href);
  const capture = name => livePanel.screenshot({path:fileURLToPath(new URL("live-"+name+".png",output)),fullPage:true});
  const nav = name => livePanel.getByRole("navigation", {name:"Task controls"}).getByRole("button", {
    name:{Routing:"Worker rules", Tasks:"Dispatch", Providers:"Provider usage", History:"Task history"}[name],
    exact:true,
  }).click();
  const section = async name => {
    if (!await livePanel.getByLabel("Section",{exact:true}).count()) {
      await livePanel.getByText("Advanced configuration",{exact:true}).click();
      await livePanel.getByRole("button",{name:"Fixture lab"}).click();
    }
    await livePanel.getByLabel("Section", {exact:true}).selectOption(name);
  };
  await section("Tasks");
  assert.equal(await livePanel.getByRole("heading", {level:1, name:"Delivery Control"}).count(), 1);
  await livePanel.getByLabel("Orca run").waitFor();
  await nav("Routing");
  await livePanel.getByLabel("Start a worker when").waitFor();
  assert.equal(await livePanel.getByRole("button",{name:/^(This Mac|Preview)$/}).count(),0);
  await capture("routing");
  await livePanel.getByRole("button",{name:"New preset"}).click();
  await capture("new-preset");
  await livePanel.getByLabel("Preset name").fill("Code review");
  await livePanel.getByRole("button",{name:"Create draft"}).click();
  await section("Overview");
  await section("Tasks");
  await livePanel.getByLabel("Start a worker when").selectOption("claude");
  await livePanel.getByLabel("Enable Codex").check();
  await livePanel.getByRole("button",{name:"Move Codex up"}).click();
  await livePanel.getByLabel("Codex model").selectOption("gpt-6.2-sol");
  await capture("edited");
  await livePanel.getByRole("button",{name:"Save rules"}).click();
  await livePanel.getByText("Settings saved.").waitFor();
  await capture("saved");
  await livePanel.reload();
  await section("Tasks");
  await nav("Routing");
  await livePanel.getByLabel("Codex model").waitFor();
  assert.equal(await livePanel.getByLabel("Codex model").inputValue(),"gpt-6.2-sol");
  assert.equal(await livePanel.locator(".workers li").first().getByRole("checkbox").getAttribute("aria-label"),"Enable Codex");
  await nav("History");
  await livePanel.getByRole("heading", {name:"Muse",exact:true}).waitFor();
  assert.equal(await livePanel.locator("main article").count(), 2);
  await livePanel.screenshot({path:fileURLToPath(new URL("history-this-mac-360-dark.png",output)),fullPage:true});
  await nav("Providers");
  await livePanel.getByText("83% used", {exact:true}).waitFor();
  await livePanel.getByText("Stale", {exact:true}).waitFor();
  assert.equal(await livePanel.getByText("50% used", {exact:true}).count(), 0);
  assert.equal(await livePanel.getByText("Fixture account", {exact:true}).count(), 0);
  assert.equal(await livePanel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await livePanel.screenshot({path:fileURLToPath(new URL("providers-this-mac-360-dark.png",output)),fullPage:true});
  const refresh = livePanel.getByRole("button", {name:"Refresh",exact:true});
  await refresh.focus();
  await livePanel.keyboard.press("Enter");
  await livePanel.getByText("Couldn’t read Orca’s account tracker.", {exact:false}).waitFor();
  assert.equal(await livePanel.evaluate(() => document.activeElement.id), "refresh-quota");
  assert.equal(await livePanel.getByText("83% used", {exact:true}).count(), 0);
  await capture("provider-error");
  await nav("Tasks");
  await livePanel.getByLabel("Orca run").waitFor();
  await capture("tasks");
  await livePanel.getByLabel("Orca run").selectOption("run_one");
  await livePanel.getByLabel("Ready task").selectOption("task_one");
  await livePanel.getByLabel("Local worktree path").fill("/work trees/release");
  await livePanel.getByRole("button", {name:"Enable automatic failover"}).click();
  await capture("arm-confirm");
  await livePanel.getByRole("dialog").getByRole("button", {name:"Enable failover",exact:true}).click();
  await livePanel.getByText("Automatic failover is enabled.", {exact:true}).waitFor();
  await livePanel.screenshot({path:fileURLToPath(new URL("failover-armed-360-dark.png",output)),fullPage:true});
  await livePanel.getByRole("button", {name:"Pause failover"}).click();
  await livePanel.getByText("Automatic failover is paused.", {exact:true}).waitFor();
  await capture("paused");
  await livePanel.getByRole("button", {name:"Start worker now"}).click();
  await livePanel.screenshot({path:fileURLToPath(new URL("failover-confirm-360-dark.png",output)),fullPage:true});
  await livePanel.getByRole("dialog").getByRole("button", {name:"Start worker",exact:true}).click();
  await livePanel.getByText("ctx_test", {exact:true}).waitFor();
  assert.equal(await livePanel.getByRole("button", {name:"Start worker now"}).isDisabled(), true);
  assert.deepEqual(await livePanel.evaluate(() => window.routeRequests), [
    ["route.arm", {run:"run_one", task:"task_one", worktree:"/work trees/release",revision:1}],
    ["route.start", {run:"run_one", task:"task_one", worktree:"/work trees/release",revision:1}]
  ]);
  assert.equal(await livePanel.getByText("Local drafts", {exact:true}).count(), 0);
  assert.equal(await livePanel.getByText("Read only", {exact:true}).count(), 0);
  assert.equal(await livePanel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await livePanel.screenshot({path:fileURLToPath(new URL("failover-started-360-dark.png",output)),fullPage:true});
  for (const width of [375,768,1280]) {
    for (const theme of ["light","dark"]) {
      await livePanel.setViewportSize({width,height:870});
      await livePanel.emulateMedia({colorScheme:theme});
      await livePanel.reload();
      await section("Tasks");
      for (const tab of ["Routing","Tasks","Providers","History"]) {
        await nav(tab);
        if (tab === "Routing") await livePanel.getByLabel("Start a worker when").waitFor();
        if (tab === "Tasks") await livePanel.locator("#route-run option[value=run_one]").waitFor({state:"attached"});
        if (tab === "Providers") await livePanel.getByText("83% used").waitFor();
        if (tab === "History") await livePanel.locator("article").first().waitFor();
        assert.ok(await livePanel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await capture(tab.toLowerCase()+"-"+width+"-"+theme);
      }
    }
  }
  const disconnected = await chrome.newPage({viewport:{width:375,height:812}});
  await disconnected.goto(url.href);
  await disconnected.getByText("Supervisor disconnected",{exact:true}).waitFor();
  await disconnected.screenshot({path:fileURLToPath(new URL("live-disconnected.png",output)),fullPage:true});
  await disconnected.close();
  await localQuota.close();
  console.log("Host bridge", "editable routing, saved model order, dispatch, quota, history and disconnected states");

  for (const width of [360, 500, 768, 1280]) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await chrome.newContext({viewport:{width,height:870}, colorScheme});
      const page = await context.newPage();
      const errors = [];
      const network = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => { if (/^https?:/.test(request.url())) network.push(request.url()); });
      await page.goto(controllerUrl);
      await page.getByRole("heading", {name:"Delivery Control"}).waitFor();
      for (const name of names) {
        const tab = page.getByRole("navigation").getByRole("button", {name});
        await tab.focus();
        await page.keyboard.press("Enter");
        assert.equal(await tab.getAttribute("aria-current"), "page");
        assert.equal(await tab.evaluate(node => getComputedStyle(node).outlineStyle), "solid");
        const overflow = await page.evaluate(() => {
          const right = document.documentElement.clientWidth;
          return [...document.querySelectorAll("main button,main select,main input,main h2,main h3")]
            .filter(node => node.getBoundingClientRect().right > right + 1 || node.getBoundingClientRect().left < -1)
            .map(node => node.textContent || node.getAttribute("aria-label"));
        });
        const rendered = await page.locator("main").innerText();
        assert.doesNotMatch(rendered, /\[object |(^|\n)false(\n|$)/);
        if (name === "Providers") assert.ok(await page.locator("main details").count() >= 3);
        if (name === "History") assert.ok(await page.locator("main article").count() >= 1);
        assert.deepEqual(overflow, [], name + " overflows");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({path:fileURLToPath(new URL(name.toLowerCase()+"-"+width+"-"+colorScheme+".png", output)), fullPage:true});
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      await context.close();
      console.log("U01", width, colorScheme, "four views, keyboard focus, no overflow or network traffic");
    }
  }

  const snapshot = JSON.parse(await readFile(new URL("../fixtures/overview.json", import.meta.url), "utf8"));
  snapshot.observed_at = "2026-01-02T01:30:00Z";
  snapshot.observed_ts = Date.parse(snapshot.observed_at) / 1000;
  const [provider] = snapshot.providers;
  const [model] = provider.models;
  model.observed = snapshot.observed_ts;
  model.reset = snapshot.observed_ts + 3600;
  snapshot.history[0].ts = snapshot.observed_ts;
  for (const [timezoneId, date, observed, recheck] of [
    ["Asia/Bangkok", "2 Jan", "08:30 GMT+7", "09:30 GMT+7"],
    ["America/Los_Angeles", "1 Jan", "17:30 GMT-8", "18:30 GMT-8"],
  ]) {
    const local = await chrome.newContext({locale:"en-GB", timezoneId});
    const panel = await local.newPage();
    await panel.goto(controllerUrl);
    await panel.getByRole("button", {name:"Import status", exact:true}).click();
    await panel.getByLabel("Snapshot JSON").fill(JSON.stringify(snapshot));
    await panel.getByRole("button", {name:"Read snapshot"}).click();
    assert.ok((await panel.locator("header .brand-content p").textContent()).endsWith(date + " · " + observed));
    await panel.getByRole("button", {name:"Providers", exact:true}).click();
    const modelDetails = panel.locator("details").filter({hasText:model.alias});
    await modelDetails.locator("summary").click();
    await modelDetails.getByText(date + " · " + recheck, {exact:true}).waitFor();
    await panel.getByRole("button", {name:"History", exact:true}).click();
    await panel.locator("main article").getByText(observed, {exact:true}).waitFor();
    await local.close();
    console.log("Local time", timezoneId, "overview date, provider recheck and history");
  }

  const context = await chrome.newContext({ viewport:{width:360,height:800} });
  const page = await context.newPage();
  await page.goto(controllerUrl);
  await page.getByRole("button", {name:"Failover", exact:true}).click();
  let rank = page.locator(".rank .model");
  assert.equal(await rank.first().textContent(), "Astra 6.2");
  const rows = page.locator(".rank");
  await rows.nth(1).scrollIntoViewIfNeeded();
  await rows.nth(0).locator(".grip").dragTo(rows.nth(1));
  assert.equal(await rank.first().textContent(), "Sol 6.2");
  await page.getByRole("button", {name:"Restore defaults"}).click();
  assert.equal(await rank.first().textContent(), "Astra 6.2");
  const move = page.getByRole("button", {name:"Move Sol 6.2 up"});
  await move.focus();
  await page.keyboard.press("Enter");
  assert.equal(await rank.first().textContent(), "Sol 6.2");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Move Sol 6.2 down");
  await page.getByRole("checkbox", {name:"Enable Sol 6.2"}).uncheck();
  await page.getByRole("button", {name:"Simulate", exact:true}).click();
  await page.getByRole("heading", {name:"Astra 6.2 selected at High"}).waitFor();
  await page.getByLabel("Fixture condition").selectOption("unknown");
  await page.getByRole("button", {name:"Simulate", exact:true}).click();
  await page.getByRole("heading", {name:"Held for quota evidence"}).waitFor();
  await page.getByLabel("Fixture condition").selectOption("all_exhausted");
  await page.getByRole("button", {name:"Simulate", exact:true}).click();
  await page.getByRole("heading", {name:"Waiting for an eligible model"}).waitFor();
  await page.getByRole("button", {name:"Save draft", exact:true}).click();
  await page.getByRole("status").getByText("Policy draft saved locally.").waitFor();
  const stale = await context.newPage();
  await stale.goto(controllerUrl);
  await stale.getByRole("button", {name:"Failover", exact:true}).click();
  await stale.getByText("Saved locally", {exact:false}).waitFor();
  await page.reload();
  await page.getByRole("button", {name:"Failover", exact:true}).click();
  await page.getByText("Saved locally", {exact:false}).waitFor();
  assert.equal(await rank.first().textContent(), "Sol 6.2");
  assert.equal(await page.getByRole("checkbox", {name:"Enable Sol 6.2"}).isChecked(), false);
  await page.getByRole("button", {name:"Restore defaults"}).click();
  assert.equal(await rank.first().textContent(), "Astra 6.2");
  await page.getByRole("button", {name:"Save draft", exact:true}).click();
  await page.getByRole("status").getByText("Policy draft saved locally.").waitFor();
  await stale.getByRole("checkbox", {name:"Enable Astra 6.2"}).uncheck();
  await stale.getByRole("button", {name:"Save draft", exact:true}).click();
  await stale.getByRole("status").getByText("Saved draft changed.", {exact:false}).waitFor();
  await page.getByRole("button", {name:"Review changes"}).click();
  await page.getByRole("dialog").getByText("Activation unavailable", {exact:true}).waitFor();
  assert.equal(await page.getByRole("button", {name:/^(activate|launch|stop)$/i}).count(), 0);
  await page.keyboard.press("Escape");
  console.log("U02/U03 fixture routing, drag and keyboard move, toggle, restore, stale draft, unavailable activation");

  await page.getByRole("button", {name:"Overview",exact:true}).click();
  await page.getByRole("button", {name:"Import status",exact:true}).click();
  const input = page.getByLabel("Snapshot JSON");
  await input.fill('{"schema_version":1,"source":"live","mode":"active","owner":true}');
  await page.getByRole("button", {name:"Read snapshot"}).click();
  await page.getByRole("status").getByText("Choose a schema 1 fixture snapshot", {exact:false}).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 1);
  const completed = await readFile(new URL("../fixtures/completed.json", import.meta.url), "utf8");
  await input.fill(completed);
  await page.getByRole("button", {name:"Read snapshot"}).click();
  await page.getByText("Disconnected", {exact:false}).waitFor();
  await page.getByText("Completed", {exact:true}).waitFor();
  await page.getByRole("button", {name:"Failover",exact:true}).click();
  await page.getByText("Live activation unavailable", {exact:true}).waitFor();
  assert.equal(await rank.first().textContent(), "Astra 6.2");
  console.log("U05 forged live status denied");

  const state = await mkdtemp(join(tmpdir(), "delivery-browser-"));
  let watchdog;
  try {
    controller(state, "demo", "--overview");
    watchdog = await startWatchdog(state);
    await page.getByRole("button", {name:"Overview",exact:true}).click();
    await page.getByRole("button", {name:"Import status",exact:true}).click();
    await page.getByLabel("Snapshot JSON").fill(controller(state, "status", "--json"));
    await page.getByRole("button", {name:"Read snapshot"}).click();
    await page.getByText("Waiting external", {exact:true}).waitFor();
    const observed = await page.locator("header .brand-content p").textContent();
    await page.close();
    await stale.close();
    assert.equal(watchdog.exitCode, null);
    assert.equal(watchdog.signalCode, null);
    await killWatchdog(watchdog);
    const reopened = await context.newPage();
    await reopened.goto(controllerUrl);
    await reopened.getByText(observed, {exact:true}).waitFor({timeout:3000});
    await reopened.getByText("Waiting external", {exact:true}).waitFor();
    await reopened.getByRole("button", {name:"Failover",exact:true}).click();
    await reopened.getByText("Saved locally", {exact:false}).waitFor();
    await reopened.getByText("Live activation unavailable", {exact:true}).waitFor();
    assert.equal(await reopened.getByRole("button", {name:/^(activate|launch|stop|pause)$/i}).count(), 0);
  } finally {
    await killWatchdog(watchdog);
    await rm(state, {recursive:true, force:true});
  }
  await context.close();
  console.log("U04 watchdog survives panel close, SIGKILL preserves disconnected observation and draft");

  // Per-session presets must drive the real fixture dispatch, not only a UI mapping.
  const presetState = await mkdtemp(join(tmpdir(), "delivery-preset-browser-"));
  const presetContext = await chrome.newContext({viewport:{width:360,height:870},colorScheme:"dark"});
  try {
    const fixture = JSON.parse(controller(presetState, "prepare-demo"));
    const panel = await presetContext.newPage();
    const errors = [];
    panel.on("pageerror", e => errors.push(e.message));
    await panel.goto(controllerUrl);
    async function importStatus(data) {
      await panel.getByRole("navigation").getByRole("button", {name:"Overview",exact:true}).click();
      await panel.getByRole("button", {name:"Import status",exact:true}).click();
      await panel.getByLabel("Snapshot JSON").fill(JSON.stringify(data));
      await panel.getByRole("button", {name:"Read snapshot"}).click();
      await panel.getByText("Disconnected", {exact:false}).waitFor();
      await panel.getByRole("navigation").getByRole("button", {name:"Failover",exact:true}).click();
    }
    await importStatus(fixture);
    await panel.getByRole("button", {name:"Move Sol 6.2 up"}).click();
    await panel.getByRole("button", {name:"Save draft",exact:true}).click();
    await panel.getByRole("status").getByText("Policy draft saved locally.").waitFor();
    const legacy = await panel.evaluate(() => localStorage.getItem("delivery-control-draft-v1"));
    async function createPreset(name) {
      await panel.getByRole("button", {name:"New preset",exact:true}).click();
      await panel.getByLabel("Preset name").fill(name);
      await panel.getByRole("dialog").getByRole("button", {name:"Create preset",exact:true}).click();
      await panel.getByRole("status").getByText("Named preset saved", {exact:false}).waitFor();
      return panel.getByLabel("Preset editor").inputValue();
    }
    const planning = await createPreset("Planning / Sol first");
    const implementation = await createPreset("Build / Muse first");
    await panel.getByRole("button", {name:"Worker",exact:true}).click();
    await panel.getByRole("button", {name:"Move Muse Spark 1.3 up"}).click();
    const fallback = panel.getByRole("checkbox", {name:"Use one worker when leaders run out of quota"});
    const enabled = panel.getByRole("checkbox", {name:"Enable fallback",exact:true});
    await enabled.uncheck();
    assert.equal(await fallback.isDisabled(), true);
    await enabled.check();
    assert.equal(await fallback.isEnabled(), true);
    assert.equal(await fallback.isChecked(), false);
    await fallback.focus();
    await panel.keyboard.press("Space");
    assert.equal(await fallback.isChecked(), true);
    assert.equal(await panel.evaluate(() => document.activeElement.id), "single-worker-toggle");
    const fiveHour = panel.getByLabel("Five-hour limit");
    const weekly = panel.getByLabel("Weekly limit");
    assert.equal(await fiveHour.inputValue(), "wait");
    assert.equal(await weekly.inputValue(), "failover");
    await fiveHour.selectOption("failover");
    assert.equal(await panel.evaluate(() => document.activeElement.id), "muse-quota-five_hour");
    await weekly.selectOption("wait");
    await panel.getByRole("button", {name:"Save preset version"}).click();
    await panel.getByRole("status").getByText("Preset version saved.", {exact:false}).waitFor();
    assert.equal(await panel.evaluate(() => localStorage.getItem("delivery-control-draft-v1")), legacy);
    await panel.getByRole("button", {name:"Sessions",exact:true}).click();
    const leader = fixture.slots.find(s => s.role === "leader").task;
    const worker = fixture.slots.find(s => s.role === "worker").task;
    async function assign(task,preset) {
      await panel.getByLabel("Fixture session").selectOption(task);
      await panel.getByLabel("Assign preset").selectOption(preset);
      await panel.getByRole("button", {name:"Save assignment",exact:true}).click();
      await panel.getByRole("status").getByText("Assignment saved locally.", {exact:false}).waitFor();
      await panel.getByRole("button", {name:"Export assignment JSON"}).click();
      const bundle = JSON.parse(await panel.getByRole("dialog").locator("textarea").inputValue());
      await panel.getByRole("dialog").getByRole("button", {name:"Done"}).click();
      const file = join(presetState, task.replaceAll(":","-")+".json");
      await writeFile(file, JSON.stringify(bundle));
      const receipt = JSON.parse(controller(presetState, "preset-apply", file));
      return {bundle,receipt};
    }
    const a = await assign(leader, planning);
    const b = await assign(worker, implementation);
    assert.equal(a.bundle.preset.version,1);
    assert.equal(b.bundle.preset.version,2);
    assert.equal(b.bundle.preset.policy.routing.single_worker_fallback, true);
    assert.deepEqual(b.bundle.preset.policy.routing.muse_quota, {five_hour:"failover", weekly:"wait"});
    const trial = JSON.parse(controller(presetState, "supervised-prepare", "--task", worker,
      "--trial", join(presetState, "supervised-trial"), "--worktree", presetState, "--run", "browser-trial"));
    assert.deepEqual(trial.preset, b.receipt.binding);
    assert.deepEqual(trial.quota, b.bundle.preset.policy.routing.muse_quota);
    await panel.reload();
    await panel.getByRole("navigation").getByRole("button", {name:"Failover",exact:true}).click();
    await panel.getByLabel("Preset editor").selectOption(implementation);
    await panel.getByRole("button", {name:"Worker",exact:true}).click();
    assert.equal(await fallback.isChecked(), true);
    assert.equal(await panel.locator(".rank .model").first().textContent(),"Muse Spark 1.3");
    assert.equal(await fiveHour.inputValue(), "failover");
    assert.equal(await weekly.inputValue(), "wait");
    await panel.screenshot({path:fileURLToPath(new URL("muse-quota-preset-360-dark.png",output)),fullPage:true});
    assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    await panel.getByRole("button", {name:"Sessions",exact:true}).click();
    await panel.getByLabel("Fixture session").selectOption(worker);
    await panel.getByRole("button", {name:"Export assignment JSON"}).waitFor();
    const lead = JSON.parse(controller(presetState, "fixture-launch", "--task", leader)).dispatch;
    const work = JSON.parse(controller(presetState, "fixture-launch", "--task", worker)).dispatch;
    assert.equal(lead.model, "Sol 6.2");
    assert.equal(work.model, "Muse Spark 1.3");
    assert.equal(lead.policy_revision,a.receipt.binding.policy_revision);
    assert.equal(work.policy_revision,b.receipt.binding.policy_revision);
    await importStatus(JSON.parse(controller(presetState, "status","--json")));
    await panel.getByLabel("Fixture session").selectOption(worker);
    assert.equal(await panel.getByRole("button",{name:"Save assignment",exact:true}).isEnabled(),false);
    assert.equal(await panel.getByLabel("Assign preset").isEnabled(),false);
    assert.equal(await panel.getByText("Fixture verified",{exact:true}).count(),2);
    assert.equal(await panel.evaluate(() => localStorage.getItem("delivery-control-draft-v1")),legacy);
    await panel.screenshot({path:fileURLToPath(new URL("sessions-preset-360-dark.png",output)),fullPage:true});
    assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    assert.deepEqual(errors,[]);
    console.log("U06 named presets, immutable versions, quota rules in supervised brief, distinct dispatches, restart, pin lock");
    const singleState = await mkdtemp(join(tmpdir(), "delivery-solo-browser-"));
    try {
      const solo = JSON.parse(controller(singleState, "prepare-demo", "--single-worker"));
      assert.deepEqual(solo.slots.map(slot => slot.role), ["worker"]);
      await importStatus(solo);
      await panel.getByRole("navigation").getByRole("button", {name:"Overview",exact:true}).click();
      await panel.getByText("Single worker", {exact:true}).waitFor();
      assert.equal(await panel.getByRole("heading", {name:"Leader",exact:true}).count(), 0);
      await panel.screenshot({path:fileURLToPath(new URL("single-worker-360-dark.png",output)),fullPage:true});
    } finally {
      await rm(singleState,{recursive:true, force:true});
    }
  } finally {
    await presetContext.close();
    await rm(presetState,{recursive:true,force:true});
  }
} finally {
  await chrome.close();
}
