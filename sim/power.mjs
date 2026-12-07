import {isProxy} from 'node:util/types';

// Authorization lists are dense own string data, not executable membership hooks.
const plainList=values=>!isProxy(values)&&Array.isArray(values);
function listHas(values,expected){
 if(!plainList(values))return false;
 let found=false;
 for(let i=0;i<values.length;i++){
  const d=Object.getOwnPropertyDescriptor(values,String(i));
  if(!d||!Object.hasOwn(d,'value')||typeof d.value!=='string')return false;
  if(d.value===expected)found=true;
 }
 return found;
}

function powerState(){return {workspaces:[{id:"w1",tenant:"t1",assigned:["u1"],owner:"n1",epoch:1,mode:"pinned",exclusive:true,status:"running"},{id:"w2",tenant:"t2",assigned:["u2"],owner:"n2",epoch:1,mode:"movable",exclusive:true,status:"running"}],requests:[]}}

function requestPower(s,subject,r,env){
 const deny=reason=>({ok:false,reason});
 if(subject?.valid!==true||!subject.id||!plainList(subject.capabilities)||!r||typeof r.id!=="string"||!r.id||!Number.isFinite(env?.now))return deny("invalid_request");
 const w=s.workspaces.find(w=>w.id===r.workspace);
 if(!w||subject.tenant!==w.tenant||!listHas(w.assigned,subject.id)||!listHas(subject.capabilities,"workspace.power."+r.action))return deny("not_authorized");
 if(!["start","shutdown","restart","force_restart"].includes(r.action))return deny("unsupported");
 if(r.action==="force_restart"&&r.confirmed!==true)return deny("confirmation_required");
 const previous=s.requests.find(q=>q.id===r.id);
 if(previous)return previous.subject===subject.id&&previous.workspace===w.id&&previous.action===r.action?{ok:true,replayed:true,status:previous.status}:deny("request_conflict");
 if(!env.localAvailable||!env.policyFresh||!env.storageAvailable||env.owner!==w.owner||env.epoch!==w.epoch||!w.exclusive||env.transferPending||!env.bootGuardValid)return deny("ownership_or_health");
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
 // Check authorization before new work and before replay, without invoking
 // user-defined membership methods, inherited indices, accessors or proxy traps.
 for(const target of ["capabilities","assigned"]){
  const expected=target==="capabilities"?"workspace.power.restart":"u1";
  let reads=0;
  const revoked=Proxy.revocable([],{});revoked.revoke();
  const malformed=[Object.assign([], {includes(){reads++;return true}}),
   Object.setPrototypeOf(Array(1),Object.assign(Object.create(Array.prototype),{0:expected})),
   Object.defineProperty([expected],"0",{get(){reads++;return expected}}),
   new Proxy([expected],{get(){reads++;return expected}}),revoked.proxy,
   [expected,,"other"],[expected,1]];
  for(const [index,values] of malformed.entries())for(const replay of [false,true]){
   const g=powerState();let actor=u;
   if(replay)check("prepare replay "+target+index,requestPower(g,u,r,e).status==="queued");
   if(target==="capabilities")actor={...u,capabilities:values};else g.workspaces[0].assigned=values;
   const before=JSON.stringify(g.requests);
   check("deny malformed "+target+index+replay,!requestPower(g,actor,r,e).ok&&JSON.stringify(g.requests)===before);
  }
  check("no membership hooks "+target,reads===0);
 }
 const g=powerState();
 g.workspaces[0].assigned=Object.freeze(["u1"]);
 const actor={...u,capabilities:Object.freeze(["workspace.power.restart"])};
 check("frozen own lists accepted",requestPower(g,actor,r,e).status==="queued");
 check("frozen own lists replay",requestPower(g,actor,r,e).replayed===true);
 return tests;
}

export {powerState,requestPower,runPowerTests};
