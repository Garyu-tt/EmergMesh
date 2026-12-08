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
 return {api:reopen(),reopen,close,counts,grants,outboxKinds};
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

test('verifier identifier bounds apply to the whole principal even for historical replay',async t=>{
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t);
 const list={version:1,kind:'workspace.list'};
 const valid={id:'A'+'z'.repeat(95),tenant:'red',grants:[...who('red','a').grants,{kind:G,workspaceId:'B'+'0'.repeat(95)}]};
 const bad=['','a'.repeat(97),'.a','-a','_a','a/b','a b','a\n','a\r','a\0','a\u2028','é','😀',null,42];
 const initial={workspaceId:'a',epoch:7,active:true},frozen={workspaceId:'a',epoch:8,active:false};
 grants.set(ctxA,valid);
 assert.deepEqual(await api.handle(ctxA,list),{ok:true,workspaces:[initial]});
 assert.deepEqual(await api.handle(ctxA,freeze()),{ok:true,replayed:false,workspace:frozen});
 close(api);const next=reopen();
 for(const value of bad){
  for(const malformed of [{...valid,id:value},{...valid,tenant:value},{...valid,grants:[...valid.grants,{kind:G,workspaceId:value}]}]){
   grants.set(ctxA,malformed);
   for(const request of [get(),list,freeze()])assert.deepEqual(await next.handle(ctxA,request),denial);
   assert.deepEqual(counts(),[1,1]);
  }
 }
 grants.set(ctxA,valid);
 assert.deepEqual(await next.handle(ctxA,freeze()),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:frozen});
 assert.deepEqual(await next.handle(ctxA,list),{ok:true,workspaces:[frozen]});
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(outboxKinds(),[F]);
});

test('identifier boundaries reject malformed requests before verification and preserve exact replay',async t=>{
 const {api,counts,grants}=setup(t);
 const T='workspace.thaw';
 const malformed=['','_a','-a','.a','a b','a/b','a\\b','a\n','a\0','é','a'.repeat(97),123,null];
 const longest='A'+'_.-z9'.repeat(19);
 assert.equal(longest.length,96);
 let verified=0;
 const lookup=grants.get.bind(grants);
 grants.get=context=>{verified++;return lookup(context)};
 for(const bad of malformed){
  assert.deepEqual(await api.handle(ctxA,get(bad)),invalid);
  for(const kind of [F,T]){
   assert.deepEqual(await api.handle(ctxA,{...freeze(),kind,workspaceId:bad}),invalid);
   assert.deepEqual(await api.handle(ctxA,{...freeze(),kind,requestId:bad}),invalid);
  }
 }
 assert.equal(verified,0);
 assert.deepEqual(counts(),[0,0]);
 assert.deepEqual(await api.handle(ctxA,get('a')),{ok:true,workspace:{workspaceId:'a',epoch:7,active:true}});
 // A syntactically valid maximum-length ID is not a grant to an absent resource.
 assert.deepEqual(await api.handle(ctxA,get(longest)),denial);
 assert.equal(verified,2);
 const request=freeze('a',longest);
 const workspace={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await api.handle(ctxA,request),{ok:true,replayed:false,workspace});
 assert.deepEqual(await api.handle(ctxA,request),{ok:true,replayed:true,workspace});
 assert.equal(verified,4);
 assert.deepEqual(counts(),[1,1]);
});

test('malformed verifier grants cannot authorize historical freeze or thaw replay after reopen',async t=>{
 const {api,grants,counts,outboxKinds,close,reopen}=setup(t);
 const T='workspace.thaw',valid=who('red','a',[G,F,T]);
 const frozen=freeze('a','historical-freeze',7);
 const thaw={...freeze('a','historical-thaw',8),kind:T};
 const fresh=freeze('a','fresh-freeze',9);
 const at=(epoch,active)=>({workspaceId:'a',epoch,active});
 const applied=(epoch,active,replayed=false)=>({ok:true,replayed,workspace:at(epoch,active)});
 grants.set(ctxA,valid);
 assert.deepEqual(await api.handle(ctxA,frozen),applied(8,false));
 assert.deepEqual(await api.handle(ctxA,thaw),applied(9,true));
 assert.deepEqual(counts(),[2,2]);
 let reads=0;
 const trap=()=>{reads++;throw Error('unexpected trap')};
 const revoked=Proxy.revocable(valid,{});revoked.revoke();
 const bad=[
  {...valid,grants:[...valid.grants,{kind:'unknown',workspaceId:'a'}]},
  {...valid,grants:[...valid.grants,,]},
  {...valid,grants:[...valid.grants,Object.defineProperty({kind:G},'workspaceId',{enumerable:true,get:trap})]},
  {...valid,grants:new Proxy(valid.grants,{get:trap,getOwnPropertyDescriptor:trap})},
  {...valid,grants:[...valid.grants,...Array(254).fill(valid.grants[0])]},
  Object.defineProperty({...valid},'id',{enumerable:true,get:trap}),
  revoked.proxy
 ];
 let current=api;
 for(let phase=0;phase<2;phase++){
  if(phase){close(current);current=reopen()}
  for(const principal of bad){
   grants.set(ctxA,principal);
   for(const req of [frozen,thaw,fresh,get()])assert.deepEqual(await current.handle(ctxA,req),denial);
   assert.deepEqual(counts(),[2,2]);
   assert.deepEqual(outboxKinds(),[F,T]);
  }
  assert.equal(reads,0);
  grants.set(ctxA,valid);
  assert.deepEqual(await current.handle(ctxA,frozen),applied(8,false,true));
  assert.deepEqual(await current.handle(ctxA,thaw),applied(9,true,true));
  assert.deepEqual(await current.handle(ctxA,get()),{ok:true,workspace:at(9,true)});
  assert.deepEqual(counts(),[2,2]);
 }
 assert.deepEqual(await current.handle(ctxA,fresh),applied(10,false));
 assert.deepEqual(await current.handle(ctxA,fresh),applied(10,false,true));
 assert.deepEqual(counts(),[3,3]);
 assert.deepEqual(outboxKinds(),[F,T,F]);
});

