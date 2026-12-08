function localState(){return {node:"n1",globalAvailable:false,localAvailable:true,storageAvailable:true,policyFresh:true,bootGuardValid:true,workspaces:[{id:"vm1",owner:"n1",epoch:1,mode:"pinned",running:true,transferPending:false,exclusiveLocalStorage:true},{id:"vm2",owner:"n1",epoch:2,mode:"movable",running:true,transferPending:false,exclusiveLocalStorage:true}],journal:[]}}

function localAction(s,req){
 const no=reason=>({ok:false,reason});
 if(s.localAvailable!==true||!req||typeof req.operationId!=="string"||!req.operationId||req.authorized!==true)return no("local_auth_or_core");
 if(typeof req.vm!=="string"||!req.vm)return no("ownership");
 const matches=s.workspaces.filter(w=>w.id===req.vm);
 if(matches.length!==1)return no("ownership");
 const w=matches[0];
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
 // Ambiguous workspace identity must never select a first matching owner or replay.
 for(const action of ["inspect","stop","start","restart"]){
  for(const owner of ["n1","n2"]){
   for(const reversed of [false,true]){
    const state=localState(),ws=state.workspaces[0];
    const req={...r,action};
    check("unique identity positive "+action,localAction(state,req).ok);
    const duplicate={...ws,owner,running:!ws.running};
    if(reversed)state.workspaces.unshift(duplicate);else state.workspaces.push(duplicate);
    const before=JSON.stringify(state);
    check("ambiguous identity rejects replay "+action+"/"+owner+"/"+reversed,
     localAction(state,req).reason==="ownership"&&JSON.stringify(state)===before);
    check("ambiguous identity rejects fresh "+action+"/"+owner+"/"+reversed,
     localAction(state,{...req,operationId:"fresh"}).reason==="ownership"&&JSON.stringify(state)===before);
   }
  }
 }
 for(const vm of [undefined,null,"",0,true,{}]){
  const state=localState();state.workspaces[0].id=vm;
  const before=JSON.stringify(state);
  check("invalid identity rejected "+String(vm),localAction(state,{...r,vm}).reason==="ownership"&&JSON.stringify(state)===before);
 }
 return tests;
}

export {localState,localAction,runAutonomyTests};
