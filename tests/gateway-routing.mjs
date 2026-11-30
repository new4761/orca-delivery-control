import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionRouting } from "../worker/session-routing.mjs";
import { reviewItem } from "../worker/provider-read.mjs";

test("native revisions have no stage-count cap, roll back rejected edits and cannot use the session executor", async () => {
  const store = new Map();
  const api = createSessionRouting({storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v)}});
  const candidate = {enabled:true,native:{agent:"muse",account:"system",model:"muse-wonder-1.0",effort:"high",surface:null}};
  const route = {id:"ordered",label:"Ordered",instructions:"Retain context",unknown:"hold",retryLimit:1,
    candidates:Array.from({length:100},()=>structuredClone(candidate))};
  await api.save({kind:"route",value:route});
  const previous = await api.read();
  const changed = structuredClone(route);
  changed.candidates[0].native.model = "new-native-id";
  await assert.rejects(api.save({kind:"route",value:changed,previous:0}),/Configuration changed/);
  assert.deepEqual((await api.read()).config,previous.config);
  assert.equal(previous.config.routes.at(-1).candidates.length,100);
  const workflow = {id:"test",label:"Test",mode:"single",single:{route:"ordered",revision:1}};
  await api.save({kind:"workflow",value:workflow});
  await assert.rejects(api.assign({fixture:true,label:"Test",id:"a",task:"t",worktree:"w",workflow:{id:"test",revision:1}}),/Bot enrollment/);
  assert.deepEqual((await api.read()).sessions,[]);
});

test("a saved preset updates every linked role in one write and keeps earlier snapshots", async () => {
  let persisted, writes = 0;
  const storage = {
    get: () => structuredClone(persisted),
    set: (_, v) => { persisted = structuredClone(v); writes++; }
  };
  const controller = () => createSessionRouting({ storage, configurationOnly: true });
  const api = controller();
  const seed = (await api.read()).config.routes.find(r => r.id === "deep-reasoning");
  const ref = {route:seed.id};
  await api.save({kind:"workflow", value:{id:"both",label:"Both",mode:"leader_worker",workers:1,leader:ref,worker:ref}});
  await api.save({kind:"workflow", value:{id:"retired",label:"Retired",mode:"single",single:ref}});
  await api.archive({kind:"workflow",id:"retired",revision:1});
  const original = structuredClone(persisted);
  const changed = structuredClone(seed);
  changed.instructions = "Use the checkpoint.";
  changed.candidates[1].enabled = false;
  const beforeSave = writes;
  await api.save({kind:"route",value:changed,previous:1});
  assert.equal(writes, beforeSave + 1);
  const updated = structuredClone(persisted);
  const versions = (state, id) => state.config.workflows.filter(w => w.id === id);
  assert.deepEqual(versions(updated,"both").map(w => [w.revision,w.leader.revision,w.worker.revision]), [[1,1,1],[2,2,2]]);
  assert.equal(versions(updated,"single-deep").at(-1).single.revision,2);
  assert.equal(versions(updated,"software-delivery").at(-1).worker.revision,1);
  assert.deepEqual(versions(updated,"retired"),versions(original,"retired"));
  assert.deepEqual(updated.config.workflows.slice(0,original.config.workflows.length),original.config.workflows);
  assert.equal(updated.config.routes.at(-1).instructions,changed.instructions);
  assert.equal(updated.config.routes.at(-1).candidates[1].enabled,false);
  await assert.rejects(api.save({kind:"route",value:changed,previous:1}),/Configuration changed/);
  assert.deepEqual(persisted,updated);

  // The earlier install saved the new preset but left workflow references behind.
  persisted.config.workflows = original.config.workflows;
  const beforeRepair = writes;
  const restarted = controller();
  const repaired = await restarted.read();
  assert.deepEqual(repaired.config,updated.config);
  await controller().read();
  assert.equal(writes,beforeRepair + 1);
  assert.deepEqual(persisted.sessions,original.sessions);
  assert.deepEqual(persisted.journal,original.journal);

  // Older panels may still send the revision they displayed before the edit.
  await restarted.save({kind:"workflow",value:{id:"old-client",label:"Old client",mode:"single",single:{...ref,revision:1}}});
  assert.equal(versions(persisted,"old-client")[0].single.revision,2);
});

test("enrollment review returns only the item's exact dispatched local worker", async () => {
  const calls=[];
  const read=async args=>{
    calls.push(args[1]);
    if(args[1]==="item")return {result:{item:{number:41,owner:{botId:"bot"},links:["ctx_1","ctx_2","ctx_3"].map(ref=>({kind:"dispatch",ref}))}}};
    const ref=args[3];
    return {result:{dispatch:{id:ref,hostScope:{kind:"local",hostId:"local"},runId:"run",taskId:"task",status:ref==="ctx_2"?"failed":"dispatched"},
      worker:{dispatchId:ref,worktreeId:"tree",startOptions:{resolvedWorktreeId:ref==="ctx_3"?"wrong":"tree"}}}};
  };
  assert.deepEqual(await reviewItem(41,read),{item:41,bot:"bot",candidates:[{dispatch:"ctx_1",run:"run",task:"task",worktree:"tree",checkpoint:null,launch:null,ownsTerminal:false}]});
  assert.deepEqual(calls,["item","worker-show","worker-show","worker-show"]);
});
