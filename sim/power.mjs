function powerState(){return {workspaces:[{id:"w1",tenant:"t1",assigned:["u1"],owner:"n1",epoch:1,mode:"pinned",exclusive:true,status:"running"},{id:"w2",tenant:"t2",assigned:["u2"],owner:"n2",epoch:1,mode:"movable",exclusive:true,status:"running"}],requests:[]}}

function requestPower(s,subject,r,env){
 const deny=reason=>({ok:false,reason});
 if(subject?.valid!==true||!subject.id||!Array.isArray(subject.capabilities)||!r||typeof r.id!=="string"||!r.id||!Number.isFinite(env?.now))return deny("invalid_request");
 const w=s.workspaces.find(w=>w.id===r.workspace);
 if(!w||subject.tenant!==w.tenant||!w.assigned.includes(subject.id)||!subject.capabilities.includes("workspace.power."+r.action))return deny("not_authorized");
 if(!["start","shutdown","restart","force_restart"].includes(r.action))return deny("unsupported");
 if(r.action==="force_restart"&&r.confirmed!==true)return deny("confirmation_required");
 const previous=s.requests.find(q=>q.id===r.id);
 if(previous)return previous.subject===subject.id&&previous.workspace===w.id&&previous.action===r.action&&previous.owner===w.owner&&previous.epoch===w.epoch?{ok:true,replayed:true,status:previous.status}:deny("request_conflict");
 if(env.localAvailable!==true||env.policyFresh!==true||env.storageAvailable!==true||env.owner!==w.owner||env.epoch!==w.epoch||w.exclusive!==true||(env.transferPending!==undefined&&env.transferPending!==false)||env.bootGuardValid!==true)return deny("ownership_or_health");
 if(w.mode==="movable"&&r.action!=="shutdown"&&env.currentOwnerGrant!==true)return deny("owner_grant_required");
 if(s.requests.some(q=>q.workspace===w.id&&["queued","reconcile_required"].includes(q.status)))return deny("busy");
 if((r.action==="start"&&w.status==="running")||(r.action==="shutdown"&&w.status==="stopped"))return {ok:true,status:"already_satisfied"};
 if((r.action==="restart"||r.action==="force_restart")&&w.status!=="running")return deny("not_running");
 if(s.requests.some(q=>q.workspace===w.id&&env.now-q.time<60))return deny("cooldown");
 s.requests.push({id:r.id,subject:subject.id,workspace:w.id,owner:w.owner,epoch:w.epoch,action:r.action,time:env.now,status:"queued"});return {ok:true,status:"queued"};
}

