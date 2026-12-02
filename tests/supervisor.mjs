import assert from "node:assert/strict";
import test from "node:test";

import { createSupervisorLoop, mergeSupervisorSnapshots } from "../worker/supervisor.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test("A20 failed tick keeps last good snapshot marked stale", async () => {
  let calls = 0;
  const changes = [];
  const loop = createSupervisorLoop(async () => {
    calls += 1;
    if (calls > 1) throw new Error("spawn failed");
    return { status: "observed", tasks: [{ worktree_id: "w1" }] };
  }, snapshot => changes.push(snapshot), 10);
  await sleep(60);
  loop.stop();
  const read = loop.read();
  assert.equal(read.status, "unavailable");
  assert.equal(read.stale, true);
  assert.equal(read.tasks.length, 1);
  assert.ok(changes.length >= 1);
});

test("A17 wake during an in-flight tick schedules one follow-up", async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const loop = createSupervisorLoop(async () => {
    calls += 1;
    if (calls === 1) {
      await gate;
      return { status: "observed", tasks: [{ worktree_id: "w1" }] };
    }
    return { status: "observed", tasks: [{ worktree_id: "w1" }] };
  }, () => {}, 60_000);
  await sleep(10);
  loop.wake({ workspaceListId: "w1" });
  release();
  await sleep(1200);
  loop.stop();
  assert.ok(calls >= 2, `expected a coalesced follow-up tick, got ${calls} call(s)`);
});

test("A17 wake for an unknown worktree is ignored", async () => {
  let calls = 0;
  const loop = createSupervisorLoop(async () => {
    calls += 1;
    return { status: "observed", tasks: [{ worktree_id: "w1" }] };
  }, () => {}, 60_000);
  await sleep(30);
  loop.wake({ workspaceListId: "other" });
  await sleep(30);
  loop.stop();
  assert.equal(calls, 1);
});

test("mergeSupervisorSnapshots combines bot and supervised buckets", () => {
  const merged = mergeSupervisorSnapshots([
    { status: "not_enrolled", tasks: [], events: [{ seq: 1, at: 100 }] },
    { status: "observed", tasks: [{ task: "t1", worktree_id: "w1", authority: "dedicated_coordinator" }], events: [{ seq: 2, at: 200 }] },
  ]);
  assert.equal(merged.status, "observed");
  assert.equal(merged.tasks.length, 1);
  assert.equal(merged.tasks[0].task, "t1");
  assert.deepEqual(merged.events.map(e => e.seq), [2, 1]);

  const empty = mergeSupervisorSnapshots([
    { status: "not_enrolled", tasks: [], events: [] },
    { status: "not_enrolled", tasks: [], events: [] },
  ]);
  assert.equal(empty.status, "not_enrolled");
  assert.deepEqual(empty.tasks, []);
});
