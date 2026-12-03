import assert from "node:assert/strict";
import test from "node:test";
import { createRouting } from "../worker/routing.mjs";

const now = 1796080000000;
const target = { run:"run_example", task:"task_one", worktree:"/work trees/one" };
const runtimeId = "example-runtime";
const dispatchId = "ctx_example";
const launch = { agent:"muse", model:"muse-spark-1.3", effort:"high" };
const window = (usedPercent, minutes = 300) => ({ usedPercent, minutes, resetsAt:now + 60_000 });
const pool = (provider, windows, observedAt = now, scope = "host-system") =>
  ({ provider, status:"ok", observedAt, scope, windows });
const exhaustedLeaders = [pool("claude", {session:window(100)}), pool("codex", {weekly:window(100, 10080)})];
// Issue #4: a dispatch needs every applicable window, fresh and under its limit, for the launch scope.
const museReady = pool("muse", {session:window(10), weekly:window(10, 10080)});
const ready = [...exhaustedLeaders, museReady];

function fixture() {
  const values = new Map();
  const calls = [];
  const state = { pools:[museReady], attempts:[], runtimeId, spec:"approved task", taken:false, now,
    receiptState:"ready", launch, worktreeId:"worktree-one" };
  const storage = { get: async key => values.get(key), set: async (key, value) => { values.set(key, value); } };
  const makeRoute = () => createRouting({ storage, quota:async signal => {
    await state.checkQuota?.(signal);
    return state.pools;
  }, now:() => state.now,
    command:async args => {
      assert.ok(args.includes("--environment"));
      assert.equal(args[args.indexOf("--environment") + 1], "local");
      const command = args[1];
      calls.push(args);
      await state.beforeCommand?.(command);
      let result;
      switch (command) {
        case "run-list": result = { runs:[{id:target.run, objective:"Local run"}] }; break;
        case "task-list":
          result = { tasks:[{id:target.task, run_id:target.run, status:state.taken ? "dispatched" : "ready",
            title:"Real task", task_title:"Real task", spec:state.spec, deps:[]}] };
          break;
        case "show":
          result = { worktree:{path:target.worktree, id:state.worktreeId, environment:{id:"local"}, hostId:"local"} };
          break;
        case "worker-list":
          result = { scope:{run:target.run}, workers:state.attempts, page:{hasMore:false}, warnings:[] };
          break;
        case "worker-start":
          assert.ok([...values.keys()].some(key => key.startsWith("delivery-control-attempt-v1.")));
          for (const [flag, expected] of Object.entries({run:target.run, task:target.task,
            worktree:"path:" + target.worktree, ...(state.expectedLaunch ?? launch)})) assert.equal(args[args.indexOf("--" + flag) + 1], expected);
          result = { state:state.receiptState, dispatchId };
          break;
        case "worker-show":
          result = { dispatch:{id:dispatchId, taskId:target.task, runId:target.run, hostScope:{kind:"local",hostId:"local"}},
            worker:{dispatchId, worktreeId:state.worktreeId,
              startOptions:{launch:{requested:state.expectedLaunch ?? launch, effective:state.launch}}} };
          break;
        default: throw Error("Unexpected command");
      }
      return { ok:true, _meta:{runtimeId:state.runtimeId}, result };
    } });
  return { route:makeRoute(), makeRoute, state, values,
    starts:() => calls.filter(args => args[1] === "worker-start").length };
}

test("automatic launch requires fresh quota in a matching window for both leaders", async () => {
  const {route,state,starts} = fixture();
  await route.arm(target);
  for (const pools of [[], [exhaustedLeaders[0]],
      [pool("claude",{session:window(100)},now - 300_001),exhaustedLeaders[1]],
      [pool("claude",{fableWeekly:window(100,10080)}),exhaustedLeaders[1]]]) {
    state.pools = pools;
    assert.match((await route.tick()).message, /fresh quota/);
  }
  assert.equal(starts(), 0);
});

test("manual route starts exactly one requested local Muse worker with verified allowance", async () => {
  const { route, starts, makeRoute } = fixture();
  assert.equal((await route.runs()).runs[0].id, target.run);
  assert.equal((await route.tasks(target)).tasks[0].id, target.task);
  const [first, duplicate] = await Promise.all([route.start(target), route.start(target)]);
  assert.equal(first.mode, "started");
  assert.equal(first.receipt, dispatchId);
  assert.match(duplicate.error, /checking or launching/);
  assert.match((await makeRoute().start(target)).error, /already recorded/);
  assert.equal(starts(), 1);
});

