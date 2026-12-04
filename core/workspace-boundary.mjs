import {ControlStore} from './store.mjs';

const CAP = Object.freeze({read:'workspace.read',freeze:'workspace.freeze'});
const key = value=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(value);
const number = value=>Number.isSafeInteger(value) && value>=0;
const deny = reason=>({ok:false,reason});
const object = value=>value!==null && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype;
function shape(value,fields){
 return object(value) && Object.keys(value).length===fields.length && fields.every(f=>Object.hasOwn(value,f));
}
function decode(text){
 if(typeof text!=='string'||text.length>1024||Buffer.byteLength(text)>1024)return null;
 try{
  const x=JSON.parse(text);
  if(!object(x)||x.version!==1||!key(x.workspace))return null;
  if(x.action==='read' && shape(x,['version','action','workspace']))return x;
  if(x.action==='freeze' && shape(x,['version','action','workspace','operation','expectedVersion']) &&
    key(x.operation) && number(x.expectedVersion))return x;
 }catch{}
 return null;
}
function claims(raw){
 if(!object(raw)||!key(raw.id)||!key(raw.tenant)||!Array.isArray(raw.capabilities)||raw.capabilities.length>32||
    !Array.isArray(raw.workspaces)||raw.workspaces.length>1024||!raw.workspaces.every(key))return null;
 return {id:raw.id,tenant:raw.tenant,capabilities:new Set(raw.capabilities),workspaces:new Set(raw.workspaces)};
}
function getWorkspace(state,id,tenant){
 if(!object(state?.workspaces)||!Object.hasOwn(state.workspaces,id))return null;
 const w=state.workspaces[id];
 return object(w)&&w.tenant===tenant&&typeof w.active==='boolean'&&number(w.version)?w:null;
}
const allowed=(who,cap,id)=>who.capabilities.has(cap)&&who.workspaces.has(id);
function freeze(state,kind,args,who){
 if(kind!==CAP.freeze)return deny('unavailable');
 const w=getWorkspace(state,args.workspace,who.tenant);
 if(!w||!w.active||w.version!==args.expectedVersion||w.version===Number.MAX_SAFE_INTEGER)return deny('precondition');
 w.version++;
 w.active=false;
 return {ok:true,workspace:args.workspace,active:false,version:w.version};
}

// Only the host gets this object. Its transport may expose dispatch, not close or the store.
// verifyIdentity is a trusted synchronous host dependency, never supplied by the request.
export function openWorkspaceBoundary(path,{initial,verifyIdentity}){
 if(typeof verifyIdentity!=='function')throw Error('trusted_identity_required');
 const store=new ControlStore(path,{
  initial,
  authorize:(who,req,state)=>req.kind===CAP.freeze && allowed(who,CAP.freeze,req.args.workspace) &&
   getWorkspace(state,req.args.workspace,who.tenant)!==null,
  transition:freeze
 });
 return Object.freeze({
  dispatch(context,text){
   const req=decode(text);
   if(!req)return deny('invalid_request');
   let who;
   try{who=claims(verifyIdentity(context))}catch{return deny('denied')}
   if(!who||!allowed(who,CAP[req.action],req.workspace))return deny('denied');
   const snap=store.snapshot();
   const w=getWorkspace(snap.state,req.workspace,who.tenant);
   if(!w)return deny('denied');
   if(req.action==='read')return {ok:true,workspace:req.workspace,active:w.active,version:w.version};
   const result=store.execute(who,{
    id:JSON.stringify([who.tenant,who.id,req.operation]),
    kind:CAP.freeze,
    expectedRevision:snap.revision,
    args:{workspace:req.workspace,expectedVersion:req.expectedVersion}
   });
   if(result.ok)return {ok:true,workspace:result.result.workspace,active:result.result.active,
    version:result.result.version,replayed:result.replayed===true};
   if(result.reason==='authorization')return deny('denied');
   if(result.reason==='revision_conflict')return deny('retry');
   if(result.reason==='id_conflict')return deny('id_conflict');
   return deny('precondition');
  },
  close(){store.close()}
 });
}
