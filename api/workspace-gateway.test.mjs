import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openWorkspaceGateway} from './workspace-gateway.mjs';
const G='workspace.get', F='workspace.freeze';
const get=(workspaceId='a')=>({version:1,kind:G,workspaceId});
const freeze=(workspaceId='a',requestId='r1',expectedEpoch=7)=>({version:1,kind:F,workspaceId,requestId,expectedEpoch});
const denial={ok:false,reason:'denied'};
const invalid={ok:false,reason:'invalid_request'};
const conflict={ok:false,reason:'conflict'};
const ctxA=Object.freeze({}),ctxB=Object.freeze({}),viewer=Object.freeze({});
function who(tenant,workspaceId,kind=[G,F]){
 return {id:'operator',tenant,grants:kind.map(kind=>({kind,workspaceId}))};
}
function setup(t,initialEpoch=7){
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-api-'));const path=join(dir,'db');
 const grants=new Map([[ctxA,who('red','a')],[ctxB,who('blue','b')],[viewer,who('red','a',[G])]]);
 const cfg={initial:{workspaces:{
  a:{tenant:'red',active:true,epoch:initialEpoch,owner:'host-a',secretRef:'fixture-only'},
  b:{tenant:'blue',active:true,epoch:7,owner:'host-b'},
  c:{tenant:'red',active:true,epoch:7}
 }},verifyPrincipal:async c=>grants.get(c)};
 const instances=new Set();
 const reopen=()=>{const api=openWorkspaceGateway(path,cfg);instances.add(api);return api};
 const close=api=>{instances.delete(api);api.close()};
 t.after(()=>{for(const api of instances)api.close();rmSync(dir,{recursive:true,force:true})});
 const counts=()=>{const db=new DatabaseSync(path,{readOnly:true});try{
  return ['operations','outbox'].map(name=>db.prepare('SELECT count(*) n FROM '+name).get().n);
 }finally{db.close()}};
 const outboxKinds=()=>{const db=new DatabaseSync(path,{readOnly:true});try{
  return db.prepare('SELECT kind FROM outbox ORDER BY revision').all().map(row=>row.kind);
 }finally{db.close()}};
 const durableRows=()=>{const db=new DatabaseSync(path,{readOnly:true});try{
  return ['control_state','operations','outbox'].map(name=>db.prepare(
   'SELECT * FROM '+name+' ORDER BY '+(name==='control_state'?'id':'revision')).all());
 }finally{db.close()}};
 return {api:reopen(),reopen,close,counts,grants,outboxKinds,durableRows};
}
test('requires a verifier; does not infer identity from public fields',async t=>{
 assert.throws(()=>openWorkspaceGateway(':memory:'),/trusted_principal_verifier_required/);
 const {api,counts}=setup(t);
 assert.deepEqual(await api.handle({id:'operator',tenant:'red'},get()),denial);
 assert.deepEqual(await api.handle(ctxA,{...freeze(),tenant:'red'}),invalid);
 assert.deepEqual(await api.handle(ctxA,{...freeze(),version:2}),invalid);
 assert.deepEqual(await api.handle(ctxA,{get kind(){throw Error('bad input')}}),invalid);
 assert.deepEqual(counts(),[0,0]);
});
test('reads project only allowed fields, denying cross-tenant and unassigned resources',async t=>{
 const {api}=setup(t);
 assert.deepEqual(await api.handle(viewer,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
 for(const id of ['b','c','missing','constructor'])
  assert.deepEqual(await api.handle(ctxA,get(id)),denial);
});
test('even a grant does not override resource tenant or privilege',async t=>{
 const {api,counts,grants}=setup(t);
 grants.set(ctxA,who('red','b'));
 assert.deepEqual(await api.handle(ctxA,get('b')),denial);
 assert.deepEqual(await api.handle(ctxA,freeze('b')),denial);
 assert.deepEqual(await api.handle(viewer,freeze()),denial);
 assert.deepEqual(counts(),[0,0]);
});
test('one freeze persists and replays after reopen without duplicate outbox',async t=>{
 const {api,close,reopen,counts}=setup(t);
 const changed={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await api.handle(ctxA,freeze()),{ok:true,replayed:false,workspace:changed});
 close(api);const next=reopen();
 assert.deepEqual(await next.handle(ctxA,freeze()),{ok:true,replayed:true,workspace:changed});
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:changed});
 assert.deepEqual(counts(),[1,1]);
});
test('same request ID is independent per tenant without exposing global revision',async t=>{
 const {api,counts}=setup(t);
 const red=await api.handle(ctxA,freeze());
 const blue=await api.handle(ctxB,freeze('b'));
 assert.deepEqual(red,{ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
 assert.deepEqual(blue,{ok:true,replayed:false,workspace:{workspaceId:'b',epoch:8,active:false}});
 assert.deepEqual(counts(),[2,2]);
});
test('same-tenant actors have separate replay namespaces; one actor cannot retarget an ID',async t=>{
 const {api,counts,grants,close,reopen}=setup(t);
 const other=Object.freeze({});
 grants.set(ctxA,{...who('red','a'),grants:[...who('red','a').grants,...who('red','c').grants]});
 grants.set(other,{...who('red','c'),id:'other-operator'});
 const a={workspaceId:'a',epoch:8,active:false};
 const c={workspaceId:'c',epoch:8,active:false};
 assert.deepEqual(await api.handle(ctxA,freeze()),{ok:true,replayed:false,workspace:a});
 assert.deepEqual(await api.handle(ctxA,freeze('c')),conflict);
 assert.deepEqual(await api.handle(ctxA,get('c')),{ok:true,workspace:{workspaceId:'c',epoch:7,active:true}});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(other,freeze('c')),{ok:true,replayed:false,workspace:c});
 assert.deepEqual(counts(),[2,2]);
 close(api);const next=reopen();
 assert.deepEqual(await next.handle(ctxA,freeze()),{ok:true,replayed:true,workspace:a});
 assert.deepEqual(await next.handle(other,freeze('c')),{ok:true,replayed:true,workspace:c});
 assert.deepEqual(await next.handle(ctxA,freeze('c')),conflict);
 assert.deepEqual(await next.handle(other,freeze()),denial);
 assert.deepEqual(counts(),[2,2]);
});
test('pending identity verification cannot retarget a captured request',async t=>{
 const {api,counts,grants}=setup(t);
 const principal={...who('red','a'),grants:[...who('red','a').grants,...who('red','c').grants]};
 let release;
 grants.set(ctxA,new Promise(resolve=>{release=resolve}));
 const request=freeze();
 const pending=api.handle(ctxA,request);
 request.workspaceId='c';request.requestId='changed';request.expectedEpoch=6;
 release(principal);
 const changed={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await pending,{ok:true,replayed:false,workspace:changed});
 assert.deepEqual(await api.handle(ctxA,freeze()),{ok:true,replayed:true,workspace:changed});
 assert.deepEqual(await api.handle(ctxA,get('c')),{ok:true,workspace:{workspaceId:'c',epoch:7,active:true}});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(ctxA,freeze('c','changed')),{ok:true,replayed:false,workspace:{workspaceId:'c',epoch:8,active:false}});
 assert.deepEqual(counts(),[2,2]);
});
test('stale commands, altered retries and revoked replay do not mutate state',async t=>{
 const {api,counts,grants}=setup(t);
 assert.deepEqual(await api.handle(ctxA,freeze('a','r0',6)),conflict);
 assert.deepEqual(counts(),[0,0]);
 assert.equal((await api.handle(ctxA,freeze())).ok,true);
 assert.deepEqual(await api.handle(ctxA,freeze('a','r1',8)),conflict);
 grants.set(ctxA,who('red','a',[G]));
 assert.deepEqual(await api.handle(ctxA,freeze()),denial);
 assert.deepEqual(counts(),[1,1]);
});
test('verifier failure and invalid grants fail closed without creating effects',async t=>{
 const {api,counts,grants}=setup(t);
 grants.set(ctxA,{get id(){throw Error('identity failure')}});
 assert.deepEqual(await api.handle(ctxA,freeze()),denial);
 grants.set(ctxA,{id:'operator',tenant:'red',grants:null});
 assert.deepEqual(await api.handle(ctxA,freeze()),denial);
 assert.deepEqual(counts(),[0,0]);
});

