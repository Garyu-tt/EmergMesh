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


test('revoked verifier proxies fail closed without invoking revoked traps',async t=>{
 const {api,counts,grants}=setup(t);
 const valid=who('red','a');
 let calls=0;
 const revokedPrincipal=Proxy.revocable(valid,{
  getPrototypeOf(){calls++;throw Error('revoked principal trap')},
  ownKeys(){calls++;throw Error('revoked principal trap')},
  getOwnPropertyDescriptor(){calls++;throw Error('revoked principal trap')}
 });
 revokedPrincipal.revoke();
 grants.set(ctxA,revokedPrincipal.proxy);
 for(const request of [get(),freeze(),{...freeze(),kind:'workspace.thaw'},{version:1,kind:'workspace.list'}])
  assert.deepEqual(await api.handle(ctxA,request),denial);
 assert.equal(calls,0);
 assert.deepEqual(counts(),[0,0]);

 const revokedGrant=Proxy.revocable(valid.grants[0],{
  getPrototypeOf(){calls++;throw Error('revoked grant trap')},
  ownKeys(){calls++;throw Error('revoked grant trap')},
  getOwnPropertyDescriptor(){calls++;throw Error('revoked grant trap')}
 });
 revokedGrant.revoke();
 grants.set(ctxA,{...valid,grants:[revokedGrant.proxy]});
 for(const request of [get(),freeze(),{...freeze(),kind:'workspace.thaw'},{version:1,kind:'workspace.list'}])
  assert.deepEqual(await api.handle(ctxA,request),denial);
 assert.equal(calls,0);
 assert.deepEqual(counts(),[0,0]);

 const revokedArray=Proxy.revocable(valid.grants,{
  get(){calls++;throw Error('revoked grants trap')},
  ownKeys(){calls++;throw Error('revoked grants trap')},
  getOwnPropertyDescriptor(){calls++;throw Error('revoked grants trap')}
 });
 revokedArray.revoke();
 grants.set(ctxA,{...valid,grants:revokedArray.proxy});
 for(const request of [get(),freeze(),{...freeze(),kind:'workspace.thaw'},{version:1,kind:'workspace.list'}])
  assert.deepEqual(await api.handle(ctxA,request),denial);
 assert.equal(calls,0);
 assert.deepEqual(counts(),[0,0]);
});


test('revocation during asynchronous principal verification fails closed for every command',async t=>{
 const {api,counts,grants}=setup(t);
 let calls=0;
 const requests=[get(),freeze(),{...freeze('a','thaw-r1',7),kind:'workspace.thaw'},
  {version:1,kind:'workspace.list'}];
 for(const request of requests){
  let release;
  grants.set(ctxA,new Promise(resolve=>{release=resolve}));
  const pending=api.handle(ctxA,request);
  const candidate=Proxy.revocable(who('red','a',[G,F,'workspace.thaw']),{
   getPrototypeOf(){calls++;throw Error('late revoked principal trap')},
   ownKeys(){calls++;throw Error('late revoked principal trap')},
   getOwnPropertyDescriptor(){calls++;throw Error('late revoked principal trap')}
  });
  release(candidate.proxy);
  candidate.revoke();
  assert.deepEqual(await pending,denial);
  assert.equal(calls,0);
  assert.deepEqual(counts(),[0,0]);
 }
});


test('asynchronous verifier rejection fails closed for every command without persistence effects',async t=>{
 const {api,counts,grants}=setup(t);
 const requests=[get(),freeze(),{...freeze('a','thaw-r1',7),kind:'workspace.thaw'},
  {version:1,kind:'workspace.list'}];
 for(const request of requests){
  grants.set(ctxA,Promise.reject(Error('trusted verifier unavailable')));
  assert.deepEqual(await api.handle(ctxA,request),denial);
  assert.deepEqual(counts(),[0,0]);
 }
});


test('throwing thenable verifier results fail closed for every command',async t=>{
 const {api,counts,grants}=setup(t);
 const requests=[get(),freeze(),{...freeze('a','thaw-thenable',7),kind:'workspace.thaw'},
  {version:1,kind:'workspace.list'}];
 let thenReads=0;
 const unavailable={get then(){thenReads++;throw Error('verifier thenable unavailable')}};
 for(const request of requests){
  grants.set(ctxA,unavailable);
  assert.deepEqual(await api.handle(ctxA,request),denial);
  assert.deepEqual(counts(),[0,0]);
 }
 assert.equal(thenReads,requests.length);
});


test('verifier thenable settlement is single-shot when it throws after resolving',async t=>{
 const {api,counts,grants}=setup(t);
 let thenCalls=0;
 const accepted=who('red','a');
 grants.set(ctxA,{
  then(resolve,reject){
   thenCalls++;
   resolve(accepted);
   reject(Error('late rejection must be ignored'));
   throw Error('late throw must be ignored');
  }
 });
 assert.deepEqual(await api.handle(ctxA,freeze()),{
  ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}
 });
 assert.equal(thenCalls,1);
 assert.deepEqual(counts(),[1,1]);
});


