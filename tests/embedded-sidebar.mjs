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
const shot=async name=>{
 assert.ok(await evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 // Capture via Orca's native sidebar screenshot facility at the displayed tab.
 const value=JSON.parse(execFileSync(process.env.ORCA_CLI_COMMAND,['plugin','shot','local.delivery-control','--panel','delivery-control','--width','420','--out',out+'/'+tag+'-'+name+'.png','--environment','local','--json']));
 assert.equal(value.result.errors.length,0); assert.equal(value.result.settled,true);
};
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
  await btn('View Meta details').click();await textWait('muse-wonder-1.0');await shot('detail');
  await btn('Presets').click();await btn('New preset').click();await field('Name','Sidebar check');
  await btn('Edit stage 1').click();await field('Agent development environment','muse');await field('Native model','muse-wonder-1.0');await field('Reasoning effort','high');
  await field('Launch surface','chat');await field('Launch surface','');await btn('Done').click();
  await btn('Add fallback').click();await field('Agent development environment','codex');await field('Native model','gpt-6.1-terra');await field('Reasoning effort','high');
  await btn('Move stage 2 up').click();await btn('Done').click();await field('Dedicated instructions','Retain the saved checkpoint.');
  await shot('chain');await btn('Save revision').click();await btn('Edit Sidebar check').waitFor();
  await btn('Workers').click();await textWait('No enrolled workers');await shot('workers');await btn('Review enrollment').click();await textWait('Search bot');
  console.log('Embedded provider detail, native model/effort/Chat, stage reorder, revision save and worker catalogue passed.');
 }
} finally {socket.close();}