test('workspace list is ordered, scoped to current read grants and not a write',async t=>{
 const {api,counts,grants}=setup(t);
 const list={version:1,kind:'workspace.list'};
 const a={workspaceId:'a',epoch:7,active:true},c={workspaceId:'c',epoch:7,active:true};
 grants.set(ctxA,{id:'operator',tenant:'red',grants:[
  {kind:G,workspaceId:'c'},{kind:G,workspaceId:'b'},{kind:G,workspaceId:'a'},
  {kind:G,workspaceId:'a'},{kind:G,workspaceId:'missing'},{kind:G,workspaceId:'constructor'},
 ]});
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[a,c]});
 assert.deepEqual(await api.handle(ctxB,list),{ok:true,workspaces:[{workspaceId:'b',epoch:7,active:true}]});
 grants.set(ctxA,who('red','c',[F]));
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[]});
 assert.deepEqual(await api.handle({},list),denial);
 assert.deepEqual(counts(),[0,0]);
});
test('workspace list rejects extra input and refuses oversized grant sets',async t=>{
 const {api,counts,grants}=setup(t);
 const list={version:1,kind:'workspace.list'};
 assert.deepEqual(await api.handle(ctxA,{...list,tenant:'blue'}),invalid);
 assert.deepEqual(await api.handle(ctxA,{...list,workspaceId:'a'}),invalid);
 assert.deepEqual(await api.handle(ctxA,{...list,version:2}),invalid);
 assert.deepEqual(await api.handle(ctxA,{...list,[Symbol()]:true}),invalid);
 const scoped={kind:G,workspaceId:'a'};
 grants.set(ctxA,{id:'operator',tenant:'red',grants:Array(256).fill(scoped)});
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[{workspaceId:'a',epoch:7,active:true}]});
 grants.get(ctxA).grants.push(scoped);
 assert.deepEqual(await api.handle(ctxA,list),denial);
 assert.deepEqual(counts(),[0,0]);
});

