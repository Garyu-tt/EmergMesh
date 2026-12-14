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

// Snapshot only the authorization inputs; never execute a caller's getter or proxy.
function powerInput(value,fields){
 if(!value||typeof value!=="object"||isProxy(value))return null;
 const proto=Object.getPrototypeOf(value);
 if(proto!==Object.prototype&&proto!==null)return null;
 const copy=Object.create(null);
 for(const field of fields){
  const d=Object.getOwnPropertyDescriptor(value,field);
  if(!d)continue;
  if(!d.enumerable||!Object.hasOwn(d,"value"))return null;
  copy[field]=d.value;
 }
 return copy;
}

function requestPower(s,subject,r,env){
 const deny=reason=>({ok:false,reason});
 subject=powerInput(subject,["valid","id","tenant","capabilities"]);
 r=powerInput(r,["id","workspace","action","confirmed"]);
 env=powerInput(env,["now","localAvailable","policyFresh","storageAvailable","owner","epoch","bootGuardValid","transferPending","currentOwnerGrant"]);
 if(!subject||!r||!env)return deny("invalid_request");
 if(subject?.valid!==true||typeof subject.id!=="string"||!subject.id||typeof subject.tenant!=="string"||!subject.tenant||!plainList(subject.capabilities)||!r||typeof r.id!=="string"||!r.id||typeof r.workspace!=="string"||!r.workspace||typeof r.action!=="string"||!Number.isFinite(env?.now))return deny("invalid_request");
 const workspaces=s.workspaces.filter(w=>w.id===r.workspace);
 if(workspaces.length!==1)return deny("not_authorized");
 const w=workspaces[0];
 if(!w||subject.tenant!==w.tenant||!listHas(w.assigned,subject.id)||!listHas(subject.capabilities,"workspace.power."+r.action))return deny("not_authorized");
 if(!["start","shutdown","restart","force_restart"].includes(r.action))return deny("unsupported");
 if(r.action==="force_restart"&&r.confirmed!==true)return deny("confirmation_required");
 if(typeof w.owner!=="string"||!w.owner||!Number.isSafeInteger(w.epoch)||w.epoch<0)return deny("ownership_or_health");
 const matches=s.requests.filter(q=>q.id===r.id);
 if(matches.length>1)return deny("request_conflict");
 const previous=matches[0];
 if(previous)return previous.tenant===subject.tenant&&previous.subject===subject.id&&previous.workspace===w.id&&previous.action===r.action&&previous.owner===w.owner&&previous.epoch===w.epoch&&["queued","reconcile_required","succeeded","failed","already_satisfied"].includes(previous.status)?{ok:true,replayed:true,status:previous.status}:deny("request_conflict");
 if(env.localAvailable!==true||env.policyFresh!==true||env.storageAvailable!==true||env.owner!==w.owner||env.epoch!==w.epoch||w.exclusive!==true||(Object.hasOwn(env,"transferPending")&&env.transferPending!==false)||env.bootGuardValid!==true)return deny("ownership_or_health");
 if(!["pinned","movable"].includes(w.mode)||!["running","stopped"].includes(w.status))return deny("placement_state");
 if(w.mode==="movable"&&r.action!=="shutdown"&&env.currentOwnerGrant!==true)return deny("owner_grant_required");
 if(s.requests.some(q=>q.workspace===w.id&&!["succeeded","failed","already_satisfied"].includes(q.status)))return deny("busy");
 if((r.action==="start"&&w.status==="running")||(r.action==="shutdown"&&w.status==="stopped")){
  // Remember successful no-ops: a retry must not become a new power action.
  s.requests.push({id:r.id,tenant:subject.tenant,subject:subject.id,workspace:w.id,owner:w.owner,epoch:w.epoch,action:r.action,time:env.now,status:"already_satisfied"});
  return {ok:true,status:"already_satisfied"};
 }
 if((r.action==="restart"||r.action==="force_restart")&&w.status!=="running")return deny("not_running");
 if(s.requests.some(q=>q.workspace===w.id&&q.status!=="already_satisfied"&&(!Number.isFinite(q.time)||env.now-q.time<60)))return deny("cooldown");
 s.requests.push({id:r.id,tenant:subject.tenant,subject:subject.id,workspace:w.id,owner:w.owner,epoch:w.epoch,action:r.action,time:env.now,status:"queued"});return {ok:true,status:"queued"};
}