test("automatic route survives worker restart, waits for leaders and starts only once", async () => {
  const { route, state, starts, makeRoute } = fixture();
  assert.equal((await route.arm(target)).mode, "armed");
  const restarted = makeRoute();
  assert.equal((await restarted.tick()).mode, "armed");
  assert.equal(starts(), 0);
  state.pools = ready;
  assert.equal((await restarted.tick()).mode, "started");
  assert.equal(await restarted.tick(), undefined);
  assert.equal(starts(), 1);
});

test("pause, changed task, and prior dispatch invalidate the automatic launch", async () => {
  const { route, state, starts } = fixture();
  await route.arm(target);
  assert.equal((await route.pause()).mode, "paused");
  state.pools = ready;
  assert.equal(await route.tick(), undefined);
  await route.arm(target);
  state.spec = "different task instructions";
  assert.match((await route.tick()).message, /task changed/);
  state.attempts = [{runId:target.run, taskId:target.task, dispatchId}];
  assert.match((await route.arm(target)).error, /dispatch history/);
  state.taken = true;
  assert.match((await route.start(target)).error, /ready and unassigned/);
  assert.equal(starts(), 0);
});

test("ambiguous or mismatched receipt stays recorded and cannot start again", async () => {
  const { route, state, starts, makeRoute, values } = fixture();
  state.launch = {...launch, model:"other-model"};
  const started = await route.start(target);
  assert.equal(started.mode, "unknown");
  assert.equal(started.receipt, dispatchId);
  const record = values.get("delivery-control-route-v1");
  values.set("delivery-control-route-v1", {...record, mode:"launching"});
  assert.equal((await makeRoute().state()).mode, "unknown");
  assert.match((await makeRoute().start(target)).error, /already recorded/);
  assert.equal(starts(), 1);
});

test("manual launch holds a confirmed Muse limit", async () => {
  const { route, state, starts } = fixture();
  state.pools = [pool("muse", {weekly:window(100, 10080)})];
  assert.match((await route.start(target)).error, /Muse is out of quota/);
  assert.equal(starts(), 0);
});

test("pause cancels a pending automatic quota check before the launch", async () => {
  const { route, state, starts } = fixture();
  await route.arm(target);
  state.pools = ready;
  const checking = Promise.withResolvers();
  state.checkQuota = signal => new Promise(resolve => {
    signal.addEventListener("abort", resolve, {once:true});
    checking.resolve();
  });
  const tick = route.tick();
  await checking.promise;
  assert.equal((await route.pause()).mode, "paused");
  await tick;
  assert.equal(starts(), 0);
});

test("leader resets during task verification prevent automatic launch", async () => {
  const { route, state, starts } = fixture();
  await route.arm(target);
  state.pools = ready;
  state.beforeCommand = command => {
    if (command === "worker-list") state.now = now + 60_001;
  };
  assert.match((await route.tick()).message, /fresh quota/);
  assert.equal(starts(), 0);
});

test("a tracker outage cannot authorize a manual probe", async () => {
  const { route, state, starts } = fixture();
  state.checkQuota = () => { throw Error("tracker offline"); };
  assert.match((await route.start(target)).error, /quota tracker/i);
  assert.equal(starts(), 0);
  delete state.checkQuota;
  assert.equal((await route.start(target)).mode, "started");
});

test("a confirmed Muse cooldown survives missing readings and restart until reset", async () => {
  const { route, state, starts, makeRoute } = fixture();
  const reset = now + 3_600_000;
  state.pools = [pool("muse", {weekly:{...window(100, 10080), resetsAt:reset}})];
  assert.match((await route.start(target)).error, /Muse is out of quota/);
  const restarted = makeRoute();
  state.now += 301_000;
  state.pools = exhaustedLeaders.map(p => pool(p.provider, {session:{
    ...window(100), resetsAt:reset + 60_000}}, state.now));
  await restarted.arm(target);
  assert.match((await restarted.tick()).message, /Muse is out of quota/);
  assert.match((await restarted.start(target)).error, /Muse is out of quota/);
  assert.equal(starts(), 0);
  state.now = reset;
  state.pools = [pool("muse", {session:{...window(10), resetsAt:reset + 60_000},
    weekly:{...window(10, 10080), resetsAt:reset + 60_000}}, reset)];
  assert.equal((await restarted.start(target)).mode, "started");
});