test('all command envelopes require exact own data fields without invoking accessors or proxies',async t=>{
 const {api,counts}=setup(t);
 let reads=0;
 const trap=()=>{reads++;throw Error('unexpected trap')};
 const list={version:1,kind:'workspace.list'};
 const malformed=[
  Object.defineProperty(freeze(),'expectedEpoch',{enumerable:true,get(){reads++;return 7}}),
  Object.defineProperty(get(),'note',{value:'hidden'}),
  {...get(),[Symbol('extra')]:true},
  Object.defineProperty({...list},'kind',{enumerable:true,get(){reads++;return list.kind}}),
  Object.defineProperty({...list},'version',{enumerable:false,value:1}),
  new Proxy(list,{getPrototypeOf:trap,ownKeys:trap,get:trap,getOwnPropertyDescriptor:trap})
 ];
 for(const input of malformed)assert.deepEqual(await api.handle(ctxA,input),invalid);
 assert.equal(reads,0);
 assert.deepEqual(counts(),[0,0]);
});
test('all commands refuse malformed, sparse or excessive verifier grants as a whole',async t=>{
 const {api,grants,counts}=setup(t);
 const valid=who('red','a'),read=valid.grants[0],list={version:1,kind:'workspace.list'};
 let reads=0;
 const trap=()=>{reads++;throw Error('unexpected trap')};
 const computed={kind:G,get workspaceId(){reads++;return 'a'}};
 const oversized=Array(257).fill(read);
 const principals=[
  {...valid,grants:oversized},
  {...valid,grants:[read,,read]},
  {...valid,grants:[read,{kind:'unknown',workspaceId:'a'}]},
  {...valid,grants:[read,computed]},
  {...valid,grants:new Proxy(valid.grants,{get:trap,getOwnPropertyDescriptor:trap})},
  {...valid,grants:[new Proxy(read,{getPrototypeOf:trap})]},
  new Proxy(valid,{getPrototypeOf:trap}),
  Object.defineProperty({...valid},'tenant',{enumerable:true,get(){reads++;return 'red'}})
 ];
 for(const principal of principals){
  grants.set(ctxA,principal);
  for(const request of [get(),freeze(),list])assert.deepEqual(await api.handle(ctxA,request),denial);
 }
 assert.equal(reads,0);
 assert.deepEqual(counts(),[0,0]);
 grants.set(ctxA,{...valid,grants:[...valid.grants,...Array(254).fill(read)]});
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[{workspaceId:'a',epoch:7,active:true}]});
 assert.equal((await api.handle(ctxA,get())).ok,true);
 assert.equal((await api.handle(ctxA,freeze())).ok,true);
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[{workspaceId:'a',epoch:8,active:false}]});
 assert.deepEqual(counts(),[1,1]);
});

test('thaw requires its own grant, current epoch and inactive desired state',async t=>{
 const {api,counts,grants}=setup(t);
 const thaw=(workspaceId='a',requestId='thaw-a',expectedEpoch=8)=>({...freeze(workspaceId,requestId,expectedEpoch),kind:'workspace.thaw'});
 assert.deepEqual(await api.handle(ctxA,thaw()),denial);
 assert.deepEqual(await api.handle(ctxA,freeze()),{ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
 grants.set(ctxB,who('blue','a',['workspace.thaw']));
 assert.deepEqual(await api.handle(ctxB,thaw()),denial);
 grants.set(ctxA,who('red','a',['workspace.thaw']));
 assert.deepEqual(await api.handle(ctxA,get()),denial);
 assert.deepEqual(await api.handle(ctxA,{version:1,kind:'workspace.list'}),{ok:true,workspaces:[]});
 assert.deepEqual(await api.handle(ctxA,freeze()),denial);
 assert.deepEqual(await api.handle(ctxA,thaw('a','stale',7)),conflict);
 assert.deepEqual(await api.handle(ctxA,{...thaw(),expectedEpoch:-1}),invalid);
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(ctxA,thaw()),{ok:true,replayed:false,workspace:{workspaceId:'a',epoch:9,active:true}});
 assert.deepEqual(await api.handle(ctxA,thaw('a','already-active',9)),conflict);
 assert.deepEqual(counts(),[2,2]);
});
test('thaw survives restart and replays only with its current grant',async t=>{
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t);
 grants.set(ctxA,who('red','a',[G,F,'workspace.thaw']));
 const thaw={...freeze('a','thaw-new',8),kind:'workspace.thaw'};
 const workspace={workspaceId:'a',epoch:9,active:true};
 assert.equal((await api.handle(ctxA,freeze())).ok,true);
 assert.deepEqual(await api.handle(ctxA,{...thaw,requestId:'r1'}),conflict);
 assert.deepEqual(await api.handle(ctxA,thaw),{ok:true,replayed:false,workspace});
 close(api);
 const next=reopen();
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace});
 assert.deepEqual(await next.handle(ctxA,thaw),{ok:true,replayed:true,workspace});
 assert.deepEqual(await next.handle(ctxA,{version:1,kind:'workspace.list'}),{ok:true,workspaces:[workspace]});
 grants.set(ctxA,who('red','a',[G,F]));
 assert.deepEqual(await next.handle(ctxA,thaw),denial);
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,'workspace.thaw']);
});

