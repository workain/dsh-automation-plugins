import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync}from'node:fs'
import {Script}from'node:vm'
import {FAILING} from '../interruptions.js'
const source=readFileSync(new URL('../client.js',import.meta.url),'utf8')
const body=source.slice(source.indexOf('function createAmbient('),source.indexOf('    const styles ='))
// Evaluate only the pure read-only store, never React, a DOM or renderer.
const createAmbient=new Script('('+body+')').runInNewContext({message:e=>e?.message??String(e)})
const flush=()=>new Promise(resolve=>setImmediate(resolve))
function deferred(){let resolve;return{promise:new Promise(r=>{resolve=r}),resolve:v=>resolve(v)}}
function fixture(read=async()=>({items:[]})){
 const events=new Map(),bridgeListeners=new Set();let calls=0,nativeCalls=0,closed=0;
 let state={ready:true,version:0},native={ok:true,value:[]};
 const ctx={get:()=>({catalog:async()=>{nativeCalls++;return native}}),remote:{$on:(name,fn)=>{events.set(name,fn);return()=>{events.delete(name);closed++}}},on:(name,fn)=>{events.set(name,fn);return()=>{events.delete(name);closed++}}};
 const bridge={getSnapshot:()=>state,subscribe:fn=>{bridgeListeners.add(fn);return()=>{bridgeListeners.delete(fn);closed++}},read:async op=>{assert.equal(op,'catalog');calls++;return read(calls)}};
 const store=createAmbient(ctx,bridge);
 return{store,events,bridge,set native(v){native=v},get calls(){return calls},get nativeCalls(){return nativeCalls},get closed(){return closed},version(){state={...state,version:state.version+1};bridgeListeners.forEach(fn=>fn())}}
}
test('one shared catalog serves many row subscribers with no per-row queries',async()=>{
 const f=fixture();const off=f.store.start(),subscriptions=Array.from({length:30},()=>f.store.subscribe(()=>{}));await flush();
 assert.equal(f.calls,1);assert.equal(f.nativeCalls,1);assert.equal(f.store.getSnapshot().loading,false);
 subscriptions.forEach(fn=>fn());off();assert.equal(f.closed,3);
})
test('invalidations coalesce and older in-flight result never publishes',async()=>{
 const gate=deferred(),f=fixture(n=>n===1?gate.promise:Promise.resolve({items:[{id:'fresh'}]}));
 const seen=[];f.store.subscribe(()=>seen.push(JSON.stringify(f.store.getSnapshot().items)));const off=f.store.start();
 for(let i=0;i<20;i++)f.events.get('schedule/changed')();assert.equal(f.calls,1);
 gate.resolve({items:[{id:'stale'}]});await flush();
 assert.equal(f.calls,2);assert.equal(JSON.stringify(f.store.getSnapshot().items),'[{"id":"fresh"}]');assert.ok(!seen.some(x=>x.includes('stale')));off();
})
test('native failure remains unknown, not an empty catalog',async()=>{
 const f=fixture(async()=>({items:[{id:'extended'}]}));f.native={ok:false,error:{code:'gateway/definition-unavailable'}};
 const off=f.store.start();await flush();assert.equal(f.store.getSnapshot().native,null);assert.equal(f.store.getSnapshot().items.length,1);off();
})
test('reset and disposal fence previous connection results',async()=>{
 const gate=deferred(),f=fixture(()=>gate.promise);let changed=0;f.store.subscribe(()=>changed++);const off=f.store.start();
 f.events.get('connection/reset')();off();const count=changed;gate.resolve({items:[{id:'wrong-connection'}]});await flush();assert.equal(changed,count);
})
test('ambient surfaces stay distinct and reuse actual editor without automatic writes',()=>{
 assert.match(source,/name: 'conversation.session.header.utilities'/);assert.match(source,/name: 'sidebar.session.row.leading'/);assert.match(source,/name: 'sidebar.session.row.hover'/);
 assert.match(source,/state.native === null \|\| state.native.some/);assert.match(source,/E\(Page, \{ key: pageOwner, bridge, locale, initialOwner: pageOwner \}\)/);
 assert.match(source,/locked \? b.receipt.request.ownerSessionId : owner/);assert.match(source,/node.showModal\(\)/);assert.match(source,/onError\(message\(err\)\); onClose\(\)/);
 const ambient=source.slice(source.indexOf('function createAmbient('),source.indexOf('    const styles ='));assert.doesNotMatch(ambient,/bridge\.write|setTimeout|setInterval|fetch\(/);
})
test('a refusal that wrote nothing frees the page; on a repeated request it proves nothing',async()=>{
 const code=source.slice(source.indexOf('const REFUSALS ='),source.indexOf('    // One ambient source per plugin mount')),answers=[];
 const createBridge=new Script(code+';createBridge').runInNewContext({message:e=>e?.message??String(e),contribution:{},crypto:{randomUUID:()=>'op'}});
 const bridge=createBridge({remote:{$mount:async()=>()=>{}},get:()=>({invoke:async()=>answers.shift()})});await bridge.connect();
 const refused={ok:false,error:{code:'extended-schedules/request-failed',message:'Extended schedules: access-denied',details:{refused:true}}};
 answers.push(refused);await bridge.write('run','s',{id:'j'});
 assert.equal(bridge.getSnapshot().receipt.error,'denied');assert.equal(bridge.getSnapshot().receipt.locked,false);
 const taken={ok:false,error:{code:'extended-schedules/request-failed',message:'Extended schedules: session-busy-with-another-task',details:{refused:true}}};
 answers.push(taken);await bridge.write('run','s',{id:'j'});
 assert.equal(bridge.getSnapshot().receipt.error,'sessionBusy');assert.equal(bridge.getSnapshot().receipt.locked,false);
 answers.push({ok:false,error:{message:'network lost'}},taken);await bridge.write('run','s',{id:'j'});await bridge.receipt();assert.equal(bridge.getSnapshot().receipt.locked,true);bridge.abandon();
 // A resumed job whose report session is archived, and a reason that the page does not know.
 for(const [text,error]of [['Extended schedules: session-archived','sessionGone'],['Recurrence has no future occurrence','Recurrence has no future occurrence']]) {
  answers.push({ok:false,error:{message:text,details:{refused:true}}});await bridge.write('edit','s',{id:'j'});
  const {receipt}=bridge.getSnapshot();assert.equal(receipt.error,error);assert.equal(receipt.locked,false);assert.equal(receipt.refused,true);
 }
 answers.push({ok:false,error:{message:'Extended schedules: session-archived',details:{}}});await bridge.write('edit','s',{id:'j'});assert.equal(bridge.getSnapshot().receipt.locked,true,'the Host does not say that nothing was written');bridge.abandon();
 answers.push({ok:false,error:{message:'network lost'}},refused);await bridge.write('run','s',{id:'j'});assert.equal(bridge.getSnapshot().receipt.locked,true);
 await bridge.receipt();assert.equal(bridge.getSnapshot().receipt.locked,true);
})
test('an interruption is worded in the reader\'s language, any other issue as the Host wrote it',()=>{
 const dictionary=language=>new Script('({'+source.match(new RegExp(`const ${language} = \\{([\\s\\S]*?)\\n    \\};`))[1]+'})').runInNewContext({});
 const code=source.slice(source.indexOf('function refused('),source.indexOf('    function AmbientTasks('));
 for(const [language,pattern]of [['en',/^Paused, because/],['ru',/^Приостановлена: Host/]]) {
  const words=dictionary(language),issue=new Script('(()=>{'+code+'\nreturn issue})()').runInNewContext({en:dictionary('en')}),t=key=>words[key];
  assert.match(issue({lastIssue:'x',interruption:{kind:'paused',runId:'run-1',startedAt:0}},t),pattern);
  for(const kind of ['continues','off','older'])assert.match(issue({interruption:{kind,runId:'run-1',startedAt:0}},t),/run-1/);
   assert.equal(issue({lastIssue:FAILING},t),words.startsFailed);
  for(const refusal of ['setter-unknown','setter-gone','role-unknown','no-right','session-gone','unchecked'])assert.match(issue({lastIssue:'Refused: x',refusal},t),language==='ru'?/^Отклонено: [\s\S]*\.$/:/^Refused: [\s\S]*\.$/);
  assert.equal(issue({lastIssue:'other',refusal:'to-string'},t),'other');
  assert.equal(issue({lastIssue:'other'},t),'other');assert.equal(issue({interruption:{kind:'constructor'},lastIssue:'other'},t),'other');assert.equal(issue({},t),null);
 }
})
test('"use exact owner ID" with the owner that is already chosen loads the list again',()=>{
 const code=source.slice(source.indexOf('const changeOwner = value =>'),source.indexOf('      const mutate = async')),calls=[];
 const set=name=>value=>calls.push([name,value]),names=['setOwner','setOwnerDraft','setOffset','setPage','setDetail','setHistory','setForm','setEditing','setConfirmation','setError'];
 const change=new Script(code.replace('const changeOwner =','changeOwner =')+';changeOwner').runInNewContext({changeOwner:undefined,busy:false,owner:'same',generation:{current:0},refresh:()=>calls.push(['refresh']),...Object.fromEntries(names.map(name=>[name,set(name)]))});
 change('same');assert.deepEqual(calls,[['setOwnerDraft','same'],['refresh']]);
 calls.length=0;change('other');assert.ok(calls.some(([name,value])=>name==='setOwner'&&value==='other'));assert.ok(!calls.some(([name])=>name==='refresh'),'the changed owner loads it');
})
