function localState(){return {node:"n1",globalAvailable:false,localAvailable:true,storageAvailable:true,policyFresh:true,bootGuardValid:true,workspaces:[{id:"vm1",owner:"n1",epoch:1,mode:"pinned",running:true,transferPending:false,exclusiveLocalStorage:true},{id:"vm2",owner:"n1",epoch:2,mode:"movable",running:true,transferPending:false,exclusiveLocalStorage:true}],journal:[]}}

function localAction(s,req){
 const no=reason=>({ok:false,reason});
 if(s.localAvailable!==true||!req||typeof req.operationId!=="string"||!req.operationId||req.authorized!==true)return no("local_auth_or_core");
 // Ambiguous local authority must not select the first matching record.
 const targets=s.workspaces.filter(w=>w.id===req.vm);
 if(targets.length!==1)return no("ownership");
 const w=targets[0];
 if(!w||w.owner!==s.node||!Number.isSafeInteger(w.epoch)||w.epoch<1||w.epoch!==req.epoch)return no("ownership");
 const history=s.journal.filter(x=>x.id===req.operationId);
 if(history.length>1)return no("operation_id_conflict");
 const prev=history[0];
 if(prev)return prev.vm===req.vm&&prev.epoch===req.epoch&&prev.action===req.action?{ok:true,replayed:true}:no("operation_id_conflict");
 if(!["inspect","stop","restart","start"].includes(req.action))return no("global_or_unsupported");
 if(req.action!=="inspect"&&req.action!=="stop"){
  if(w.mode!=="pinned"&&w.mode!=="movable")return no("unknown_placement_mode");
  if(s.policyFresh!==true||s.storageAvailable!==true||s.bootGuardValid!==true||w.transferPending!==false||w.exclusiveLocalStorage!==true)return no("unsafe_local_start");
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
 // Reject ambiguity in both record orders, without altering state or journal.
 for(const owner of ["n1","n2"])for(const reverse of [false,true]){
  for(const action of ["inspect","stop","start","restart"]){
   const fresh=localState();fresh.workspaces.push({...fresh.workspaces[0],owner});
   if(reverse)fresh.workspaces.reverse();
   const before=JSON.stringify(fresh);
   const outcome=localAction(fresh,{...r,action});
   check("ambiguous workspace "+owner+" "+reverse+" "+action,!outcome.ok&&outcome.reason==="ownership"&&JSON.stringify(fresh)===before);
  }
 }
 for(const action of ["restart","stop"])for(const reverse of [false,true]){
  const fresh=localState();localAction(fresh,r);
  fresh.journal.push({...fresh.journal[0],action});
  if(reverse)fresh.journal.reverse();
  const before=JSON.stringify(fresh),outcome=localAction(fresh,r);
  check("ambiguous journal "+action+" "+reverse,!outcome.ok&&outcome.reason==="operation_id_conflict"&&JSON.stringify(fresh)===before);
 }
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
 for(const epoch of [undefined,null,false,"1",0,-1,1.5,Infinity,Number.MAX_SAFE_INTEGER+1]){
  const bad=localState();bad.workspaces[0].epoch=epoch;
  const before=JSON.stringify(bad);
  check("invalid matching epoch refused: "+String(epoch),localAction(bad,{...r,epoch}).reason==="ownership"&&JSON.stringify(bad)===before);
 }
 const max=localState();max.workspaces[0].epoch=Number.MAX_SAFE_INTEGER;
 check("maximum safe epoch remains valid",localAction(max,{...r,epoch:Number.MAX_SAFE_INTEGER}).ok&&max.journal[0].epoch===Number.MAX_SAFE_INTEGER);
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
 // Cross-check all combinations of independent start guards. A denied
 // start must leave both the target and the other workspace untouched.
 for(const mode of ["pinned","movable"])for(const action of ["start","restart"]){
  for(let mask=0;mask<128;mask++){
   const fresh=localState(),w=fresh.workspaces[0];w.mode=mode;w.running=false;
   fresh.policyFresh=Boolean(mask&1);fresh.storageAvailable=Boolean(mask&2);
   fresh.bootGuardValid=Boolean(mask&4);w.transferPending=!(mask&8);
   w.exclusiveLocalStorage=Boolean(mask&16);fresh.globalAvailable=Boolean(mask&32);
   const request={...r,action,currentOwnerGrant:Boolean(mask&64)};
   const expected=(mask&31)===31&&(mode==="pinned"||(mask&96)===96);
   const before=JSON.stringify(fresh),other=JSON.stringify(fresh.workspaces[1]);
   const result=localAction(fresh,request);
   check("local start guards "+mode+" "+action+" "+mask,result.ok===expected&&
    (expected?w.running&&fresh.journal.length===1&&JSON.stringify(fresh.workspaces[1])===other:
     JSON.stringify(fresh)===before));
   if(!expected){
    fresh.policyFresh=fresh.storageAvailable=fresh.bootGuardValid=fresh.globalAvailable=true;
    w.transferPending=false;w.exclusiveLocalStorage=true;
    check("local start retry "+mode+" "+action+" "+mask,localAction(fresh,{...request,currentOwnerGrant:true}).ok&&w.running&&fresh.journal.length===1);
   }
  }
 }
 return tests;
}

export {localState,localAction,runAutonomyTests};