test('freeze and thaw cycles preserve old replay projections without changing current state',async t=>{
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t);
 grants.set(ctxA,who('red','a',[G,F,'workspace.thaw']));
 const thaw={...freeze('a','thaw-cycle',8),kind:'workspace.thaw'};
 assert.equal((await api.handle(ctxA,freeze())).ok,true);
 assert.equal((await api.handle(ctxA,thaw)).ok,true);
 const again=freeze('a','freeze-again',9);
 assert.deepEqual(await api.handle(ctxA,again),{ok:true,replayed:false,workspace:{workspaceId:'a',epoch:10,active:false}});
 close(api);const next=reopen();
 assert.deepEqual(await next.handle(ctxA,thaw),{ok:true,replayed:true,workspace:{workspaceId:'a',epoch:9,active:true}});
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:10,active:false}});
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,'workspace.thaw',F]);
});

test('thaw refuses epoch exhaustion without new journal or outbox entries',async t=>{
 const max=Number.MAX_SAFE_INTEGER;
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t,max-1);
 grants.set(ctxA,who('red','a',[G,F,'workspace.thaw']));
 const frozen={workspaceId:'a',epoch:max,active:false};
 assert.deepEqual(await api.handle(ctxA,freeze('a','last-freeze',max-1)),{ok:true,replayed:false,workspace:frozen});
 const thaw={...freeze('a','overflow-thaw',max),kind:'workspace.thaw'};
 assert.deepEqual(await api.handle(ctxA,thaw),conflict);
 assert.deepEqual(counts(),[1,1]);
 close(api);const next=reopen();
 assert.deepEqual(await next.handle(ctxA,thaw),conflict);
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('overlapping writes through two gateways at one epoch produce one durable winner',async t=>{
 const {api,reopen,close,grants,counts}=setup(t);
 const second=reopen();
 grants.set(viewer,{...who('red','a'),id:'second-operator'});
 const requests=[freeze('a','first-writer'),freeze('a','second-writer')];
 const contexts=[ctxA,viewer];
 const settled=await Promise.all([api.handle(contexts[0],requests[0]),second.handle(contexts[1],requests[1])]);
 const changed={workspaceId:'a',epoch:8,active:false};
 const winner=settled.findIndex(value=>value.ok);
 assert.notEqual(winner,-1);
 assert.deepEqual(settled[winner],{ok:true,replayed:false,workspace:changed});
 assert.deepEqual(settled[1-winner],conflict);
 assert.deepEqual(counts(),[1,1]);
 close(second);close(api);
 const restored=reopen();
 assert.deepEqual(await restored.handle(contexts[winner],requests[winner]),{ok:true,replayed:true,workspace:changed});
 assert.deepEqual(await restored.handle(contexts[1-winner],requests[1-winner]),conflict);
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:changed});
 assert.deepEqual(counts(),[1,1]);
});

test('overlapping duplicate requests across gateways replay without a second durable event',async t=>{
 const {api,reopen,counts,outboxKinds}=setup(t);
 const second=reopen();
 const request=freeze('a','duplicate-writer');
 const responses=await Promise.all([api.handle(ctxA,request),second.handle(ctxA,request)]);
 assert.deepEqual(responses.map(result=>result.replayed).sort(),[false,true]);
 for(const result of responses)assert.deepEqual(result.workspace,{workspaceId:'a',epoch:8,active:false});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('overlapping independent workspace writes do not conflict on the global store revision',async t=>{
 const {api,reopen,close,grants,counts,outboxKinds}=setup(t);
 const second=reopen();
 grants.set(ctxA,{...who('red','a'),grants:[...who('red','a').grants,...who('red','c').grants]});
 const requests=[freeze('a','shared-id'),freeze('c','other-id'),freeze('b','shared-id')];
 const contexts=[ctxA,ctxA,ctxB];
 const expected=['a','c','b'].map(workspaceId=>({workspaceId,epoch:8,active:false}));
 const results=await Promise.all([api.handle(contexts[0],requests[0]),second.handle(contexts[1],requests[1]),second.handle(contexts[2],requests[2])]);
 assert.deepEqual(results,expected.map(workspace=>({ok:true,replayed:false,workspace})));
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,F,F]);
 close(second);close(api);
 const restored=reopen();
 for(let i=0;i<requests.length;i++)
  assert.deepEqual(await restored.handle(contexts[i],requests[i]),{ok:true,replayed:true,workspace:expected[i]});
 const list={version:1,kind:'workspace.list'};
 assert.deepEqual(await restored.handle(ctxA,list),{ok:true,workspaces:[expected[0],expected[1]]});
 assert.deepEqual(await restored.handle(ctxB,list),{ok:true,workspaces:[expected[2]]});
 assert.deepEqual(await restored.handle(ctxA,get('b')),denial);
 assert.deepEqual(await restored.handle(ctxB,get('a')),denial);
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,F,F]);
});