test("an old exhausted Muse reading with a future reset still blocks a probe", async () => {
  const { route, state, starts } = fixture();
  state.pools = [pool("muse", {session:window(100)}, now - 301_000)];
  assert.match((await route.start(target)).error, /Muse is out of quota/);
  assert.equal(starts(), 0);
});

test("automatic launch reads provider eligibility again after verifying the task", async () => {
  const { route, state, starts } = fixture();
  state.pools = ready;
  await route.arm(target);
  state.beforeCommand = command => {
    if (command === "worker-list") state.pools = [...exhaustedLeaders, pool("muse", {session:window(100)})];
  };
  assert.match((await route.tick()).message, /Muse is out of quota/);
  assert.equal(starts(), 0);
});

test("refresh after restart recovers a ready receipt using only the original dispatch", async () => {
  const { route, state, starts, makeRoute } = fixture();
  state.beforeCommand = command => {
    if (command === "worker-show") throw Error("read timed out");
  };
  const initial = await route.start(target);
  assert.equal(initial.mode, "unknown");
  assert.equal(initial.receipt, dispatchId);
  const restarted = makeRoute();
  assert.equal((await restarted.state()).mode, "unknown");
  delete state.beforeCommand;
  assert.equal((await restarted.state()).mode, "started");
  state.beforeCommand = () => { throw Error("confirmed receipt should be cached"); };
  assert.equal((await restarted.state()).mode, "started");
  assert.equal(starts(), 1);
});

test("a non-ready start receipt cannot be promoted by refreshing", async () => {
  const { route, state, starts, makeRoute } = fixture();
  state.receiptState = "outcome_unknown";
  assert.equal((await route.start(target)).mode, "unknown");
  assert.equal((await makeRoute().state()).mode, "unknown");
  assert.equal(starts(), 1);
});

test("saved rules survive restart and an armed task keeps its confirmed revision and model", async () => {
  const {route,makeRoute,state,starts} = fixture();
  const {settings} = await route.settings();
  const codex = {...settings.workers.find(row => row.agent === "codex"), enabled:true, model:"gpt-6.2-sol"};
  const configured = await route.configure({...settings, name:"Code review", trigger:"claude", workers:[
    codex, ...settings.workers.filter(row => row.agent !== "codex")]});
  assert.equal(configured.settings.revision, 1);
  const restarted = makeRoute();
  assert.deepEqual((await restarted.settings()).settings, configured.settings);
  assert.equal((await restarted.arm({...target,revision:1})).mode, "armed");
  assert.match((await restarted.configure(settings)).error, /changed elsewhere/);
  await restarted.configure({...settings, revision:1});
  assert.deepEqual((await restarted.settings()).presets.map(p => p.name).sort(),["Code review","Default"]);
  state.pools = [pool("codex",{weekly:window(30,10080)})];
  assert.equal((await restarted.tick()).mode, "armed");
  state.pools.push(pool("claude",{session:window(100)}));
  // A single fresh weekly row is partial evidence: the five-hour window is missing.
  const partial = await restarted.tick();
  assert.equal(partial.mode, "armed");
  assert.deepEqual(partial.decisions.find(row => row.agent === "codex"), {agent:"codex", reason:"partial"});
  assert.equal(starts(), 0);
  state.pools[0] = pool("codex",{weekly:window(30,10080), session:window(40)});
  state.expectedLaunch = state.launch = {agent:"codex",model:"gpt-6.2-sol",effort:"high"};
  const result = await restarted.tick();
  assert.equal(result.mode, "started");
  assert.equal(result.target.revision, 1);
  assert.equal(starts(), 1);
});

test("invalid rules and stale confirmation are rejected; unknown Muse can be disabled", async () => {
  const {route,state,starts} = fixture();
  state.pools = [];
  const {settings} = await route.settings();
  for (const workers of [[], settings.workers.map(row => ({...row,enabled:false})),
    settings.workers.map(row => ({...row,model:"unlisted"}))]) {
    assert.ok((await route.configure({...settings,workers})).error);
  }
  await route.configure({...settings,probeMuse:false,trigger:"ready"});
  assert.match((await route.arm({...target,revision:0})).error,/changed/);
  assert.match((await route.start({...target,revision:1})).error,/available quota/);
  assert.equal(starts(),0);
});
