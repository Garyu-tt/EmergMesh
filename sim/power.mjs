function powerState(){return {workspaces:[{id:"w1",tenant:"t1",assigned:["u1"],owner:"n1",epoch:1,mode:"pinned",exclusive:true,status:"running"},{id:"w2",tenant:"t2",assigned:["u2"],owner:"n2",epoch:1,mode:"movable",exclusive:true,status:"running"}],requests:[]}}

function requestPower(s,subject,r,env){
 const deny=reason=>({ok:false,reason});
 if(subject?.valid!==true||!subject.id||!Array.isArray(subject.capabilities)||!r||typeof r.id!=="string"||!r.id||!Number.isFinite(env?.now))return deny("invalid_request");
 const w=s.workspaces.find(w=>w.id===r.workspace);
 if(!w||subject.tenant!==w.tenant||!w.assigned.includes(subject.id)||!subject.capabilities.includes("workspace.power."+r.action))return deny("not_authorized");
 if(!["start","shutdown","restart","force_restart"].includes(r.action))return deny("unsupported");
 if(r.action==="force_restart"&&r.confirmed!==true)return deny("confirmation_required");
 const previous=s.requests.find(q=>q.id===r.id);
 if(previous)return previous.subject===subject.id&&previous.workspace===w.id&&previous.action===r.action?{ok:true,replayed:true,status:previous.status}:deny("request_conflict");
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
 // Health evidence must be affirmative booleans, not truthy placeholders.
 for(const key of ["localAvailable","policyFresh","storageAvailable","bootGuardValid"]){
  for(const value of [false,0,1,"true","false",null,undefined,{},[]]){
   const f=powerState(),before=JSON.stringify(f);
   const result=requestPower(f,u,r,{...e,[key]:value});
   check("strict health "+key+" "+String(value),!result.ok&&result.reason==="ownership_or_health"&&JSON.stringify(f)===before);
  }
 }
 for(const value of [false,0,1,"true","false",null,undefined,{},[]]){
  const f=powerState();f.workspaces[0].exclusive=value;const before=JSON.stringify(f);
  const result=requestPower(f,u,r,e);
  check("strict exclusive "+String(value),!result.ok&&result.reason==="ownership_or_health"&&JSON.stringify(f)===before);
 }
 for(const value of [true,0,1,"true","false",null,{},[]]){
  const f=powerState(),before=JSON.stringify(f);
  const result=requestPower(f,u,r,{...e,transferPending:value});
  check("strict transfer "+String(value),!result.ok&&result.reason==="ownership_or_health"&&JSON.stringify(f)===before);
 }
 for(const value of [undefined,false]){
  const f=powerState();
  check("explicit or omitted clear transfer "+String(value),requestPower(f,u,r,{...e,transferPending:value}).status==="queued"&&f.requests.length===1);
 }
 return tests;
}

export {powerState,requestPower,runPowerTests};
