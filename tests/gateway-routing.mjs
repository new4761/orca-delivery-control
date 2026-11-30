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
