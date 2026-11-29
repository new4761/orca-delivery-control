import assert from "node:assert/strict";
import test from "node:test";
import { createRouting, quotaGate } from "../worker/routing.mjs";

const now = 1796080000000;
const target = { run:"run_example", task:"task_one", worktree:"/work trees/one" };
const runtimeId = "example-runtime";
const dispatchId = "ctx_example";
const launch = { agent:"muse", model:"muse-spark-1.3", effort:"high" };
const window = (usedPercent, minutes = 300) => ({ usedPercent, minutes, resetsAt:now + 60_000 });
const pool = (provider, windows, observedAt = now) => ({ provider, status:"ok", observedAt, windows });
const exhaustedLeaders = [pool("claude", {session:window(100)}), pool("codex", {weekly:window(100, 10080)})];

function fixture() {
  const values = new Map();
  const calls = [];
  const state = { pools:[], attempts:[], runtimeId, spec:"approved task", taken:false, now,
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
            worktree:"path:" + target.worktree, ...launch})) assert.equal(args[args.indexOf("--" + flag) + 1], expected);
          result = { state:state.receiptState, dispatchId };
          break;
        case "worker-show":
          result = { dispatch:{id:dispatchId, taskId:target.task, runId:target.run, hostScope:{kind:"local",hostId:"local"}},
            worker:{dispatchId, worktreeId:state.worktreeId,
              startOptions:{launch:{requested:launch, effective:state.launch}}} };
          break;
        default: throw Error("Unexpected command");
      }
      return { ok:true, _meta:{runtimeId:state.runtimeId}, result };
    } });
  return { route:makeRoute(), makeRoute, state, values,
    starts:() => calls.filter(args => args[1] === "worker-start").length };
}

test("automatic routing requires fresh primary scope for both leaders and respects a known Muse limit", () => {
  assert.equal(quotaGate([], now), "waiting_for_leaders");
  assert.equal(quotaGate(exhaustedLeaders, now), "ready");
  assert.equal(quotaGate([exhaustedLeaders[0]], now), "waiting_for_leaders");
  assert.equal(quotaGate([pool("claude", {session:window(100)}, now - 300_001), exhaustedLeaders[1]], now), "waiting_for_leaders");
  assert.equal(quotaGate([pool("claude", {fableWeekly:window(100, 10080)}), exhaustedLeaders[1]], now), "waiting_for_leaders");
  assert.equal(quotaGate([...exhaustedLeaders, pool("muse", {session:window(100)})], now), "muse_exhausted");
});

test("manual route starts exactly one requested local Muse worker even when quota is unknown", async () => {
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
  state.pools = exhaustedLeaders;
  assert.equal((await restarted.tick()).mode, "started");
  assert.equal(await restarted.tick(), undefined);
  assert.equal(starts(), 1);
});

test("pause, changed task, and prior dispatch invalidate the automatic launch", async () => {
  const { route, state, starts } = fixture();
  await route.arm(target);
  assert.equal((await route.pause()).mode, "paused");
  state.pools = exhaustedLeaders;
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
  state.pools = exhaustedLeaders;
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
  state.pools = exhaustedLeaders;
  state.beforeCommand = command => {
    if (command === "worker-list") state.now = now + 60_001;
  };
  assert.match((await route.tick()).message, /fresh quota/);
  assert.equal(starts(), 0);
});