test('delayed verification cannot freeze an active workspace at an obsolete epoch after a freeze-thaw cycle',async t=>{
 const {api,reopen,close,grants,counts,outboxKinds}=setup(t);
 const second=reopen();
 const delayedActor=who('red','a');
 let release;
 grants.set(ctxA,new Promise(resolve=>{release=resolve}));
 grants.set(viewer,{...who('red','a',[G,F,'workspace.thaw']),id:'second-operator'});
 const delayed=freeze('a','delayed',7);
 const pending=api.handle(ctxA,delayed);
 try{
  assert.deepEqual(await second.handle(viewer,freeze('a','cycle-freeze',7)),
   {ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
  const thaw={...freeze('a','cycle-thaw',8),kind:'workspace.thaw'};
  assert.deepEqual(await second.handle(viewer,thaw),
   {ok:true,replayed:false,workspace:{workspaceId:'a',epoch:9,active:true}});
 }finally{release(delayedActor)}
 assert.deepEqual(await pending,conflict);
 assert.deepEqual(await api.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:9,active:true}});
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,'workspace.thaw']);
 close(second);close(api);
 const restored=reopen();
 assert.deepEqual(await restored.handle(ctxA,delayed),conflict);
 const fresh={...delayed,expectedEpoch:9};
 const frozen={workspaceId:'a',epoch:10,active:false};
 assert.deepEqual(await restored.handle(ctxA,fresh),{ok:true,replayed:false,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,fresh),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,delayed),conflict);
 assert.deepEqual(await restored.handle(ctxB,get('a')),denial);
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:frozen});
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,'workspace.thaw',F]);
});

