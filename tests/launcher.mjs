import test from "node:test";
import assert from "node:assert/strict";
import {createLauncher} from "../worker/launcher.mjs";
import {createSessionRouting} from "../worker/session-routing.mjs";
import {listBots,listItems} from "../worker/provider-read.mjs";

test("discovery exposes no execution API and session absence cannot rule out Chat",async()=>{
  const launcher=createLauncher({run:async args=>{
    assert.deepEqual(args,["agent","installed","--json"]);
    return {result:{agents:[{id:"new-ade"},{id:"terminal-only",surfaces:["terminal"]}]}};
  }});
  assert.deepEqual(Object.keys(launcher).sort(),["discoverAccounts","discoverAgents"]);
  const [unknown,declared]=await launcher.discoverAgents();
  assert.deepEqual(unknown.surfaces,["chat","terminal"]);
  assert.equal(unknown.surfaceSupport,"checked_at_launch");
  assert.deepEqual(declared.surfaces,["terminal"]);
});

test("production preset store exposes configuration and reads legacy reservations without effects",async()=>{
  const data=new Map([["delivery-control-route-v1",{mode:"armed",target:"old",receipt:{dispatch:"old"}}]]);
  const storage={get:k=>structuredClone(data.get(k)),set:(k,v)=>data.set(k,structuredClone(v))};
  const api=createSessionRouting({storage,configurationOnly:true});
  assert.deepEqual(Object.keys(api).sort(),["archive","migrate","read","save"]);
  await api.migrate();
  const state=await api.read();
  assert.equal(state.adapterKind,"supervisor");
  assert.equal(state.legacy.reservation.receipt.dispatch,"old");
  assert.equal(data.get("delivery-control-route-v1").mode,"armed");
});

test("Bot discovery scopes paginated items to the selected local owner",async()=>{
  const read=async args=>args[1]==="list" ? {result:{bots:[
    {id:"b",name:"Local Bot",specialty:"private"}, {id:"remote",name:"Remote Bot",server:{name:"Other Mac"}}
  ]}} :
    {result:{botId:"b",items:[{number:5,title:"Task",owner:{botId:"b"}},{number:9,owner:{botId:"elsewhere"}}],nextCursor:"page2"}};
  assert.deepEqual(await listBots(read),[{id:"b",name:"Local Bot"}]);
  assert.deepEqual(await listItems({bot:"b"},read),{items:[{number:5,title:"Task",status:undefined}],cursor:"page2"});
  await assert.rejects(listItems({bot:"wrong"},read));
});
