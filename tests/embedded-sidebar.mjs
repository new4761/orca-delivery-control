// Runs only in the distinct desktop profile created by embedded_sidebar.py.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
const [port, tag, out, expected] = process.argv.slice(2);
let guest;
for (let i=0; i<50 && !guest; i++) {
  const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  guest=targets.find(t=>t.type==='webview' && t.url.startsWith('orca-plugin-frame:'));
  if (!guest) await new Promise(resolve=>setTimeout(resolve,100));
}
if(!guest)throw Error('No embedded panel guest');
const socket=new WebSocket(guest.webSocketDebuggerUrl);
await new Promise(r=>socket.addEventListener('open',r,{once:true}));
let id=0;const requests=new Map();
socket.onmessage=e=>{const m=JSON.parse(e.data);if(requests.has(m.id)){requests.get(m.id)(m);requests.delete(m.id);}};
async function send(method,params={}) {
 const n=++id;const pending=new Promise(r=>requests.set(n,r));socket.send(JSON.stringify({id:n,method,params}));
 const r=await pending;if(r.error)throw Error(r.error.message);return r.result;
}
async function evaluate(fn,...args) {
 const r=await send('Runtime.evaluate',{expression:'('+fn.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});
 if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
 return r.result.value;
}
async function waitFor(fn,...args) {
 const start=Date.now();
 while(Date.now()-start<30000){
  try {if(await evaluate(fn,...args))return;}
  catch(e){if(!/execution context/i.test(e.message))throw e;}
  await new Promise(r=>setTimeout(r,180));
 }
 throw Error('Missing embedded control '+args.join(' '));
}
const btn=n=>({
 waitFor:()=>waitFor(n=>Array.from(document.querySelectorAll('button')).some(b=>(b.ariaLabel || b.textContent)===n),n),
 click:()=>evaluate(n=>{
  const b=Array.from(document.querySelectorAll('button')).find(b=>(b.ariaLabel || b.textContent)===n);
  if(!b || b.disabled) throw Error('Button unavailable: '+n); b.click();
 },n)
});
const field=(name,value)=>evaluate((n,v)=>{
 const caption=Array.from(document.querySelectorAll('label>span')).find(el=>el.textContent===n);
 const ctrl=caption?.parentElement.querySelector('input,select,textarea');
 if(!ctrl || ctrl.disabled)throw Error('Field unavailable: '+n);
 ctrl.value=v;if(ctrl.value!==v)throw Error('Unsupported native selection');
 ctrl.dispatchEvent(new Event(ctrl.tagName==='SELECT'?'change':'input',{bubbles:true}));
},name,value);
const textWait=n=>waitFor(n=>document.body.textContent.includes(n),n);
const shot=async (name, width=420, theme)=>{
 assert.ok(await evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 // Capture via Orca's native sidebar screenshot facility at the displayed tab.
 const value=JSON.parse(execFileSync(process.env.ORCA_CLI_COMMAND,['plugin','shot','local.delivery-control','--panel','delivery-control','--width',String(width),...(theme ? ['--theme',theme] : []),'--out',out+'/'+tag+'-'+name+'.png','--environment','local','--json']));
 assert.equal(value.result.errors.length,0); assert.equal(value.result.settled,true);
 if (theme) {
  assert.equal(value.result.theme,theme,value.result.themeReason);
  assert.equal(value.result.width,width);
 }
};
// Exercise the live WebView at sidebar sizes without resizing the owner's window.
async function checkLayouts(screen) {
 const original = await evaluate(() => ({width: innerWidth, height: innerHeight}));
 try {
  for (const width of [349, 360, 420, 500]) {
   await send('Emulation.setDeviceMetricsOverride', {width, height:802, deviceScaleFactor:1, mobile:false});
   await waitFor(w => innerWidth === w, width);
   assert.ok(await evaluate(()=>document.documentElement.scrollWidth<=innerWidth),screen+' overflow at '+width);
   for (const theme of ['light', 'dark']) {
    await shot(screen+'-'+width+'-'+theme, width, theme);
   }
  }
 } finally {
  await send('Emulation.clearDeviceMetricsOverride');
  await waitFor(width => innerWidth === width, original.width);
 }
}
async function checkEditorFocus() {
 await evaluate(()=>document.querySelector('.dc-tabs button').focus());
 const visited=new Set();
 for(let index=0;index<60;index++){
  for(const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  const focus=await evaluate(()=>{
   const control=document.activeElement;
   if(!control.closest('main'))return null;
   const box=control.getBoundingClientRect();
   const top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
   return {visible:control.contains(top),name:control.tagName==='TEXTAREA' ? 'TEXTAREA' : control.getAttribute('aria-label') || control.textContent || control.tagName};
  });
  if(!focus)continue;
  assert.ok(focus.visible,'Keyboard focus obscured: '+focus.name);
  visited.add(focus.name);
  if(focus.name==='Save preset')break;
 }
 for(const name of ['Move chain stage 2 up','TEXTAREA','Check readiness','Save preset'])assert.ok(visited.has(name),name);
}
try {
 await btn('View Meta details').waitFor();await textWait('Supervisor connected');
 const report=await evaluate(()=>window.orca.plugin.request('supervisor.read',null,{timeoutMs:12000}));
 assert.equal(report.build,expected);
 assert.equal(report.status,'not_enrolled');
 assert.equal(report.tasks.length,0);
 console.log('Embedded desktop',report.version,report.build,report.status,tag==='after'?'normal install':'baseline development load');
 console.log('Native guest width',await evaluate(()=>innerWidth));
 await shot('providers');
 if(tag==='after'){
  await checkLayouts('providers');
  await evaluate(()=>{
   const field=document.querySelector('[aria-label="Search providers"]');
   field.value='codex'; field.dispatchEvent(new Event('input'));
  });
  await btn('View OpenAI details').waitFor();
  assert.equal(await evaluate(()=>!!document.querySelector('[aria-label="View Meta details"]')),false);
  await evaluate(()=>{
   const field=document.querySelector('[aria-label="Search providers"]');
   field.value=''; field.dispatchEvent(new Event('input'));
  });
  await btn('Workflows').click();await btn('New workflow').waitFor();await shot('workflows');await checkLayouts('workflows');
  await btn('Providers').click();await btn('View Meta details').waitFor();
  await textWait('Legacy data');
  await evaluate(()=>[...document.querySelectorAll('summary')].find(s=>s.textContent==='Legacy data').scrollIntoView({block:'center'}));
  await shot('provider-tools');
  await btn('View Meta details').click();await textWait('muse-wonder-1.0');await shot('detail');
  await textWait('Launch surfaces');
  await btn('Presets').click();await shot('presets');await checkLayouts('presets');await btn('Role workflows').click();await btn('New workflow').click();
  assert.equal(await evaluate(()=>document.querySelector('#workflow-mode-single')?.checked),true);
  await shot('single-agent');
  await evaluate(()=>document.querySelector('#workflow-mode-leader_worker').click());
  await textWait('Worker routing preset');await btn('Cancel').click();await btn('‹ Presets').click();
  await btn('New preset').click();await field('Name','Sidebar check');
  await btn('Edit stage 1').click();await field('Agent development environment','muse');await field('Native model','muse-wonder-1.0');await field('Reasoning effort','high');
  await field('Launch surface','chat');await field('Launch surface','');await btn('Done').click();
  await btn('Add fallback').click();await field('Agent development environment','codex');await field('Native model','gpt-6.1-terra');await field('Reasoning effort','high');
  await btn('Move stage 2 up').click();await btn('Done').click();await field('Dedicated instructions','Retain the saved checkpoint.');
  await shot('chain');await checkLayouts('chain');await checkEditorFocus();await btn('Check readiness').click();await waitFor(()=>document.activeElement?.matches('.readiness-results'));await btn('Save preset').click();
  await btn('Edit Sidebar check').waitFor();await btn('Role workflows').click();
  await btn('New workflow').click();await field('Name','Sidebar workflow');
  await field('Single agent routing preset','sidebar-check');await btn('Save workflow').click();
  await btn('Edit Sidebar workflow').waitFor();await btn('‹ Presets').click();
  await btn('Edit Sidebar check').click();await btn('Use primary only').click();
  const switchState=()=>evaluate(()=>[...document.querySelectorAll('[role="switch"]')].map(s=>s.getAttribute('aria-checked')));
  assert.deepEqual(await switchState(),['true','false']);
  await btn('Primary stage enabled').click();
  assert.equal(await evaluate(()=>[...document.querySelectorAll('button')].find(b=>b.textContent==='Save preset').disabled),true);
  await textWait('Turn on at least one stage');
  await btn('Primary stage enabled').click();
  await btn('Fallback 1 stage enabled').click();assert.deepEqual(await switchState(),['true','true']);
  await btn('Use primary only').click();await shot('primary-only');
  await btn('Save preset').click();await btn('Edit Sidebar check').waitFor();await btn('Edit Sidebar check').click();
  assert.deepEqual(await switchState(),['true','false']);
  const revisions=await evaluate(async()=>{
    const {result}=await window.orca.plugin.request('sessions.read',null,{timeoutMs:10000});
    return result.config.routes.filter(r=>r.label==='Sidebar check').map(r=>[r.revision,r.candidates.map(s=>s.enabled)]);
  });
  assert.deepEqual(revisions,[[1,[true,true]],[2,[true,false]]]);
  await btn('Presets').click();await btn('Role workflows').click();await btn('Edit Sidebar workflow').click();
  const snapshot=await evaluate(async()=>{
    const picker=document.querySelector('#single-route');
    const {result}=await window.orca.plugin.request('sessions.read',null,{timeoutMs:10000});
    return {options:[...picker.options].filter(o=>o.value==='sidebar-check').map(o=>o.textContent),
      selected:picker.value, chain:picker.closest('fieldset').querySelector('ol').textContent,
      workflows:result.config.workflows.filter(w=>w.label==='Sidebar workflow').map(w=>[w.revision,w.single.revision])};
  });
  assert.deepEqual(snapshot.options,['Sidebar check']); assert.equal(snapshot.selected,'sidebar-check');
  assert.match(snapshot.chain,/gpt-6.1-terra/); assert.doesNotMatch(snapshot.chain,/muse-wonder/);
  assert.deepEqual(snapshot.workflows,[[1,1],[2,2]]);
  await shot('synced-workflow');console.log('Saved preset once. Linked workflow auto-updated.',JSON.stringify(snapshot));
  await btn('Workers').click();await textWait('No enrolled workers');await shot('workers');await checkLayouts('workers');await btn('Review enrollment').click();await textWait('Search bot');
  console.log('Embedded provider details, single/team workflow navigation, native model/effort/Chat, per-stage switches, all-off guard, primary-only revision readback and worker catalogue passed.');
 }
} finally {socket.close();}