test('closing a gateway during identity verification prevents a late write even after reopening',async t=>{
 const {api,reopen,close,grants,counts,outboxKinds}=setup(t);
 const request=freeze('a','pending-at-close');
 const principal=who('red','a');
 let release;
 grants.set(ctxA,new Promise(resolve=>{release=resolve}));
 const pending=api.handle(ctxA,request);
 let restored;
 try{
  close(api);
  restored=reopen();
  grants.set(ctxA,principal);
  assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
  assert.deepEqual(counts(),[0,0]);
 }finally{release(principal)}
 assert.deepEqual(await pending,{ok:false,reason:'unavailable'});
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
 assert.deepEqual(counts(),[0,0]);
 // A fresh request through the reopened gateway can still succeed and replay.
 const frozen={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:false,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
 close(restored);
 const final=reopen();
 assert.deepEqual(await final.handle(ctxA,request),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
});

test('a delayed workspace list reads the committed view under the verified grants',async t=>{
 const {api,reopen,counts,grants,outboxKinds}=setup(t);
 const second=reopen();
 const list={version:1,kind:'workspace.list'};
 const workspace={workspaceId:'a',epoch:8,active:false};
 grants.set(ctxA,who('red','c',[G]));
 assert.deepEqual(await api.handle(ctxA,list),
  {ok:true,workspaces:[{workspaceId:'c',epoch:7,active:true}]});
 let entered=false,release;
 const gate=new Promise(resolve=>{release=resolve});
 grants.set(ctxA,{then(resolve,reject){entered=true;gate.then(resolve,reject)}});
 const pending=api.handle(ctxA,list);
 try{
  await Promise.resolve();
  assert.equal(entered,true);
  assert.deepEqual(await second.handle(viewer,list),
   {ok:true,workspaces:[{workspaceId:'a',epoch:7,active:true}]});
  const writer=Object.freeze({});
  grants.set(writer,{...who('red','a',[F]),id:'writer'});
  assert.deepEqual(await second.handle(writer,freeze('a','while-list-verifies')),
   {ok:true,replayed:false,workspace});
  assert.deepEqual(counts(),[1,1]);
 }finally{
  release({id:'operator',tenant:'red',grants:[
   {kind:G,workspaceId:'a'},{kind:G,workspaceId:'b'},{kind:F,workspaceId:'c'},
  ]});
 }
 assert.deepEqual(await pending,{ok:true,workspaces:[workspace]});
 assert.deepEqual(await second.handle(ctxB,list),
  {ok:true,workspaces:[{workspaceId:'b',epoch:7,active:true}]});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('closed gateway refuses new requests before calling the identity verifier',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-api-closed-'));const path=join(dir,'db');
 let calls=0;
 const cfg={initial:{workspaces:{a:{tenant:'red',active:true,epoch:7}}},
  verifyPrincipal:()=>{calls++;return who('red','a')}};
 const api=openWorkspaceGateway(path,cfg);
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 assert.deepEqual(await api.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
 api.close();
 for(const request of [get(),freeze(),{version:1,kind:'workspace.list'}])
  assert.deepEqual(await api.handle(ctxA,request),{ok:false,reason:'unavailable'});
 assert.equal(calls,1);
 assert.deepEqual(await api.handle(ctxA,null),{ok:false,reason:'unavailable'});
 api.close();
 const reopened=openWorkspaceGateway(path,cfg);
 try{
  assert.deepEqual(await reopened.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
  assert.deepEqual(await reopened.handle(ctxA,freeze()),{ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
 }finally{reopened.close()}
});

test('verification rejected after close remains unavailable and never writes',async t=>{
 const {api,reopen,close,grants,counts}=setup(t);
 let reject;
 grants.set(ctxA,new Promise((resolve,fail)=>{reject=fail}));
 const pending=api.handle(ctxA,freeze());
 close(api);
 reject(Error('verifier stopped'));
 assert.deepEqual(await pending,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[0,0]);
 const restored=reopen();
 grants.set(ctxA,who('red','a'));
 assert.deepEqual(await restored.handle(ctxA,freeze()),
  {ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
 assert.deepEqual(counts(),[1,1]);
});

test('closing one gateway fences all pending request kinds without fencing its replacement',async t=>{
 const {api,close,reopen,counts,grants,outboxKinds}=setup(t);
 const list={version:1,kind:'workspace.list'};
 const thaw={version:1,kind:'workspace.thaw',workspaceId:'a',requestId:'late-thaw',expectedEpoch:8};
 const requests=[get(),list,freeze('a','late-freeze'),thaw];
 const principal=who('red','a',[G,F,'workspace.thaw']);
 const releases=[],pending=[];
 for(const request of requests){
  grants.set(ctxA,new Promise(resolve=>releases.push(resolve)));
  pending.push(api.handle(ctxA,request));
 }
 close(api);
 const replacement=reopen();
 grants.set(ctxA,principal);
 const winner=freeze('a','replacement-freeze');
 const frozen={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await replacement.handle(ctxA,winner),{ok:true,replayed:false,workspace:frozen});
 // The stale thaw would be authorized at epoch 8 if it reached the new store.
 for(const release of releases.reverse())release(principal);
 assert.deepEqual(await Promise.all(pending),requests.map(()=>({ok:false,reason:'unavailable'})));
 assert.deepEqual(await replacement.handle(ctxA,get()),{ok:true,workspace:frozen});
 assert.deepEqual(await replacement.handle(ctxA,list),{ok:true,workspaces:[frozen]});
 assert.deepEqual(await replacement.handle(ctxA,winner),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
 close(replacement);
 const restored=reopen();
 assert.deepEqual(await restored.handle(ctxA,winner),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
});

test('a lost commit response is unavailable but retries recover exactly one authorized effect',async t=>{
 const {api,reopen,close,counts,grants,outboxKinds}=setup(t);
 const request=freeze('a','lost-commit-response');
 const frozen={workspaceId:'a',epoch:8,active:false};
 // Inject only after SQLite successfully commits the next command. Restore
 // the native method before inspecting the database or retrying the request.
 const exec=DatabaseSync.prototype.exec;
 let injected=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  const result=exec.call(this,sql,...args);
  if(sql==='COMMIT'&&injected===0){injected++;throw Error('fixture: lost commit response')}
  return result;
 };
 try{response=await api.handle(ctxA,request)}
 finally{DatabaseSync.prototype.exec=exec}
 assert.equal(injected,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
 assert.deepEqual(await api.handle(ctxA,get()),{ok:true,workspace:frozen});
 close(api);
 const restored=reopen();
 grants.set(ctxA,who('red','a',[G]));
 assert.deepEqual(await restored.handle(ctxA,request),denial);
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:frozen});
 grants.set(ctxA,who('red','a'));
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,freeze('a','different-id')),conflict);
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('uncertain rollback fences gateway reads and writes until connection recovery',async t=>{
 const {api,reopen,close,counts,outboxKinds}=setup(t);
 const request=freeze('a','uncertain-rollback');
 const list={version:1,kind:'workspace.list'};
 const before={workspaceId:'a',epoch:7,active:true};
 const after={workspaceId:'a',epoch:8,active:false};
 const unavailable={ok:false,reason:'unavailable'};
 const exec=DatabaseSync.prototype.exec;
 let commits=0,rollbacks=0,response;
 // Both writes really reach SQLite, but neither COMMIT nor ROLLBACK runs.
 // Independent readers must not observe the transaction on the poisoned handle.
 DatabaseSync.prototype.exec=function(sql,...args){
  if(sql==='COMMIT'){assert.equal(this.isTransaction,true);commits++;throw Error('fixture: commit refused')}
  if(sql==='ROLLBACK'){assert.equal(this.isTransaction,true);rollbacks++;throw Error('fixture: rollback refused')}
  return exec.call(this,sql,...args);
 };
 try{response=await api.handle(ctxA,request)}
 finally{DatabaseSync.prototype.exec=exec}
 assert.equal(commits,1);assert.equal(rollbacks,1);
 assert.deepEqual(response,unavailable);
 assert.deepEqual(counts(),[0,0]);
 assert.deepEqual(outboxKinds(),[]);
 for(const command of [get(),list,request,freeze('a','other-id')])
  assert.deepEqual(await api.handle(ctxA,command),unavailable);
 assert.deepEqual(counts(),[0,0]);
 close(api);
 const next=reopen();
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:before});
 assert.deepEqual(await next.handle(ctxA,list),{ok:true,workspaces:[before]});
 assert.deepEqual(await next.handle(ctxA,request),{ok:true,replayed:false,workspace:after});
 assert.deepEqual(await next.handle(ctxA,request),{ok:true,replayed:true,workspace:after});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('lost commit response does not poison same request ID in a different tenant',async t=>{
 const {api,reopen,close,counts,grants,outboxKinds,durableRows}=setup(t);
 const red=freeze('a','shared-lost-response'),blue=freeze('b','shared-lost-response');
 const a={workspaceId:'a',epoch:8,active:false},b={workspaceId:'b',epoch:8,active:false};
 const exec=DatabaseSync.prototype.exec;
 let injected=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  const result=exec.call(this,sql,...args);
  if(sql==='COMMIT'&&injected===0){injected++;throw Error('fixture: lost commit response')}
  return result;
 };
 try{response=await api.handle(ctxA,red)}finally{DatabaseSync.prototype.exec=exec}
 assert.equal(injected,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(ctxB,blue),{ok:true,replayed:false,workspace:b});
 assert.deepEqual(await api.handle(ctxB,red),denial);
 assert.deepEqual(counts(),[2,2]);
 const persisted=durableRows();
 close(api);const restored=reopen();
 grants.set(ctxA,who('red','a',[G]));
 assert.deepEqual(await restored.handle(ctxA,red),denial);
 assert.deepEqual(await restored.handle(ctxB,blue),{ok:true,replayed:true,workspace:b});
 grants.set(ctxA,who('red','a'));
 assert.deepEqual(await restored.handle(ctxA,red),{ok:true,replayed:true,workspace:a});
 assert.deepEqual(await restored.handle(ctxA,blue),denial);
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,F]);
 assert.deepEqual(durableRows(),persisted);
});

test('a lost commit response replays historical state after another authorized actor advances the epoch',async t=>{
 const {api,reopen,close,counts,grants,outboxKinds}=setup(t);
 const thawKind='workspace.thaw';
 const request=freeze('a','lost-before-thaw');
 const frozen={workspaceId:'a',epoch:8,active:false};
 const active={workspaceId:'a',epoch:9,active:true};
 const other=Object.freeze({});
 grants.set(other,{...who('red','a',[G,thawKind]),id:'second-operator'});
 const exec=DatabaseSync.prototype.exec;
 let injected=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  const result=exec.call(this,sql,...args);
  if(sql==='COMMIT'&&injected===0){injected++;throw Error('fixture: lost commit before thaw')}
  return result;
 };
 try{response=await api.handle(ctxA,request)}
 finally{DatabaseSync.prototype.exec=exec}
 assert.equal(injected,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[1,1]);
 const second=reopen();
 const thaw={...freeze('a','advance-epoch',8),kind:thawKind};
 assert.deepEqual(await second.handle(other,thaw),{ok:true,replayed:false,workspace:active});
 assert.deepEqual(await api.handle(ctxA,request),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await api.handle(ctxA,get()),{ok:true,workspace:active});
 close(api);close(second);
 const restored=reopen();
 grants.set(ctxA,who('red','a',[G]));
 assert.deepEqual(await restored.handle(ctxA,request),denial);
 grants.set(ctxA,who('red','a'));
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,freeze('a','new-stale-id')),conflict);
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:active});
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,thawKind]);
});

