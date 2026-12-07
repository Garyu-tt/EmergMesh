import {createHash} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {ControlStore} from '../core/store.mjs';

const GET='workspace.get', FREEZE='workspace.freeze', THAW='workspace.thaw', LIST='workspace.list';
const isWrite=kind=>kind===FREEZE||kind===THAW;
const writeKeys=['expectedEpoch','kind','requestId','version','workspaceId'];
const MAX_GRANTS=256;
const DEFAULT_VERIFY_TIMEOUT_MS=30_000,MAX_VERIFY_TIMEOUT_MS=60_000;
function checkVerifierTimeout(ms){
 if(!Number.isSafeInteger(ms)||ms<1||ms>MAX_VERIFY_TIMEOUT_MS)throw RangeError('invalid_verifier_timeout');
}
// Bound waiting for an asynchronous trusted verifier. A timed-out verifier
// is not cancelled; its late fulfillment/rejection is observed but cannot
// resume the request. Synchronous blocking code cannot be preempted here.
async function verifyWithin(verifyPrincipal,context,timeoutMs){
 let timer;
 const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(undefined),timeoutMs)});
 try{return await Promise.race([verifyPrincipal(context),deadline])}
 finally{clearTimeout(timer)}
}

const publicKeys={
 [LIST]:['kind','version'],
 [GET]:['kind','version','workspaceId'],
 [FREEZE]:writeKeys,
 [THAW]:writeKeys
};
const denied=()=>({ok:false,reason:'denied'});
const invalid=()=>({ok:false,reason:'invalid_request'});
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(x);
const epoch=x=>Number.isSafeInteger(x)&&x>=0;
const plain=value=>value!==null&&typeof value==='object'&&!isProxy(value)&&Object.getPrototypeOf(value)===Object.prototype;
function field(record,key){
 const d=Object.getOwnPropertyDescriptor(record,key);
 return d?.enumerable&&Object.hasOwn(d,'value')?d.value:undefined;
}
function decode(input){
 if(!plain(input))return null;
 const kind=field(input,'kind'),version=field(input,'version');
 if(version!==1||(kind!==LIST&&kind!==GET&&!isWrite(kind)))return null;
 const keys=Reflect.ownKeys(input),expected=publicKeys[kind];
 if(keys.length!==expected.length||!expected.every(k=>keys.includes(k)))return null;
 if(kind===LIST)return {kind};
 const workspaceId=field(input,'workspaceId');
 if(!id(workspaceId))return null;
 if(kind===GET)return {kind,workspaceId};
 const requestId=field(input,'requestId'),expectedEpoch=field(input,'expectedEpoch');
 if(!id(requestId)||!epoch(expectedEpoch))return null;
 return {kind,workspaceId,requestId,expectedEpoch};
}
function boundedPrincipal(value){
 if(!plain(value))return null;
 const actor=field(value,'id'),tenant=field(value,'tenant'),grants=field(value,'grants');
 if(!id(actor)||!id(tenant)||isProxy(grants)||!Array.isArray(grants))return null;
 const length=Object.getOwnPropertyDescriptor(grants,'length')?.value;
 if(!Number.isSafeInteger(length)||length<0||length>MAX_GRANTS)return null;
 const result=[];
 for(let i=0;i<length;i++){
  const grant=field(grants,String(i));
  if(!plain(grant))return null;
  const kind=field(grant,'kind'),workspaceId=field(grant,'workspaceId');
  if((kind!==GET&&!isWrite(kind))||!id(workspaceId))return null;
  result.push({kind,workspaceId});
 }
 return {id:actor,tenant,grants:result};
}
function workspace(state,key){
 const set=state?.workspaces;
 if(!set||!Object.hasOwn(set,key))return null;
 const w=set[key];
 return w&&id(w.tenant)&&epoch(w.epoch)&&typeof w.active==='boolean'?w:null;
}
function grant(principal,kind,key){
 return principal.grants.some(g=>g?.kind===kind&&g.workspaceId===key);
}
function allowed(p,kind,key,state){
 const w=workspace(state,key);
 return w?.tenant===p.tenant&&grant(p,kind,key);
}
function project(key,w){return {workspaceId:key,epoch:w.epoch,active:w.active}}
function assignedWorkspaces(principal,state){
 const keys=new Set(principal.grants.filter(g=>g.kind===GET&&id(g.workspaceId)).map(g=>g.workspaceId));
 return [...keys].sort().flatMap(key=>{
  const w=workspace(state,key);
  return w?.tenant===principal.tenant ? [project(key,w)] : [];
 });
}
function trustedTransition(state,kind,args,p){
 if(!isWrite(kind)||!allowed(p,kind,args.workspaceId,state))return {ok:false};
 const w=workspace(state,args.workspaceId);
 const nextActive=kind===THAW;
 if(w.active===nextActive||w.epoch!==args.expectedEpoch||w.epoch===Number.MAX_SAFE_INTEGER)return {ok:false};
 w.active=nextActive;
 w.epoch++;
 return {ok:true,workspace:project(args.workspaceId,w)};
}
function operationId(p,req){
 return createHash('sha256').update(JSON.stringify([1,p.tenant,p.id,req.requestId])).digest('hex');
}

// A trusted host provides the identity verifier. This module does not open an
// HTTP listener, define credential validity, or run queued operations.
export function openWorkspaceGateway(path,{initial,verifyPrincipal,verifyPrincipalTimeoutMs=DEFAULT_VERIFY_TIMEOUT_MS}={}){
 if(typeof verifyPrincipal!=='function')throw TypeError('trusted_principal_verifier_required');
 checkVerifierTimeout(verifyPrincipalTimeoutMs);
 const store=new ControlStore(path,{initial,
  authorize:(p,r,state)=>isWrite(r.kind)&&allowed(p,r.kind,r.args.workspaceId,state),
  transition:trustedTransition});
 return Object.freeze({
  async handle(context,input){
   let request;
   try{request=decode(input)}catch{return invalid()}
   if(!request)return invalid();
   let principal;
   try{
    principal=boundedPrincipal(await verifyWithin(verifyPrincipal,context,verifyPrincipalTimeoutMs));
    if(!principal)return denied();
   }catch{return denied()}
   const {kind,workspaceId,expectedEpoch}=request;
   try{
    const snapshot=store.snapshot();
    if(kind===LIST)return {ok:true,workspaces:assignedWorkspaces(principal,snapshot.state)};
    if(!allowed(principal,kind,workspaceId,snapshot.state))return denied();
    if(kind===GET)return {ok:true,workspace:project(workspaceId,workspace(snapshot.state,workspaceId))};
    const r=store.execute(principal,{id:operationId(principal,request),kind,
      expectedRevision:snapshot.revision,args:{workspaceId,expectedEpoch}});
    if(!r.ok){
     if(r.reason==='authorization')return denied();
     if(r.reason==='id_conflict'||r.reason==='revision_conflict'||r.reason==='transition_rejected')
      return {ok:false,reason:'conflict'};
     return {ok:false,reason:'unavailable'};
    }
    return {ok:true,replayed:r.replayed===true,workspace:r.result.workspace};
   }catch{return {ok:false,reason:'unavailable'}}
  },
  close(){store.close()}
 });
}
