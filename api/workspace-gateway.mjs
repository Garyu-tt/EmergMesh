import {createHash} from 'node:crypto';
import {ControlStore} from '../core/store.mjs';

const GET='workspace.get', FREEZE='workspace.freeze', THAW='workspace.thaw', LIST='workspace.list';
const isWrite=kind=>kind===FREEZE||kind===THAW;
const writeKeys=['expectedEpoch','kind','requestId','version','workspaceId'];
const MAX_LIST_GRANTS=256;
const publicKeys={
 [GET]:['kind','version','workspaceId'],
 [FREEZE]:writeKeys,
 [THAW]:writeKeys
};
const denied=()=>({ok:false,reason:'denied'});
const invalid=()=>({ok:false,reason:'invalid_request'});
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(x);
const epoch=x=>Number.isSafeInteger(x)&&x>=0;
function decode(input){
 if(!input||Object.getPrototypeOf(input)!==Object.prototype)return null;
 const kindField=Object.getOwnPropertyDescriptor(input,'kind');
 if(kindField?.value===LIST){
  const versionField=Object.getOwnPropertyDescriptor(input,'version');
  return kindField.enumerable&&versionField?.enumerable&&versionField.value===1&&
   Reflect.ownKeys(input).length===2 ? {kind:LIST} : null;
 }
 const {kind,version,workspaceId,requestId,expectedEpoch}=input;
 if(version!==1||(kind!==GET&&!isWrite(kind))||!id(workspaceId))return null;
 if(Object.keys(input).sort().join(',')!==publicKeys[kind].join(','))return null;
 if(isWrite(kind)&&(!id(requestId)||!epoch(expectedEpoch)))return null;
 return {kind,workspaceId,requestId,expectedEpoch};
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
export function openWorkspaceGateway(path,{initial,verifyPrincipal}={}){
 if(typeof verifyPrincipal!=='function')throw TypeError('trusted_principal_verifier_required');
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
    const {id:subjectId,tenant,grants}=(await verifyPrincipal(context))??{};
    if(!id(subjectId)||!id(tenant)||!Array.isArray(grants))return denied();
    const normalize=g=>({kind:g?.kind,workspaceId:g?.workspaceId});
    if(request.kind===LIST){
     const count=grants.length;
     if(!Number.isSafeInteger(count)||count<0||count>MAX_LIST_GRANTS)return denied();
     const scoped=[];
     for(let i=0;i<count;i++)scoped.push(normalize(grants[i]));
     principal={id:subjectId,tenant,grants:scoped};
    }else principal={id:subjectId,tenant,grants:grants.map(normalize)};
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