test('concurrent writes at one expected epoch commit at most once',async t=>{
 const {api,counts,grants}=setup(t);
 let releaseA,releaseB;
 grants.set(ctxA,new Promise(resolve=>{releaseA=resolve}));
 grants.set(ctxB,new Promise(resolve=>{releaseB=resolve}));
 const first=api.handle(ctxA,freeze('a','concurrent-a',7));
 const second=api.handle(ctxB,freeze('a','concurrent-b',7));
 releaseA(who('red','a'));
 releaseB(who('red','a'));
 const results=await Promise.all([first,second]);
 assert.equal(results.filter(result=>result.ok).length,1);
 assert.equal(results.filter(result=>result.reason==='conflict').length,1);
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(ctxA,get()),{
  ok:true,workspace:{workspaceId:'a',epoch:8,active:false}
 });
});


test('concurrent writes remain single-commit when the second verifier resolves first',async t=>{
 const {api,counts,grants}=setup(t);
 let releaseA,releaseB;
 grants.set(ctxA,new Promise(resolve=>{releaseA=resolve}));
 grants.set(ctxB,new Promise(resolve=>{releaseB=resolve}));
 const first=api.handle(ctxA,freeze('a','reverse-a',7));
 const second=api.handle(ctxB,freeze('a','reverse-b',7));
 releaseB(who('red','a'));
 releaseA(who('red','a'));
 const results=await Promise.all([first,second]);
 assert.equal(results.filter(result=>result.ok).length,1);
 assert.equal(results.filter(result=>result.reason==='conflict').length,1);
 assert.deepEqual(counts(),[1,1]);
 assert.deepEqual(await api.handle(ctxA,get()),{
  ok:true,workspace:{workspaceId:'a',epoch:8,active:false}
 });
});


test('concurrent identical request IDs commit once and replay durably after reopen',async t=>{
 const {api,counts,close,reopen}=setup(t);
 const request=freeze('a','same-concurrent-request',7);
 const first=api.handle(ctxA,{...request});
 const second=api.handle(ctxA,{...request});
 const results=await Promise.all([first,second]);
 const changed={workspaceId:'a',epoch:8,active:false};
 assert.equal(results.filter(result=>result.ok&&!result.replayed).length,1);
 assert.equal(results.filter(result=>result.ok&&result.replayed).length,1);
 assert.deepEqual(results[0].workspace,changed);
 assert.deepEqual(results[1].workspace,changed);
 assert.deepEqual(counts(),[1,1]);
 close(api);
 const reopened=reopen();
 assert.deepEqual(await reopened.handle(ctxA,freeze('a','same-concurrent-request',7)),{
  ok:true,replayed:true,workspace:changed
 });
 assert.deepEqual(await reopened.handle(ctxA,get()),{
  ok:true,workspace:changed
 });
 assert.deepEqual(counts(),[1,1]);
});


test('reopened idempotency key rejects a different request payload',async t=>{
 const {api,counts,close,reopen}=setup(t);
 const original=freeze('a','reused-request-key',7);
 assert.deepEqual(await api.handle(ctxA,original),{
  ok:true,replayed:false,workspace:{workspaceId:'a',epoch:8,active:false}
 });
 assert.deepEqual(counts(),[1,1]);
 close(api);
 const reopened=reopen();
 assert.deepEqual(await reopened.handle(ctxA,freeze('a','reused-request-key',8)),{
  ok:false,reason:'conflict'
 });
 assert.deepEqual(await reopened.handle(ctxA,original),{
  ok:true,replayed:true,workspace:{workspaceId:'a',epoch:8,active:false}
 });
 assert.deepEqual(await reopened.handle(ctxA,get()),{
  ok:true,workspace:{workspaceId:'a',epoch:8,active:false}
 });
 assert.deepEqual(counts(),[1,1]);
});


test('reopened freeze replay rechecks current authorization before returning the stored result',async t=>{
 const {api,counts,grants,close,reopen}=setup(t);
 const original=freeze('a','replay-after-revocation',7);
 const committed={workspaceId:'a',epoch:8,active:false};
 assert.deepEqual(await api.handle(ctxA,original),{
  ok:true,replayed:false,workspace:committed
 });
 assert.deepEqual(counts(),[1,1]);
 close(api);
 grants.set(ctxA,who('red','a',[G]));
 const reopened=reopen();
 assert.deepEqual(await reopened.handle(ctxA,original),denial);
 assert.deepEqual(await reopened.handle(ctxA,get()),{
  ok:true,workspace:committed
 });
 assert.deepEqual(counts(),[1,1]);
 grants.set(ctxA,who('red','a',[G,F]));
 assert.deepEqual(await reopened.handle(ctxA,original),{
  ok:true,replayed:true,workspace:committed
 });
 assert.deepEqual(counts(),[1,1]);
});