function runPowerTests(){
 const s=powerState(),u={id:"u1",tenant:"t1",valid:true,capabilities:["workspace.power.start","workspace.power.shutdown","workspace.power.restart","workspace.power.force_restart"]},r={id:"a",workspace:"w1",action:"restart"},e={now:100,localAvailable:true,policyFresh:true,storageAvailable:true,owner:"n1",epoch:1,bootGuardValid:true};const tests=[],check=(n,v)=>{if(!v)throw Error(n);tests.push(n)};
 check("cross-tenant denied",!requestPower(s,u,{...r,workspace:"w2"},e).ok);
 check("unassigned denied",!requestPower(s,{...u,id:"other"},r,e).ok);
 check("capability required",!requestPower(s,{...u,capabilities:[]},r,e).ok);
 check("force confirmation required",!requestPower(s,u,{...r,action:"force_restart"},e).ok);
 check("stale epoch denied",!requestPower(s,u,r,{...e,epoch:0}).ok);
 check("pending transfer denied",!requestPower(s,u,r,{...e,transferPending:true}).ok);
 for(const field of ["localAvailable","policyFresh","storageAvailable","bootGuardValid"]){
  for(const value of [undefined,null,false,0,1,"false",{}]){
   const before=JSON.stringify(s);
   check("strict "+field+" "+String(value),requestPower(s,u,r,{...e,[field]:value}).reason==="ownership_or_health"&&JSON.stringify(s)===before);
  }
 }
 for(const value of [null,0,"",true,1,"false",{}]){
  const before=JSON.stringify(s);
  check("transfer state "+String(value),requestPower(s,u,r,{...e,transferPending:value}).reason==="ownership_or_health"&&JSON.stringify(s)===before);
 }
 for(const value of [undefined,null,false,1,"true",{}]){
  const isolated=powerState();isolated.workspaces[0].exclusive=value;
  const before=JSON.stringify(isolated);
  check("exclusive proof "+String(value),requestPower(isolated,u,r,e).reason==="ownership_or_health"&&JSON.stringify(isolated)===before);
 }
 check("explicit no transfer",requestPower(powerState(),u,r,{...e,transferPending:false}).status==="queued");
 check("pinned workspace restart independent of global plane",requestPower(s,u,r,e).status==="queued");
 check("request retry idempotent",requestPower(s,u,r,e).replayed);
 check("conflicting retry denied",!requestPower(s,u,{...r,action:"shutdown"},e).ok);
 check("concurrent action denied",!requestPower(s,u,{...r,id:"b"},e).ok);
 s.requests[0].status="succeeded";
 check("cooldown prevents restart storm",!requestPower(s,u,{...r,id:"b"},{...e,now:120}).ok);
 check("restart after cooldown accepted",requestPower(s,u,{...r,id:"b"},{...e,now:161}).ok);
 const u2={...u,id:"u2",tenant:"t2"},r2={id:"c",workspace:"w2",action:"restart"},e2={...e,owner:"n2"};
 check("movable restart requires grant",!requestPower(s,u2,r2,e2).ok);
 check("movable restart with grant",requestPower(s,u2,r2,{...e2,currentOwnerGrant:true}).ok);
 const f=powerState();
 check("initial power request queued",requestPower(f,u,r,e).status==="queued");
 f.requests[0].status="reconcile_required";
 const before=JSON.stringify(f);
 check("replay exposes unresolved status",requestPower(f,u,r,e).status==="reconcile_required");
 for(const action of ["start","shutdown","restart","force_restart"]){
  const denied=requestPower(f,u,{id:"next-"+action,workspace:"w1",action,confirmed:true},{...e,now:200});
  check("unreconciled power blocks "+action,!denied.ok&&denied.reason==="busy"&&JSON.stringify(f)===before);
 }
 check("other workspace remains available",requestPower(f,u2,r2,{...e2,now:200,currentOwnerGrant:true}).status==="queued");
 f.requests[0].status="succeeded";
 check("new request after reconciliation",requestPower(f,u,{...r,id:"next"},{...e,now:200}).status==="queued");
 // A queued receipt belongs to the ownership generation that admitted it.
 for(const change of [{epoch:2},{owner:"n3"},{owner:"n3",epoch:2}]){
  const state=powerState();
  check("original request queued",requestPower(state,u,r,e).status==="queued");
  check("same ownership retry",requestPower(state,u,r,e).replayed===true);
  Object.assign(state.workspaces[0],change);
  const before=JSON.stringify(state);
  for(const env of [e,{...e,...change}]){
   const result=requestPower(state,u,r,env);
   check("previous ownership receipt conflicts",!result.ok&&result.reason==="request_conflict"&&JSON.stringify(state)===before);
  }
 }
 for(const change of [{epoch:2},{owner:"n3"},{owner:"n3",epoch:2}]){
  const state=powerState();
  check("admit before ownership change",requestPower(state,u,r,e).status==="queued");
  state.requests[0].status="reconcile_required";
  Object.assign(state.workspaces[0],change);
  const current={...e,...change,now:200},before=JSON.stringify(state);
  const replay=requestPower(state,u,r,current);
  check("old generation replay refused",!replay.ok&&replay.reason==="request_conflict"&&JSON.stringify(state)===before);
  for(const action of ["start","shutdown","restart","force_restart"]){
   const result=requestPower(state,u,{id:"next-"+action,workspace:"w1",action,confirmed:true},current);
   check("new generation waits for reconciliation",!result.ok&&result.reason==="busy"&&JSON.stringify(state)===before);
  }
  state.requests[0].status="succeeded";
  check("new generation may act after reconciliation",requestPower(state,u,{...r,id:"next"},current).status==="queued");
 }
 // Global request IDs must not disclose another workspace's receipt, even
 // if both tenants happen to use the same principal ID and placement.
 for(const status of ["queued","reconcile_required","succeeded","failed"]){
  const state=powerState();
  state.workspaces[1].assigned=[u.id];
  state.workspaces[1].owner=e.owner;
  const other={...u,tenant:"t2"},otherEnv={...e,currentOwnerGrant:true,now:200};
  check("collision fixture admitted "+status,requestPower(state,u,r,e).status==="queued");
  state.requests[0].status=status;
  const before=JSON.stringify(state);
  const collision=requestPower(state,other,{...r,workspace:"w2"},otherEnv);
  check("cross-workspace receipt conflict "+status,!collision.ok&&collision.reason==="request_conflict"&&JSON.stringify(state)===before);
  const denied=requestPower(state,other,r,otherEnv);
  check("cross-tenant original target denied "+status,!denied.ok&&denied.reason==="not_authorized"&&JSON.stringify(state)===before);
  check("original receipt preserved "+status,requestPower(state,u,r,e).status===status&&JSON.stringify(state)===before);
  check("independent request admitted "+status,requestPower(state,other,{...r,id:"other",workspace:"w2"},otherEnv).status==="queued"&&state.requests.length===2);
 }
 return tests;
}

export {powerState,requestPower,runPowerTests};
