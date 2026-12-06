function localState(){return {node:"n1",globalAvailable:false,localAvailable:true,storageAvailable:true,policyFresh:true,bootGuardValid:true,workspaces:[{id:"vm1",owner:"n1",epoch:1,mode:"pinned",running:true,transferPending:false,exclusiveLocalStorage:true},{id:"vm2",owner:"n1",epoch:2,mode:"movable",running:true,transferPending:false,exclusiveLocalStorage:true}],journal:[]}}

function localAction(s,req){
 const no=reason=>({ok:false,reason});
 if(s.localAvailable!==true||!req||typeof req.operationId!=="string"||!req.operationId||req.authorized!==true)return no("local_auth_or_core");
 const w=s.workspaces.find(w=>w.id===req.vm);
 if(!w||w.owner!==s.node||w.epoch!==req.epoch)return no("ownership");
 const prev=s.journal.find(x=>x.id===req.operationId);
 if(prev)return prev.vm===req.vm&&prev.epoch===req.epoch&&prev.action===req.action?{ok:true,replayed:true}:no("operation_id_conflict");
 if(!["inspect","stop","restart","start"].includes(req.action))return no("global_or_unsupported");
 if(req.action!=="inspect"&&req.action!=="stop"){
  if(s.policyFresh!==true||s.storageAvailable!==true||s.bootGuardValid!==true||w.transferPending!==false||w.exclusiveLocalStorage!==true||!["pinned","movable"].includes(w.mode))return no("unsafe_local_start");
  if(w.mode!=="pinned"&&s.globalAvailable!==true)return no("movable_requires_authority");
  if(w.mode!=="pinned"&&req.currentOwnerGrant!==true)return no("owner_grant_required");
 }
 if(req.action==="stop")w.running=false;
 if(req.action==="start"||req.action==="restart")w.running=true;
 s.journal.push({id:req.operationId,vm:w.id,epoch:w.epoch,action:req.action});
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

 const malformed=[1,"true",{},[],null,undefined];
 for(const key of ["localAvailable","policyFresh","storageAvailable","bootGuardValid"]){
  for(const value of malformed){
   const fresh=localState();fresh[key]=value;const before=JSON.stringify(fresh);
   check("malformed "+key+" denied "+String(value),!localAction(fresh,r).ok&&JSON.stringify(fresh)===before);
  }
 }
 for(const key of ["transferPending","exclusiveLocalStorage","mode"]){
  for(const value of malformed){
   const fresh=localState();fresh.workspaces[0][key]=value;const before=JSON.stringify(fresh);
   check("malformed "+key+" denied "+String(value),!localAction(fresh,r).ok&&JSON.stringify(fresh)===before);
  }
 }
 for(const value of malformed){
  const fresh=localState();fresh.globalAvailable=value;const before=JSON.stringify(fresh);
  check("malformed global evidence denied "+String(value),!localAction(fresh,{...r,vm:"vm2",epoch:2,currentOwnerGrant:true}).ok&&JSON.stringify(fresh)===before);
 }
 const unknown=localState();unknown.globalAvailable=true;unknown.workspaces[0].mode="unknown";
 check("unknown mode denied",!localAction(unknown,{...r,currentOwnerGrant:true}).ok&&unknown.journal.length===0);
 const safeStop=localState();safeStop.policyFresh=null;
 check("stop still available with local authority",localAction(safeStop,{...r,action:"stop"}).ok&&!safeStop.workspaces[0].running);
 const safeInspect=localState();safeInspect.storageAvailable=null;
 check("inspect still available with local authority",localAction(safeInspect,{...r,action:"inspect"}).ok);
 return tests;
}

export {localState,localAction,runAutonomyTests};