test('a sole write grant at index 255 is required for replay after reopen',async t=>{
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t);
 const T='workspace.thaw',list={version:1,kind:'workspace.list'};
 const reads=Array.from({length:255},()=>({kind:G,workspaceId:'a'}));
 const principal=tail=>({id:'operator',tenant:'red',grants:[...reads,tail]});
 const freezeGrant={kind:F,workspaceId:'a'},thawGrant={kind:T,workspaceId:'a'};
 const readGrant={kind:G,workspaceId:'a'};
 const frozen={workspaceId:'a',epoch:8,active:false},active={workspaceId:'a',epoch:9,active:true};
 const req=freeze('a','last-grant-freeze',7);
 const thaw={...freeze('a','last-grant-thaw',8),kind:T};
 grants.set(ctxA,principal(freezeGrant));
 assert.deepEqual(await api.handle(ctxA,req),{ok:true,replayed:false,workspace:frozen});
 assert.deepEqual(counts(),[1,1]);
 close(api);const next=reopen();
 grants.set(ctxA,principal(readGrant));
 assert.deepEqual(await next.handle(ctxA,req),denial);
 assert.deepEqual(await next.handle(ctxA,thaw),denial);
 assert.deepEqual(await next.handle(ctxA,get()),{ok:true,workspace:frozen});
 assert.deepEqual(await next.handle(ctxA,list),{ok:true,workspaces:[frozen]});
 grants.set(ctxA,{...principal(freezeGrant),grants:[...principal(freezeGrant).grants,readGrant]});
 for(const input of [req,thaw,get(),list])assert.deepEqual(await next.handle(ctxA,input),denial);
 assert.deepEqual(counts(),[1,1]);
 grants.set(ctxA,principal(freezeGrant));
 assert.deepEqual(await next.handle(ctxA,req),{ok:true,replayed:true,workspace:frozen});
 grants.set(ctxA,principal(thawGrant));
 assert.deepEqual(await next.handle(ctxA,req),denial);
 assert.deepEqual(await next.handle(ctxA,thaw),{ok:true,replayed:false,workspace:active});
 close(next);const final=reopen();
 grants.set(ctxA,principal(readGrant));
 assert.deepEqual(await final.handle(ctxA,thaw),denial);
 grants.set(ctxA,principal(thawGrant));
 assert.deepEqual(await final.handle(ctxA,thaw),{ok:true,replayed:true,workspace:active});
 assert.deepEqual(await final.handle(ctxA,get()),{ok:true,workspace:active});
 assert.deepEqual(await final.handle(ctxA,list),{ok:true,workspaces:[active]});
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,T]);
});

test('malformed final grant invalidates earlier grants even during historical replay',async t=>{
 const {api,counts,grants,close,reopen,outboxKinds}=setup(t);
 const T='workspace.thaw',list={version:1,kind:'workspace.list'};
 const head=[...who('red','a',[G,F,T]).grants,...Array.from({length:252},()=>({kind:G,workspaceId:'b'}))];
 const tail={kind:G,workspaceId:'c'},valid=[...head,tail];
 const principal=grants=>({id:'operator',tenant:'red',grants});
 const req=freeze('a','tail-descriptor-freeze',7),thaw={...freeze('a','tail-descriptor-thaw',8),kind:T};
 const frozen={workspaceId:'a',epoch:8,active:false},active={workspaceId:'a',epoch:9,active:true};
 const c={workspaceId:'c',epoch:7,active:true};
 grants.set(ctxA,principal(valid));
 assert.deepEqual(await api.handle(ctxA,req),{ok:true,replayed:false,workspace:frozen});
 close(api);const next=reopen();
 let reads=0;
 const inherited=[...head,,];
 Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{255:tail}));
 const bad=[
  [...head,,],
  Object.defineProperty([...valid],'255',{enumerable:false}),
  Object.defineProperty([...valid],'255',{enumerable:true,get(){reads++;throw Error('unexpected getter')}}),
  inherited,
  [...head,Object.create(tail)],
  [...head,{kind:'unknown',workspaceId:'c'}]
 ];
 for(const array of bad){
  assert.equal(array.length,256);
  grants.set(ctxA,principal(array));
  for(const input of [req,thaw,get(),get('c'),list])assert.deepEqual(await next.handle(ctxA,input),denial);
  assert.deepEqual(counts(),[1,1]);
  assert.deepEqual(outboxKinds(),[F]);
 }
 assert.equal(reads,0);
 grants.set(ctxA,principal(valid));
 assert.deepEqual(await next.handle(ctxA,req),{ok:true,replayed:true,workspace:frozen});
 assert.deepEqual(await next.handle(ctxA,list),{ok:true,workspaces:[frozen,c]});
 assert.deepEqual(await next.handle(ctxA,get('b')),denial);
 assert.deepEqual(await next.handle(ctxA,thaw),{ok:true,replayed:false,workspace:active});
 assert.deepEqual(await next.handle(ctxA,list),{ok:true,workspaces:[active,c]});
 assert.deepEqual(counts(),[2,2]);
 assert.deepEqual(outboxKinds(),[F,T]);
});