// Admission and replay must never execute environment evidence getters or proxies.
function environmentRegression(){
 const u={id:"u1",tenant:"t1",valid:true,capabilities:["workspace.power.restart"]};
 const r={id:"env-test",workspace:"w1",action:"restart"};
 const e={now:100,localAvailable:true,policyFresh:true,storageAvailable:true,owner:"n1",epoch:1,bootGuardValid:true,transferPending:false,currentOwnerGrant:true};
 const checks=[];
 const check=(n,v)=>{if(!v)throw Error(n);checks.push(n)};
 for(const replay of [false,true]){
  const state=powerState();
  if(replay)check("prepare environment replay",requestPower(state,u,r,e).status==="queued");
  const before=JSON.stringify(state);
  let reads=0;
  for(const field of Object.keys(e)){
   const getter=Object.defineProperty({...e},field,{enumerable:true,get(){reads++;return e[field]}});
   const hidden=Object.defineProperty({...e},field,{enumerable:false,value:e[field]});
   const inherited={...e};delete inherited[field];Object.setPrototypeOf(inherited,{[field]:e[field]});
   for(const bad of [getter,hidden,inherited]){
    check("invalid environment evidence "+field,requestPower(state,u,r,bad).reason==="invalid_request"&&reads===0&&JSON.stringify(state)===before);
   }
  }
  const live=new Proxy(e,{get(){reads++;throw Error("get")},getPrototypeOf(){reads++;throw Error("proto")},getOwnPropertyDescriptor(){reads++;throw Error("descriptor")}});
  const revoked=Proxy.revocable(e,{});revoked.revoke();
  for(const bad of [live,revoked.proxy,null,[]]){
   check("malformed environment refused",requestPower(state,u,r,bad).reason==="invalid_request"&&reads===0&&JSON.stringify(state)===before);
  }
  const inert=Object.freeze(Object.assign(Object.create(null),e));
  const result=requestPower(state,u,r,inert);
  check("valid environment accepted",result.ok===true&&(replay?result.replayed===true:result.status==="queued"));
  check("single receipt",state.requests.length===1);
 }
 return checks;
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
 // Action identifiers are data, not coercible values. Refusal must not execute
 // caller-provided coercion or leave a queued request.
 for(const action of [null,undefined,7,true,["restart"],Symbol("restart"),{toString(){throw Error("unexpected coercion")}}]){
  const fresh=powerState(),before=JSON.stringify(fresh);
  const rejected=requestPower(fresh,u,{...r,action},e);
  check("non-string power action refused atomically",!rejected.ok&&rejected.reason==="invalid_request"&&JSON.stringify(fresh)===before);
  check("valid retry after invalid action",requestPower(fresh,u,r,e).status==="queued");
 }
 // A no-op receipt is bound to its original ownership generation, too.
 for(const change of [{epoch:2},{owner:"n3"},{owner:"n3",epoch:2}]){
  const state=powerState(),start={id:"noop",workspace:"w1",action:"start"};
  check("initial no-op",requestPower(state,u,start,e).status==="already_satisfied");
  Object.assign(state.workspaces[0],change);
  const before=JSON.stringify(state);
  check("old no-op generation refused",requestPower(state,u,start,{...e,...change,now:200}).reason==="request_conflict"&&JSON.stringify(state)===before);
  check("fresh shutdown not throttled by no-op",requestPower(state,u,{...start,id:"shutdown",action:"shutdown"},{...e,...change,now:101}).status==="queued");
 }
 {
 // A queued action and its cooldown belong to the workspace, not the owner or tenant.
 for(const sameTenant of [false,true])for(const sameOwner of [false,true]){
  const fresh=powerState(),w=fresh.workspaces[1];
  if(sameTenant)w.tenant=u.tenant;
  if(sameOwner)w.owner=e.owner;
  const second={...u,id:"u2",tenant:w.tenant},secondEnv={...e,owner:w.owner,currentOwnerGrant:true};
  const other={id:"other",workspace:w.id,action:"restart"};
  check("first workspace queued",requestPower(fresh,u,r,e).status==="queued");
  check("other workspace queued independently",requestPower(fresh,second,other,secondEnv).status==="queued");
  check("both requests present",fresh.requests.length===2);
  fresh.requests[0].status="succeeded";
  const before=JSON.stringify(fresh);
  check("first workspace cooldown",requestPower(fresh,u,{...r,id:"first-next"},{...e,now:159}).reason==="cooldown"&&JSON.stringify(fresh)===before);
  check("other workspace still busy",requestPower(fresh,second,{...other,id:"other-next"},{...secondEnv,now:161}).reason==="busy"&&JSON.stringify(fresh)===before);
  check("first workspace resumes despite other queue",requestPower(fresh,u,{...r,id:"first-next"},{...e,now:160}).status==="queued");
  check("other request remains intact",fresh.requests.length===3&&fresh.requests[1].id==="other"&&fresh.requests[1].status==="queued");
 }

 }
 {
 const timed=powerState();
 const first=requestPower(timed,u,r,e);check("cooldown baseline queued",first.status==="queued");
 timed.requests[0].status="succeeded";
 const snapshot=JSON.stringify(timed);
 for(const now of [99,100,159]) {
  const denied=requestPower(timed,u,{...r,id:"next"},{...e,now});
  check("cooldown refusal at "+now,denied.reason==="cooldown"&&JSON.stringify(timed)===snapshot);
 }
 const retry=requestPower(timed,u,r,{...e,now:159});
 check("historical retry does not extend cooldown",retry.replayed===true&&JSON.stringify(timed)===snapshot);
 const other=requestPower(timed,u2,r2,{...e2,now:159,currentOwnerGrant:true});
 check("cooldown is scoped to the workspace",other.status==="queued"&&timed.requests.length===2);
 check("exact 60 second boundary permits a new request",requestPower(timed,u,{...r,id:"next"},{...e,now:160}).status==="queued"&&timed.requests.length===3);
 const queuedSnapshot=JSON.stringify(timed);
 check("queued operation remains interlocked after cooldown",requestPower(timed,u,{...r,id:"later"},{...e,now:221}).reason==="busy"&&JSON.stringify(timed)===queuedSnapshot);

 }
 // Receipt identity includes the tenant even if principal IDs and placement are reused.
 for(const action of ["restart","start"])for(const status of (action==="restart"?["queued","reconcile_required","succeeded","failed"]:["already_satisfied"])){
  const state=powerState(),req={...r,action};
  const accepted=requestPower(state,u,req,e);
  check("receipt admitted",accepted.ok);
  state.requests[0].status=status;
  check("same tenant replay",requestPower(state,u,req,e).replayed===true);
  state.workspaces[0].tenant="t2";
  const other={...u,tenant:"t2"},snapshot=JSON.stringify(state);
  check("old tenant denied",requestPower(state,u,req,e).reason==="not_authorized"&&JSON.stringify(state)===snapshot);
  check("new tenant cannot read historical receipt",requestPower(state,other,req,e).reason==="request_conflict"&&JSON.stringify(state)===snapshot);
  state.workspaces[0].tenant=u.tenant;
  check("original tenant receipt preserved",requestPower(state,u,req,e).status===status);
 }
 {
  const state=powerState();requestPower(state,u,r,e);delete state.requests[0].tenant;
  const snapshot=JSON.stringify(state);
  check("unscoped historical receipt denied",requestPower(state,u,r,e).reason==="request_conflict"&&JSON.stringify(state)===snapshot);
 }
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
 // Unknown placement mode or runtime status cannot admit a new action,
 // even a no-op, and a valid retry must not inherit a rejected receipt.
 for(const field of ["mode","status"])for(const value of [undefined,null,false,0,"","unknown","other",{}]){
  for(const action of ["start","shutdown","restart","force_restart"]){
   const state=powerState(),w=state.workspaces[0],original=w[field];
   w[field]=value;
   const req={...r,action,confirmed:true},before=JSON.stringify(state);
   check("invalid placement state denied "+field+action,requestPower(state,u,req,e).reason==="placement_state"&&JSON.stringify(state)===before);
   w[field]=original;
   check("valid retry after placement refusal "+field+action,requestPower(state,u,req,e).ok);
  }
 }
 // Matching invalid ownership values are not proof of an ownership generation.
 for(const [field,values] of [["owner",[undefined,null,false,0,"",{}]],["epoch",[undefined,null,false,-1,0.5,Infinity,Number.MAX_SAFE_INTEGER+1,"1"]]]){
  for(const value of values)for(const action of ["start","shutdown","restart","force_restart"]){
   const state=powerState(),w=state.workspaces[0],original=w[field];
   w[field]=value;
   const req={...r,action,confirmed:true},badEnv={...e,[field]:value},before=JSON.stringify(state);
   check("invalid ownership generation refused "+field+action,requestPower(state,u,req,badEnv).reason==="ownership_or_health"&&JSON.stringify(state)===before);
   w[field]=original;
   check("valid ownership retry "+field+action,requestPower(state,u,req,e).ok);
  }
 }

 // Malformed historical timestamps cannot silently waive a workspace cooldown.
 for(const time of [undefined,null,false,"0",NaN,Infinity,-Infinity,{},[]]){
  const state=powerState();
  check("cooldown history admitted",requestPower(state,u,r,e).status==="queued");
  state.requests[0].status="succeeded";
  state.requests[0].time=time;
  const before=JSON.stringify(state),later={...e,now:200},next={...r,id:"next"};
  check("invalid cooldown timestamp refused",requestPower(state,u,next,later).reason==="cooldown"&&JSON.stringify(state)===before);
  check("historical replay preserved",requestPower(state,u,r,later).replayed===true&&JSON.stringify(state)===before);
  check("other workspace unaffected",requestPower(state,u2,r2,{...e2,now:200,currentOwnerGrant:true}).status==="queued");
  state.requests[0].time=100;
  check("valid timestamp retry",requestPower(state,u,next,later).status==="queued");
 }

 // An unknown receipt status is not proof of a completed operation.
 for(const status of [undefined,null,false,0,"","unknown","SUCCEEDED",{},[]]){
  const state=powerState();
  check("status history admitted",requestPower(state,u,r,e).status==="queued");
  state.requests[0].status=status;
  const before=JSON.stringify(state),later={...e,now:200};
  check("unknown receipt cannot replay as success",requestPower(state,u,r,later).reason==="request_conflict"&&JSON.stringify(state)===before);
  for(const action of ["start","shutdown","restart","force_restart"]){
   const next={...r,id:"next-"+action,action,confirmed:true};
   check("unknown receipt interlocks "+action,requestPower(state,u,next,later).reason==="busy"&&JSON.stringify(state)===before);
  }
  check("unrelated workspace remains available",requestPower(state,u2,r2,{...e2,now:200,currentOwnerGrant:true}).status==="queued");
  state.requests[0].status="succeeded";
  check("valid reconciliation permits retry",requestPower(state,u,{...r,id:"next"},later).status==="queued");
 }

 // A duplicated global receipt ID is ambiguous even when both rows agree.
 for(const status of ["queued","reconcile_required","succeeded","failed","already_satisfied"]){
  for(const change of [{},{tenant:"t2",workspace:"w2"},{action:"shutdown"},{status:"unknown"}]){
   for(const reverse of [false,true]){
    const state=powerState(),req={...r,action:status==="already_satisfied"?"start":"restart"};
    check("duplicate fixture admitted",requestPower(state,u,req,e).ok);
    const original=state.requests[0];original.status=status;
    const duplicate={...original,...change};
    if(reverse)state.requests.unshift(duplicate);else state.requests.push(duplicate);
    const before=JSON.stringify(state);
    check("ambiguous receipt refused",requestPower(state,u,req,e).reason==="request_conflict"&&JSON.stringify(state)===before);
    state.requests.splice(reverse?0:1,1);
    check("unique receipt replay restored",requestPower(state,u,req,e).replayed===true);
   }
  }
 }

 // Duplicate workspace identities cannot select a placement by row order.
 for(const change of [{},{tenant:"t2"},{owner:"n9"},{epoch:2},{status:"stopped"},{assigned:[]}]){
  for(const reverse of [false,true]){
   const state=powerState();
   const duplicate={...state.workspaces[0],...change};
   if(reverse)state.workspaces.unshift(duplicate);else state.workspaces.push(duplicate);
   const before=JSON.stringify(state);
   for(const action of ["start","shutdown","restart","force_restart"]){
    check("ambiguous workspace denied",requestPower(state,u,{...r,action,confirmed:true},e).reason==="not_authorized"&&JSON.stringify(state)===before);
   }
   state.workspaces.splice(reverse?0:state.workspaces.length-1,1);
   check("unique workspace restored",requestPower(state,u,r,e).status==="queued");
   if(reverse)state.workspaces.unshift(duplicate);else state.workspaces.push(duplicate);
   const saved=JSON.stringify(state);
   check("ambiguous workspace replay denied",requestPower(state,u,r,e).reason==="not_authorized"&&JSON.stringify(state)===saved);
   check("unrelated workspace available",requestPower(state,u2,r2,{...e2,currentOwnerGrant:true}).status==="queued");
  }
 }

 // Malformed identity values must not authorize even when stored rows agree.
 for(const value of [undefined,null,false,0,1,"",{},[]]){
  for(const field of ["tenant","workspace"]){
   for(const action of ["start","shutdown","restart","force_restart"]){
    const state=powerState(),w=state.workspaces[0],actor={...u},req={...r,action,confirmed:true};
    if(field==="tenant"){actor.tenant=value;w.tenant=value;}else{req.workspace=value;w.id=value;}
    const before=JSON.stringify(state);
    check("invalid identity refused "+field+action,requestPower(state,actor,req,e).reason==="invalid_request"&&JSON.stringify(state)===before);
   }
  }
  const state=powerState(),req={...r};
  check("invalid principal refused",requestPower(state,{...u,id:value},req,e).reason==="invalid_request"&&state.requests.length===0);
 }
 check("valid identity remains accepted",requestPower(powerState(),u,r,e).status==="queued");
 // Admission and replay must consume own inert identity/request fields only.
 for(const [target,fields] of [["subject",["valid","id","tenant","capabilities"]],["request",["id","workspace","action","confirmed"]]]){
  for(const field of fields)for(const replay of [false,true]){
   const state=powerState(),req={...r,action:"force_restart",confirmed:true};
   if(replay)check("prepare inert input replay",requestPower(state,u,req,e).status==="queued");
   const original=target==="subject"?u:req,before=JSON.stringify(state);
   let reads=0;
   const getter=Object.defineProperty({...original},field,{enumerable:true,get(){reads++;return original[field]}});
   const hidden=Object.defineProperty({...original},field,{enumerable:false,value:original[field]});
   const inherited={...original};delete inherited[field];Object.setPrototypeOf(inherited,{[field]:original[field]});
   for(const bad of [getter,hidden,inherited]){
    const result=requestPower(state,target==="subject"?bad:u,target==="request"?bad:req,e);
    check("non-own or executable power field refused",result.reason==="invalid_request"&&reads===0&&JSON.stringify(state)===before);
   }
   check("valid power input retry",requestPower(state,u,req,e).ok);
  }
  for(const replay of [false,true]){
   const state=powerState();
   if(replay)check("prepare proxied input replay",requestPower(state,u,r,e).ok);
   let traps=0;const original=target==="subject"?u:r;
   const live=new Proxy(original,{get(){traps++;throw Error("get")},getPrototypeOf(){traps++;throw Error("proto")},getOwnPropertyDescriptor(){traps++;throw Error("descriptor")}});
   const revoked=Proxy.revocable(original,{});revoked.revoke();
   const before=JSON.stringify(state);
   for(const bad of [live,revoked.proxy]){
    const result=requestPower(state,target==="subject"?bad:u,target==="request"?bad:r,e);
    check("power input proxy refused without traps",result.reason==="invalid_request"&&traps===0&&JSON.stringify(state)===before);
   }
  }
 }
 const inert=powerState(),inertActor=Object.freeze(Object.assign(Object.create(null),u)),inertRequest=Object.freeze({...r});
 check("frozen own power inputs admitted",requestPower(inert,inertActor,inertRequest,e).status==="queued");
 check("frozen own power inputs replayed",requestPower(inert,inertActor,inertRequest,e).replayed===true);

 // Integrate #616 with inert environment snapshots: omission differs from
 // explicit undefined, even on no-op admission; historical replay is unchanged.
 for(const action of ["start","shutdown","restart","force_restart"]){
  const state=powerState(),req={...r,action,confirmed:true},before=JSON.stringify(state);
  const malformed=Object.freeze(Object.assign(Object.create(null),e,{transferPending:undefined}));
  check("undefined transfer refused "+action,requestPower(state,u,req,malformed).reason==="ownership_or_health"&&JSON.stringify(state)===before);
  check("explicit no transfer accepted "+action,requestPower(state,u,req,{...e,transferPending:false}).ok);
  const accepted=JSON.stringify(state);
  check("historical replay unchanged "+action,requestPower(state,u,req,malformed).replayed===true&&JSON.stringify(state)===accepted);
  check("omitted transfer remains compatible "+action,requestPower(powerState(),u,req,e).ok);
 }
 tests.push(...environmentRegression());
 return tests;
}

export {powerState,requestPower,runPowerTests};
