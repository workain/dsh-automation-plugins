import test from 'node:test'
import assert from 'node:assert/strict'
import {uiCatalog} from '../ui-catalog.js'
const signal=()=>new AbortController().signal
const job=(id='j')=>({id,title:'Monitor',ownerSessionId:'owner',workspaceId:'w',workspaceCreatedAt:'v1',revision:2,active:true,nextAt:1234,executor:{kind:'new_once',provider:'openai-codex',model:'gpt-6-luna'},report:{sessionId:'manager'},reusedSessionId:'worker',instruction:'private instructions never needed by ambient UI'})
test('owner UI catalog includes owner/report/actual executor and no execution or private instructions',()=>{
 const j=job();const result=uiCatalog({jobs:new Map([['j',j]]),runs:new Map([['a',{jobId:'j',startedAt:1,executorSessionId:'old'}],['b',{jobId:'j',startedAt:2,executorSessionId:'latest'}]]),authority:{workspace(owner,expected){assert.equal(owner,'owner');assert.equal(expected,j)}}},signal());
 assert.deepEqual(result.items[0].sessionIds,['owner','manager','worker','latest']);
 assert.equal(result.items[0].model,'gpt-6-luna');assert.equal(result.items[0].active,true);
 assert.equal('instruction'in result.items[0],false);assert.equal(result.items[0].status,'active');
})
test('deleted, archived or revoked owners do not contribute clocks',()=>{
 const deleted={...job('deleted'),deleted:true},revoked=job('revoked'),paused={...job('paused'),active:false};
 const result=uiCatalog({jobs:new Map([['deleted',deleted],['revoked',revoked],['paused',paused]]),runs:new Map(),authority:{workspace(id,j){if(j.id==='revoked')throw Error('access denied')}}},signal());
 assert.deepEqual(result.items.map(x=>[x.id,x.active,x.status]),[['paused',false,'paused']]);
})
test('running paused task remains visibly running without enabling recurrence',()=>{
 const j={...job(),active:false,activeRunId:'r',executor:{kind:'existing',sessionId:'shared'}};
 const result=uiCatalog({jobs:new Map([['j',j]]),runs:new Map(),authority:{workspace(){}}},signal());
 assert.equal(result.items[0].status,'running');assert.equal(result.items[0].active,false);assert.ok(result.items[0].sessionIds.includes('shared'));
})
test('cancelled summary read does not return stale clocks',()=>{
 const ac=new AbortController();ac.abort();assert.throws(()=>uiCatalog({jobs:new Map(),runs:new Map(),authority:{}},ac.signal));
})
