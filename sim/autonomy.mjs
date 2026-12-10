import {isProxy} from 'node:util/types';

function localState(){return {node:"n1",globalAvailable:false,localAvailable:true,storageAvailable:true,policyFresh:true,bootGuardValid:true,workspaces:[{id:"vm1",owner:"n1",epoch:1,mode:"pinned",running:true,transferPending:false,exclusiveLocalStorage:true},{id:"vm2",owner:"n1",epoch:2,mode:"movable",running:true,transferPending:false,exclusiveLocalStorage:true}],journal:[]}}

function isRecordList(items){
 if(isProxy(items)||!Array.isArray(items))return false;
 for(let i=0;i<items.length;i++){
  if(!Object.hasOwn(items,i))return false;
  const item=items[i];
  if(item===null||typeof item!=="object"||isProxy(item)||Array.isArray(item))return false;
 }
 return true;
}

function snapshotRequest(req){
 if(req===null||typeof req!=="object"||isProxy(req)||Array.isArray(req))return null;
 const snapshot=Object.create(null);
 for(const key of ["operationId","vm","epoch","authorized","action","currentOwnerGrant"]){
  const d=Object.getOwnPropertyDescriptor(req,key);
  if(!d)continue;
  if(!d.enumerable||!Object.hasOwn(d,"value"))return null;
  snapshot[key]=d.value;
 }
 return snapshot;
}

function localAction(s,req){
 const no=reason=>({ok:false,reason});
 if(s===null||typeof s!=="object"||Array.isArray(s))return no("invalid_local_state");
 req=snapshotRequest(req);
 if(!req)return no("local_auth_or_core");
 if(s.localAvailable!==true||!req||typeof req.operationId!=="string"||!req.operationId||req.authorized!==true)return no("local_auth_or_core");
 if(typeof req.vm!=="string"||!req.vm||!Number.isSafeInteger(req.epoch)||req.epoch<0||typeof s.node!=="string"||!s.node)return no("ownership");
 if(!isRecordList(s.workspaces)||!isRecordList(s.journal))return no("invalid_local_state");
 const matches=s.workspaces.filter(w=>w.id===req.vm);
 if(matches.length!==1)return no("ownership");
 const w=matches[0];
 if(w.owner!==s.node||w.epoch!==req.epoch)return no("ownership");
 if(!["inspect","stop","restart","start"].includes(req.action))return no("global_or_unsupported");
 const receipts=s.journal.filter(x=>x.id===req.operationId);
 if(receipts.length>1)return no("operation_id_conflict");
 const prev=receipts[0];
 if(prev)return prev.vm===req.vm&&prev.epoch===req.epoch&&prev.action===req.action?{ok:true,replayed:true}:no("operation_id_conflict");
 if(req.action!=="inspect"&&req.action!=="stop"){
  if(s.policyFresh!==true||s.storageAvailable!==true||s.bootGuardValid!==true||w.transferPending!==false||w.exclusiveLocalStorage!==true||!["pinned","movable"].includes(w.mode))return no("unsafe_local_start");
  if(w.mode!=="pinned"&&s.globalAvailable!==true)return no("movable_requires_authority");
  if(w.mode!=="pinned"&&req.currentOwnerGrant!==true)return no("owner_grant_required");
 }
 // Preflight both writes before changing either mutable record.
 const writesRunning=req.action!=="inspect";
 const running=Object.getOwnPropertyDescriptor(w,"running");
 const journal=s.journal;
 if(!Object.isExtensible(journal)||!Object.getOwnPropertyDescriptor(journal,"length").writable||
    journal.length===0xffffffff||
    (writesRunning&&(!running||!Object.hasOwn(running,"value")||!running.writable)))return no("invalid_local_state");
 // Ordinary arrays/records only: bypass inherited index setters and custom push.
 Object.defineProperty(journal,journal.length,{value:{id:req.operationId,vm:w.id,epoch:w.epoch,action:req.action},writable:true,enumerable:true,configurable:true});
 if(writesRunning)Object.defineProperty(w,"running",{value:req.action!=="stop"});
 return {ok:true,replayed:false};
}

