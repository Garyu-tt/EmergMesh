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
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-api-'));const path=join(dir,'db');
 const grants=new Map([[ctxA,who('red','a')],[ctxB,who('blue','b')],[viewer,who('red','a',[G])]]);
 const cfg={initial:{workspaces:{
  a:{tenant:'red',active:true,epoch:7,owner:'host-a',secretRef:'fixture-only'},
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
 return {api:reopen(),reopen,close,counts,grants};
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

test('request fields must be enumerable own data and match the exact protocol shape',async t=>{
 const {api,counts}=setup(t);
 let calls=0;
 const descriptor=Object.defineProperty(freeze(),'expectedEpoch',{enumerable:true,get(){calls++;return 7}});
 const hidden=Object.defineProperty(get(),'note',{value:'synthetic'});
 const tagged={...get(),[Symbol('synthetic')]:true};
 for(const input of [descriptor,hidden,tagged]){
  assert.deepEqual(await api.handle(ctxA,input),invalid);
 }
 assert.equal(calls,0);
 assert.deepEqual(counts(),[0,0]);
});
test('verifier grant normalization is bounded and never uses malformed grants',async t=>{
 const {api,grants,counts}=setup(t);
 const complete=who('red','a');
 const validGrant=complete.grants[0];
 grants.set(ctxA,{...complete,grants:Array.from({length:256},()=>validGrant)});
 assert.equal((await api.handle(ctxA,get())).ok,true);
 const tooMany=[...Array.from({length:256},()=>validGrant),validGrant];
 const sparse=[validGrant,,validGrant];
 const invalidGrant={kind:'unknown',workspaceId:'a'};
 let read=0;
 const computed={kind:G,get workspaceId(){read++;return 'a'}};
 for(const list of [tooMany,sparse,[validGrant,invalidGrant],[computed]]){
  grants.set(ctxA,{...complete,grants:list});
  assert.deepEqual(await api.handle(ctxA,get()),denial);
 }
 assert.equal(read,0);
 assert.deepEqual(counts(),[0,0]);
});
