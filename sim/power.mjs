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
 if(!env.localAvailable||!env.policyFresh||!env.storageAvailable||env.owner!==w.owner||env.epoch!==w.epoch||!w.exclusive||env.transferPending||!env.bootGuardValid)return deny("ownership_or_health");
 if(w.mode==="movable"&&r.action!=="shutdown"&&env.currentOwnerGrant!==true)return deny("owner_grant_required");
 if(s.requests.some(q=>q.workspace===w.id&&q.status==="queued"))return deny("busy");
 if((r.action==="start"&&w.status==="running")||(r.action==="shutdown"&&w.status==="stopped")){
  // Remember successful no-ops: a retry must not become a new power action.
  s.requests.push({id:r.id,subject:subject.id,workspace:w.id,owner:w.owner,epoch:w.epoch,action:r.action,time:env.now,status:"already_satisfied"});
  return {ok:true,status:"already_satisfied"};
 }
 if((r.action==="restart"||r.action==="force_restart")&&w.status!=="running")return deny("not_running");
 if(s.requests.some(q=>q.workspace===w.id&&q.status!=="already_satisfied"&&env.now-q.time<60))return deny("cooldown");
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
 const fresh=powerState(),start={id:"noop-start",workspace:"w1",action:"start"};
 check("successful no-op has durable simulator receipt",requestPower(fresh,u,start,e).status==="already_satisfied"&&fresh.requests.length===1&&fresh.requests[0].status==="already_satisfied");
 check("no-op retry returns original receipt",requestPower(fresh,u,start,e).replayed===true&&fresh.requests.length===1);
 check("no-op ID cannot be reused for another action",requestPower(fresh,u,{...start,action:"shutdown"},e).reason==="request_conflict");
 check("no-op does not consume cooldown",requestPower(fresh,u,{...start,id:"stop",action:"shutdown"},e).status==="queued");
 fresh.requests[1].status="succeeded";fresh.workspaces[0].status="stopped";
 const retry=requestPower(fresh,u,start,{...e,now:200});
 check("delayed no-op retry never starts stopped workspace",retry.replayed===true&&retry.status==="already_satisfied"&&fresh.requests.length===2);
 const stopped={id:"noop-stop",workspace:"w1",action:"shutdown"};
 check("stopped shutdown no-op is recorded",requestPower(fresh,u,stopped,{...e,now:200}).status==="already_satisfied");
 fresh.workspaces[0].status="running";
 check("delayed shutdown retry never stops running workspace",requestPower(fresh,u,stopped,{...e,now:300}).replayed===true&&fresh.requests.length===3);
 return tests;
}

export {powerState,requestPower,runPowerTests};