function runAutonomyTests(){
 const tests=[],check=(name,ok)=>{if(!ok)throw Error(name);tests.push(name)};
 const s=localState(),r={operationId:"op1",vm:"vm1",epoch:1,authorized:true,action:"restart"};
 check("pinned local VM restarts without global quorum",localAction(s,r).ok);
 check("same operation id is idempotent",localAction(s,r).replayed&&s.journal.length===1);
 check("operation id reuse with different action rejected",!localAction(s,{...r,action:"stop"}).ok);
 check("movable VM restart blocked on partition",!localAction(s,{...r,operationId:"op2",vm:"vm2",epoch:2}).ok);
 check("movable VM may stop locally",localAction(s,{...r,operationId:"op3",vm:"vm2",epoch:2,action:"stop"}).ok);
 check("global action not exposed locally",!localAction(s,{...r,operationId:"op4",action:"migrate"}).ok);
 check("stale epoch denied",!localAction(s,{...r,operationId:"op5",epoch:0}).ok);
 check("unauthorized denied",!localAction(s,{...r,operationId:"op6",authorized:false}).ok);
 s.workspaces[0].transferPending=true;check("pending ownership transfer blocks start",!localAction(s,{...r,operationId:"op7"}).ok);
 s.workspaces[0].transferPending=false;s.bootGuardValid=false;check("fenced or uncertain boot blocks restart",!localAction(s,{...r,operationId:"op8"}).ok);
 s.bootGuardValid=true;s.storageAvailable=false;check("unavailable storage blocks start",!localAction(s,{...r,operationId:"op9"}).ok);
 s.storageAvailable=true;s.policyFresh=false;check("expired policy blocks restart",!localAction(s,{...r,operationId:"op10"}).ok);
 s.policyFresh=true;s.globalAvailable=true;check("movable VM needs live grant",!localAction(s,{...r,operationId:"op11",vm:"vm2",epoch:2}).ok);
 check("movable VM restarts with live grant",localAction(s,{...r,operationId:"op12",vm:"vm2",epoch:2,currentOwnerGrant:true}).ok);
 // Only explicit evidence admits a local mutation; malformed evidence is not authority.
 const malformed=[undefined,null,0,1,"false",{},[],false];
 for(const field of ["localAvailable","policyFresh","storageAvailable","bootGuardValid","exclusiveLocalStorage","globalAvailable"]){
  for(const value of malformed){
   const state=localState(),movable=field==="globalAvailable",ws=state.workspaces[movable?1:0];
   const target=field==="exclusiveLocalStorage"?ws:state;
   target[field]=value;
   const before=JSON.stringify(state),req={operationId:"strict",vm:ws.id,epoch:ws.epoch,authorized:true,action:"start",currentOwnerGrant:true};
   const result=localAction(state,req);
   check("explicit true required: "+field+" / "+String(value),!result.ok&&JSON.stringify(state)===before);
  }
 }
 for(const value of [undefined,null,0,1,"false",{},[],true]){
  const state=localState();state.workspaces[0].transferPending=value;
  const before=JSON.stringify(state);
  check("explicit false required: transferPending / "+String(value),!localAction(state,r).ok&&JSON.stringify(state)===before);
 }
 for(const mode of [undefined,null,"","unknown",1,{}]){
  const state=localState();state.globalAvailable=true;state.workspaces[0].mode=mode;
  const before=JSON.stringify(state);
  check("unknown ownership mode denied / "+String(mode),!localAction(state,{...r,currentOwnerGrant:true}).ok&&JSON.stringify(state)===before);
 }
 const degraded=localState();degraded.policyFresh=undefined;degraded.bootGuardValid=undefined;degraded.storageAvailable=false;
 check("degraded local stop still permitted",localAction(degraded,{...r,action:"stop"}).ok&&degraded.workspaces[0].running===false);
 check("degraded stop replay is idempotent",localAction(degraded,{...r,action:"stop"}).replayed&&degraded.journal.length===1);
 // Identity ambiguity or invalid epoch must not choose the first record.
 for(const epoch of [undefined,null,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,"1",true]){
  const state=localState();state.workspaces[0].epoch=epoch;
  const before=JSON.stringify(state);
  check("malformed epoch denied / "+String(epoch),!localAction(state,{...r,epoch}).ok&&JSON.stringify(state)===before);
 }
 for(const vm of [undefined,null,"",1,true]){
  const state=localState();state.workspaces[0].id=vm;
  const before=JSON.stringify(state);
  check("malformed VM identity denied / "+String(vm),!localAction(state,{...r,vm}).ok&&JSON.stringify(state)===before);
 }
 for(const node of [undefined,null,"",1,true]){
  const state=localState();state.node=node;state.workspaces[0].owner=node;
  const before=JSON.stringify(state);
  check("malformed owner denied / "+String(node),!localAction(state,r).ok&&JSON.stringify(state)===before);
 }
 for(const action of ["inspect","stop","start","restart"]){
  for(const owner of ["n1","n2"]){
   for(const reverse of [false,true]){
    const state=localState();state.workspaces.push({...state.workspaces[0],owner});
    if(reverse)state.workspaces.reverse();
    const before=JSON.stringify(state);
    check("ambiguous workspace denied / "+action+" / "+owner+" / "+reverse,!localAction(state,{...r,action}).ok&&JSON.stringify(state)===before);
   }
  }
 }
 for(const action of ["restart","stop"]){
  for(const reverse of [false,true]){
   const state=localState();
   localAction(state,r);
   state.journal.push({...state.journal[0],action});
   if(reverse)state.journal.reverse();
   const before=JSON.stringify(state);
   check("ambiguous receipt denied / "+action+" / "+reverse,!localAction(state,r).ok&&JSON.stringify(state)===before);
  }
 }
 const zero=localState();zero.workspaces[0].epoch=0;
 check("zero epoch remains legal",localAction(zero,{...r,epoch:0}).ok);
 const max=localState();max.workspaces[0].epoch=Number.MAX_SAFE_INTEGER;
 check("maximum safe epoch remains legal",localAction(max,{...r,epoch:Number.MAX_SAFE_INTEGER}).ok);
 // A stored matching receipt cannot make an unsupported local action successful.
 for(const action of ["migrate","delete","",undefined,null,1,true]){
  for(const stored of [false,true]){
   const state=localState(),request={...r,action};
   if(stored)state.journal.push({id:r.operationId,vm:r.vm,epoch:r.epoch,action});
   const before=JSON.stringify(state),result=localAction(state,request);
   check("unsupported action refused even with receipt / "+String(action)+" / "+stored,!result.ok&&result.reason==="global_or_unsupported"&&JSON.stringify(state)===before);
  }
 }
 for(const action of ["inspect","stop","start","restart"]){
  const state=localState(),request={...r,action};
  check("supported action still succeeds / "+action,localAction(state,request).ok);
  const before=JSON.stringify(state);
  check("supported replay still succeeds / "+action,localAction(state,request).replayed===true&&JSON.stringify(state)===before);
 }
 // Collection corruption must refuse rather than throw or silently skip a hole.
 for(const field of ["workspaces","journal"]){
  for(const action of ["inspect","stop","start","restart"]){
   for(const bad of [null,undefined,1,"record",true,{},[null],[undefined],[1],[true],["record"],[[]],Array(1)]){
    const state=localState();state[field]=bad;
    const before=JSON.stringify(state),result=localAction(state,{...r,action});
    check("malformed collection refused / "+field+" / "+action+" / "+String(bad),!result.ok&&result.reason==="invalid_local_state"&&JSON.stringify(state)===before);
   }
   for(const bad of [null,1,[],undefined]){
    const state=localState();state[field].push(bad);
    const before=JSON.stringify(state),result=localAction(state,{...r,action});
    check("malformed trailing record refused / "+field+" / "+action,!result.ok&&result.reason==="invalid_local_state"&&JSON.stringify(state)===before);
   }
  }
 }
 // Top-level records must be present and must not be arrays or primitives.
 for(const bad of [null,undefined,1,true,"state",[],Object.assign([],localState())]){
  const before=JSON.stringify(bad),result=localAction(bad,r);
  check("invalid top-level state refused",!result.ok&&result.reason==="invalid_local_state"&&JSON.stringify(bad)===before);
 }
 for(const bad of [null,undefined,1,true,"request",[],Object.assign([],r),Object.assign(()=>{},r)]){
  const state=localState(),before=JSON.stringify(state),result=localAction(state,bad);
  check("invalid top-level request refused",!result.ok&&result.reason==="local_auth_or_core"&&JSON.stringify(state)===before);
 }
 // Request authority and identity must come from the same inert own data.
 const movable={...r,vm:"vm2",epoch:2,currentOwnerGrant:true};
 for(const key of Object.keys(movable)){
  const state=localState();state.globalAvailable=true;
  const before=JSON.stringify(state);
  let hits=0;
  const getter={...movable};
  Object.defineProperty(getter,key,{enumerable:true,get(){hits++;return movable[key]}});
  check("request accessor refused / "+key,!localAction(state,getter).ok&&hits===0&&JSON.stringify(state)===before);
  const hidden={...movable};
  Object.defineProperty(hidden,key,{enumerable:false});
  check("hidden request field refused / "+key,!localAction(state,hidden).ok&&JSON.stringify(state)===before);
  const inherited=Object.assign(Object.create({[key]:movable[key]}),movable);
  delete inherited[key];
  check("inherited request field refused / "+key,!localAction(state,inherited).ok&&JSON.stringify(state)===before);
  const valid=Object.assign(Object.create(null),movable);
  check("valid own-data retry / "+key,localAction(state,valid).ok&&state.journal.length===1&&state.journal[0].vm==="vm2");
  check("valid replay / "+key,localAction(state,valid).replayed===true&&state.journal.length===1);
 }
 const proxyState=localState();proxyState.globalAvailable=true;
 const proxyBefore=JSON.stringify(proxyState);let traps=0;
 const hostile=new Proxy(movable,{get(){traps++;throw Error("get")},getOwnPropertyDescriptor(){traps++;throw Error("descriptor")}});
 check("proxy request refused without traps",!localAction(proxyState,hostile).ok&&traps===0&&JSON.stringify(proxyState)===proxyBefore);
 const revoked=Proxy.revocable(movable,{});revoked.revoke();
 check("revoked proxy request refused",!localAction(proxyState,revoked.proxy).ok&&JSON.stringify(proxyState)===proxyBefore);
 check("valid request after proxy refusal",localAction(proxyState,movable).ok&&proxyState.journal.length===1);

 // Failed journal append or a readonly running slot must not partially apply.
 for(const action of ["inspect","stop","start","restart"]){
  for(const lock of [Object.freeze,Object.seal,Object.preventExtensions,a=>Object.defineProperty(a,"length",{writable:false})]){
   const state=localState();state.workspaces[0].running=action==="stop";
   lock(state.journal);
   const before=JSON.stringify(state),res=localAction(state,{...r,action});
   check("unwritable journal refuses before mutation / "+action,!res.ok&&res.reason==="invalid_local_state"&&JSON.stringify(state)===before);
   state.journal=[];
   check("retry with writable journal / "+action,localAction(state,{...r,action}).ok&&state.journal.length===1);
   Object.freeze(state.journal);
   check("readonly journal replay / "+action,localAction(state,{...r,action}).replayed===true&&state.journal.length===1);
  }
  if(action!=="inspect"){
   const state=localState();state.workspaces[0].running=action==="stop";
   Object.defineProperty(state.workspaces[0],"running",{writable:false});
   const before=JSON.stringify(state),res=localAction(state,{...r,action});
   check("readonly running refuses without receipt / "+action,!res.ok&&res.reason==="invalid_local_state"&&JSON.stringify(state)===before);
   Object.defineProperty(state.workspaces[0],"running",{writable:true});
   check("retry writable running / "+action,localAction(state,{...r,action}).ok&&state.journal.length===1);
  }
 }
 return tests;
}

export {localState,localAction,runAutonomyTests};
