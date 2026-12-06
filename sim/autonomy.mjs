function localState(){return {node:"n1",globalAvailable:false,localAvailable:true,storageAvailable:true,policyFresh:true,bootGuardValid:true,workspaces:[{id:"vm1",owner:"n1",epoch:1,mode:"pinned",running:true,transferPending:false,exclusiveLocalStorage:true},{id:"vm2",owner:"n1",epoch:2,mode:"movable",running:true,transferPending:false,exclusiveLocalStorage:true}],journal:[]}}

function localAction(s,req){
 const no=reason=>({ok:false,reason});
 if(!s.localAvailable||!req||typeof req.operationId!=="string"||!req.operationId||req.authorized!==true)return no("local_auth_or_core");
 const w=s.workspaces.find(w=>w.id===req.vm);
 if(!w||w.owner!==s.node||w.epoch!==req.epoch)return no("ownership");
 const prev=s.journal.find(x=>x.id===req.operationId);
 if(prev)return prev.vm===req.vm&&prev.epoch===req.epoch&&prev.action===req.action?{ok:true,replayed:true}:no("operation_id_conflict");
 if(!["inspect","stop","restart","start"].includes(req.action))return no("global_or_unsupported");
 if(req.action!=="inspect"&&req.action!=="stop"){
  // Unknown placement modes are not evidence of an authorized movable workspace.
  if(w.mode!=="pinned"&&w.mode!=="movable")return no("unknown_placement_mode");
  if(!s.policyFresh||!s.storageAvailable||!s.bootGuardValid||w.transferPending||!w.exclusiveLocalStorage)return no("unsafe_local_start");
  if(w.mode!=="pinned"&&!s.globalAvailable)return no("movable_requires_authority");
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

 // An unknown placement mode must not become a movable workspace merely
 // because a live global authority and owner grant are present.
 for(const mode of [undefined,null,"", "future", 0, true, {}, ["movable"]]){
  for(const action of ["start","restart"]){
   const fresh=localState();fresh.globalAvailable=true;
   fresh.workspaces[0].mode=mode;fresh.workspaces[0].running=false;
   const before=JSON.stringify(fresh),request={...r,action,currentOwnerGrant:true};
   const result=localAction(fresh,request);
   check("unknown placement blocks "+action+" "+String(mode),!result.ok&&result.reason==="unknown_placement_mode"&&JSON.stringify(fresh)===before);
   fresh.workspaces[0].mode="movable";
   check("known mode permits exact retry "+action+" "+String(mode),localAction(fresh,request).ok&&fresh.workspaces[0].running&&fresh.journal.length===1);
  }
  for(const action of ["inspect","stop"]){
   const fresh=localState();fresh.workspaces[0].mode=mode;
   check("unknown placement allows safe "+action+" "+String(mode),localAction(fresh,{...r,action}).ok&&fresh.journal.length===1&&fresh.workspaces[0].running===(action==="inspect"));
  }
 }
 return tests;
}

export {localState,localAction,runAutonomyTests};