test('lost thaw response replays its historical result after a refreeze without reactivating the workspace',async t=>{
 const {api,reopen,close,counts,grants,outboxKinds}=setup(t);
 const T='workspace.thaw';
 grants.set(ctxA,who('red','a',[G,F,T]));
 assert.deepEqual(await api.handle(ctxA,freeze('a','initial-freeze')),
  {ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}});
 const request={...freeze('a','lost-thaw',8),kind:T};
 const exec=DatabaseSync.prototype.exec;
 let injected=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  const result=exec.call(this,sql,...args);
  if(sql==='COMMIT'&&injected===0){injected++;throw Error('fixture: lost thaw commit response')}
  return result;
 };
 try{response=await api.handle(ctxA,request)}
 finally{DatabaseSync.prototype.exec=exec}
 assert.equal(injected,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[2,2]);
 close(api);
 const next=reopen();
 const thawed={workspaceId:'a',epoch:9,active:true};
 const refrozen={workspaceId:'a',epoch:10,active:false};
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:thawed});
 assert.deepEqual(await next.handle(ctxA,freeze('a','refreeze',9)),{ok:true,replayed:false,workspace:refrozen});
 grants.set(ctxA,who('red','a',[G,F]));
 assert.deepEqual(await next.handle(ctxA,request),denial);
 grants.set(ctxA,who('red','a',[G,F,T]));
 assert.deepEqual(await next.handle(ctxA,request),{ok:true,replayed:true,workspace:thawed});
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:refrozen});
 assert.deepEqual(await next.handle(ctxA,{...request,expectedEpoch:10}),conflict);
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,T,F]);
 close(next);
 const restored=reopen();
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:true,workspace:thawed});
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:refrozen});
 assert.deepEqual(counts(),[3,3]);
});

