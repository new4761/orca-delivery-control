// Run by gateway_runtime.py inside its disposable profile. All successful bridge calls go to Orca.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
const { chromium } = createRequire(import.meta.url)(process.env.DELIVERY_PLAYWRIGHT || "playwright");
const [packageDir, output] = process.argv.slice(2);
const url = pathToFileURL(join(packageDir,"panel/index.html")).href;
const exec = promisify(execFile);
if (!process.env.ORCA_USER_DATA_PATH || !process.env.ORCA_INSTANCE_ID) throw Error("Disposable Orca runtime required");
async function nativeRequest(name, value) {
  const { stdout } = await exec(process.env.ORCA_CLI_COMMAND, ["plugin","dev","request","local.delivery-control",name,
    ...(value == null ? [] : ["--data",JSON.stringify(value)]),"--environment","local","--timeout-ms","40000","--json"],
    { timeout:45000, maxBuffer:2_000_000 });
  return JSON.parse(stdout).result.result;
}
const chrome=await chromium.launch({headless:true,...(process.env.DELIVERY_CHROME && {executablePath:process.env.DELIVERY_CHROME})});
const page=await chrome.newPage({viewport:{width:360,height:850},colorScheme:"dark",timezoneId:"Asia/Bangkok"});
const errors=[];page.on("pageerror",err=>errors.push(err.message));
const calls=[];
let scenario=null;
await page.exposeFunction("gatewayRequest",async(name,value)=>{
  calls.push(name);
  if(scenario==="missing" && name==="supervisor.read") throw Error("unknown_method");
  const response=await nativeRequest(name,value);
  if(scenario==="mismatch" && name==="supervisor.read") response.build="old";
  if(scenario==="stale" && name==="sessions.discovery") response.result.readings.forEach(r=>{r.observedAt=Date.now()-3600000;});
  if(scenario==="unknown" && name==="sessions.discovery") response.result.readings.forEach(r=>{r.status="unknown";r.reason=null;r.observedAt=null;});
  return response;
});
await page.addInitScript(()=>{window.orca={plugin:{request:(n,v)=>window.gatewayRequest(n,v)}};});
const btn=name=>page.getByRole("button",{name,exact:true});
const label=name=>page.getByLabel(name,{exact:true});
async function capture(name) {
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+" overflow");
  await page.screenshot({path:resolve(output,name+".png")});
}
async function stage(i,agent,model) {
  if(i===1) await btn("Edit stage 1").click(); else await btn("Add fallback").click();
  await label("Agent development environment").selectOption(agent);
  await label("Native model").selectOption(model);
  await label("Reasoning effort").selectOption("high");
  if(i===1) await capture("native-picker-360-dark");
  await btn("Done").click();
}
try {
  await page.goto(url);
  await btn("View Meta details").waitFor();
  await page.getByText("Supervisor connected",{exact:true}).waitFor();
  assert.deepEqual(await page.getByRole("navigation",{name:"Main navigation"}).locator("button").allTextContents(),["Providers","Presets","Workflows","Workers"]);
  assert.equal(await label("Section").count(),0);
  if (process.argv.includes("--held")) {
    await btn("Workers").click();await btn("Inspect worker").click();
    await page.getByText("Ownership unverified",{exact:true}).waitFor();
    assert.ok(await page.getByText("Ledger timeline",{exact:true}).isVisible());
    await capture("resident-hold-360-dark");
    assert.deepEqual((await nativeRequest("activity.read")).workers,[]);
    console.log("Held enrollment: projected native ownership blocker, revision and SQLite timeline. Zero native dispatches.");
  } else {
  for(const width of [360,500]) for(const colorScheme of ["dark","light"]) {
    await page.setViewportSize({width,height:850});await page.emulateMedia({colorScheme});
    await btn("Providers").click();await capture("providers-"+width+"-"+colorScheme);
    await btn("View Meta details").click();await page.getByText("muse-wonder-1.0",{exact:true}).waitFor();
    await capture("provider-detail-"+width+"-"+colorScheme);
    await btn("Presets").click();await capture("presets-"+width+"-"+colorScheme);
    await btn("Workers").click();await page.getByText("No enrolled workers",{exact:true}).waitFor();
    assert.equal(await btn("Assign fixture").count(),0);
    await capture("workers-"+width+"-"+colorScheme);
  }
  await page.setViewportSize({width:360,height:850});await page.emulateMedia({colorScheme:"dark"});
  await btn("Review enrollment").click();assert.ok(await btn("Enroll worker").isDisabled());
  await label("Search bot").waitFor();assert.equal(await page.locator('input[type=number]').count(),0);
  await btn("‹ Workers").click();await page.getByText("Execution events",{exact:true}).waitFor();
  await btn("Presets").click();await btn("New preset").click();await label("Name").fill("Sequential native");
  await stage(1,"codex","gpt-6.1-terra");await stage(2,"muse","muse-wonder-1.0");
  await label("Dedicated instructions").fill("Resume from the acknowledged checkpoint.");
  await btn("Check readiness").click();await capture("two-stages-360-dark");
  await btn("Save preset").click();await btn("Edit Sequential native").click();await stage(3,"muse","muse-spark-1.3");
  await btn("Edit stage 3").click();await btn("Move stage 3 up").focus();await page.keyboard.press("Enter");await btn("Done").click();await capture("three-stages-360-dark");
  for(let i=4;i<=8;i++)await stage(i,"codex","gpt-6.2-sol");
  await btn("Check readiness").click();await page.setViewportSize({width:500,height:860});await capture("eight-stages-500-dark");
  await btn("Save preset").click();await btn("Edit Sequential native").waitFor();
  const rows=(await nativeRequest("sessions.read")).result.config.routes.filter(r=>r.id==="sequential-native");
  assert.deepEqual(rows.map(r=>[r.revision,r.candidates.length,r.instructions]),[[1,2,"Resume from the acknowledged checkpoint."],[2,8,"Resume from the acknowledged checkpoint."]]);
  await btn("Edit Sequential native").locator("xpath=ancestor::section[1]").getByText("Details & actions",{exact:true}).click();
  await btn("Duplicate Sequential native").click();await btn("Edit stage 8").click();await btn("Remove stage 8").click();await btn("Save preset").click();
  await btn("Edit Sequential native copy").locator("xpath=ancestor::section[1]").getByText("Details & actions",{exact:true}).click();
  await btn("Archive Sequential native copy").click();await btn("Archive configuration").click();
  await page.getByText("Archived.",{exact:true}).waitFor();
  assert.equal(await btn("Edit Sequential native copy").count(),0);
  assert.deepEqual((await nativeRequest("supervisor.read")).tasks,[]);
  assert.deepEqual((await nativeRequest("activity.read")).workers,[]);
  assert.ok(calls.every(n=>["supervisor.read","sessions.discovery","sessions.read","activity.read","sessions.save","sessions.archive","workers.review","workers.bots","workers.items"].includes(n)));
  for(const mode of ["missing","mismatch","stale","unknown"]) {
    scenario=mode;await page.reload();await btn("View Meta details").waitFor();
    if(mode==="stale" || mode==="unknown") await page.getByText(mode==="stale" ? "Stale" : "Unknown",{exact:true}).first().waitFor();
    else await page.getByText(mode==="missing" ? "supervisor.read unavailable" : "Loaded build mismatch · old",{exact:true}).waitFor();
  }
  assert.deepEqual(errors,[]);
  console.log("Browser: real isolated Orca handlers; 360/500 light and dark; save/edit/duplicate/archive, 2/3/8 stages, immutable revisions, blocked enrollment and persisted-event empty state. Zero native workers.");
  console.log("Separate injected bridge failures: missing method, mismatched build, stale provider observation. No page errors or horizontal overflow.");
  }
} finally {await chrome.close();}
