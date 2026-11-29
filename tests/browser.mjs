import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DELIVERY_PLAYWRIGHT || "playwright");
const url = new URL("../panel/index.html", import.meta.url);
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
  for (const width of [360, 500]) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await chrome.newContext({viewport:{width,height:870}, colorScheme});
      const page = await context.newPage();
      const errors = [];
      const network = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => { if (/^https?:/.test(request.url())) network.push(request.url()); });
      await page.goto(url.href);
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
    await panel.goto(url.href);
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
  await page.goto(url.href);
  await page.getByRole("button", {name:"Failover", exact:true}).click();
  let rank = page.locator(".rank .model");
  assert.equal(await rank.first().textContent(), "Astra 6.2");
  const rows = page.locator(".rank");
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
  await stale.goto(url.href);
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
    await reopened.goto(url.href);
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
} finally {
  await chrome.close();
}