test('confirmed rollback with lost response permits same-handle authorized retry',async t=>{
 const {api,counts,outboxKinds,grants,close,reopen}=setup(t);
 const request=freeze('a','lost-rollback-response');
 const before={workspaceId:'a',epoch:7,active:true};
 const after={workspaceId:'a',epoch:8,active:false};
 const exec=DatabaseSync.prototype.exec;
 let commits=0,rollbacks=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  if(sql==='COMMIT'){assert.equal(this.isTransaction,true);commits++;throw Error('fixture: commit refused')}
  if(sql==='ROLLBACK'){
   assert.equal(this.isTransaction,true);rollbacks++;
   exec.call(this,sql,...args);
   assert.equal(this.isTransaction,false);
   throw Error('fixture: lost rollback response');
  }
  return exec.call(this,sql,...args);
 };
 try{response=await api.handle(ctxA,request)}
 finally{DatabaseSync.prototype.exec=exec}
 assert.equal(commits,1);assert.equal(rollbacks,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(counts(),[0,0]);
 assert.deepEqual(outboxKinds(),[]);
 assert.deepEqual(await api.handle(ctxA,get()),{ok:true,workspace:before});
 grants.set(ctxA,who('red','a',[G]));
 assert.deepEqual(await api.handle(ctxA,request),denial);
 assert.deepEqual(counts(),[0,0]);
 grants.set(ctxA,who('red','a'));
 assert.deepEqual(await api.handle(ctxA,request),{ok:true,replayed:false,workspace:after});
 close(api);
 const restored=reopen();
 assert.deepEqual(await restored.handle(ctxA,request),{ok:true,replayed:true,workspace:after});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('pending verified requests cannot use a gateway poisoned during another request',async t=>{
 const {api,reopen,close,grants,counts,outboxKinds}=setup(t);
 const list={version:1,kind:'workspace.list'};
 const principal=who('red','a',[G,F,'workspace.thaw']);
 const commands=[get(),list,freeze('a','pending-poison'),
  {version:1,kind:'workspace.thaw',workspaceId:'a',requestId:'pending-thaw',expectedEpoch:8}];
 const releases=[],pending=[];
 for(const command of commands){
  grants.set(ctxA,new Promise(resolve=>releases.push(resolve)));
  pending.push(api.handle(ctxA,command));
 }
 grants.set(ctxA,principal);
 const exec=DatabaseSync.prototype.exec;
 let commits=0,rollbacks=0;
 const failed=freeze('a','poison-trigger');
 const unavailable={ok:false,reason:'unavailable'};
 let result;
 DatabaseSync.prototype.exec=function(sql,...args){
  if(sql==='COMMIT'){commits++;throw Error('fixture: commit refused')}
  if(sql==='ROLLBACK'){rollbacks++;throw Error('fixture: rollback refused')}
  return exec.call(this,sql,...args);
 };
 try{result=await api.handle(ctxA,failed)}
 finally{DatabaseSync.prototype.exec=exec;for(const release of releases.reverse())release(principal)}
 assert.equal(commits,1);assert.equal(rollbacks,1);
 assert.deepEqual(result,unavailable);
 assert.deepEqual(await Promise.all(pending),commands.map(()=>unavailable));
 assert.deepEqual(counts(),[0,0]);
 assert.deepEqual(outboxKinds(),[]);
 close(api);
 const restored=reopen();
 const frozen={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await restored.handle(ctxA,get()),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
 assert.deepEqual(await restored.handle(ctxA,failed),{ok:true,replayed:false,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,failed),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await restored.handle(ctxA,list),{ok:true,workspaces:[frozen]});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('uncertain rollback preserves earlier durable receipts across tenants and reopen',async t=>{
 const {api,reopen,close,counts,outboxKinds,durableRows}=setup(t);
 const red=freeze('a','durable-before-poison'),blue=freeze('b','durable-before-poison');
 const a={workspaceId:'a',epoch:8,active:false},b={workspaceId:'b',epoch:8,active:false};
 assert.deepEqual(await api.handle(ctxA,red),{ok:true,replayed:false,workspace:a});
 const before=durableRows();
 const exec=DatabaseSync.prototype.exec;
 let commits=0,rollbacks=0,response;
 DatabaseSync.prototype.exec=function(sql,...args){
  if(sql==='COMMIT'){assert.equal(this.isTransaction,true);commits++;throw Error('fixture: commit refused')}
  if(sql==='ROLLBACK'){assert.equal(this.isTransaction,true);rollbacks++;throw Error('fixture: rollback refused')}
  return exec.call(this,sql,...args);
 };
 try{response=await api.handle(ctxB,blue)}finally{DatabaseSync.prototype.exec=exec}
 assert.equal(commits,1);assert.equal(rollbacks,1);
 assert.deepEqual(response,{ok:false,reason:'unavailable'});
 assert.deepEqual(durableRows(),before);
 assert.deepEqual(await api.handle(ctxA,red),{ok:false,reason:'unavailable'});
 close(api);const next=reopen();
 assert.deepEqual(durableRows(),before);
 assert.deepEqual(await next.handle(ctxA,red),{ok:true,replayed:true,workspace:a});
 assert.deepEqual(durableRows(),before);
 assert.deepEqual(await next.handle(ctxB,blue),{ok:true,replayed:false,workspace:b});
 const after=durableRows();
 assert.deepEqual(await next.handle(ctxB,blue),{ok:true,replayed:true,workspace:b});
 assert.deepEqual(durableRows(),after);
 assert.deepEqual(counts(),[2,2]);assert.deepEqual(outboxKinds(),[F,F]);
});
