// The simulator accepts explicit dense arrays of string capabilities only.
function hasScope(list,value){
 if(typeof value!=="string"||!value||!Array.isArray(list))return false;
 let found=false;
 for(let i=0;i<list.length;i++){
  const d=Object.getOwnPropertyDescriptor(list,String(i));
  if(!d||!Object.hasOwn(d,"value")||typeof d.value!=="string"||!d.value)return false;
  if(d.value===value)found=true;
 }
 return found;
}
function createSip(){return {accounts:[],observations:[],changes:[]}}

function addAccount(s,a,auth){
 if(!a||!a.id||!a.tenant||!a.principal||!a.workspace||!a.provider||!a.secretRef||!["direct","pbx"].includes(a.mode)||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.actions,"sip.manage")||!hasScope(auth.workspaces,a.workspace)||s.accounts.some(x=>x.id===a.id))return false;
 if(Object.keys(a).some(k=>!["id","tenant","principal","workspace","provider","secretRef","mode"].includes(k)))return false;
 s.accounts.push({...a,revision:1,enabled:true});return true
}

function observe(s,e){
 const a=s.accounts.find(x=>x.id===e?.account);
 if(!a||e.tenant!==a.tenant||e.workspace!==a.workspace||e.revision!==a.revision||e.verified!==true||!Number.isFinite(e.time)||!["registered","auth_failed","unreachable","unregistered","unknown"].includes(e.registration)||!["healthy","failed","unknown"].includes(e.media)||!["ready","failed","unknown"].includes(e.microphone)||!["idle","active","unknown"].includes(e.call))return false;
 const old=s.observations.find(x=>x.account===a.id);
 if(old&&old.time>=e.time)return false;
 s.observations=s.observations.filter(x=>x.account!==a.id);s.observations.push({...e});return true
}

function health(s,id,now,maxAge=90){
 const a=s.accounts.find(x=>x.id===id),o=s.observations.find(x=>x.account===id);
 if(!a||!a.enabled)return "disabled_or_missing";
 if(!Number.isFinite(now)||!Number.isFinite(maxAge)||maxAge<0||!o||o.revision!==a.revision||o.time>now||now-o.time>maxAge)return "unknown";
 if(o.registration!=="registered")return o.registration;
 if(o.microphone==="failed")return "microphone_failed";
 if(o.media==="failed")return "media_failed";
 if(o.media!=="healthy"||o.microphone!=="ready")return "registered_unverified";
 return "healthy"
}

function reconcile(s,id,r,auth){
 const a=s.accounts.find(x=>x.id===id),o=s.observations.find(x=>x.account===id);
 if(!a||!a.enabled||!r||!r.id||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.workspaces,a.workspace)||!hasScope(auth.actions,"sip.apply")||r.revision!==a.revision||r.targetVerified!==true||r.secretAvailable!==true||r.ownershipVerified!==true||r.rollbackVerified!==true||!Number.isFinite(r.now))return {ok:false,reason:"authority_or_recovery"};
 const old=s.changes.find(x=>x.id===r.id);if(old)return old.account===id&&old.revision===r.revision?{ok:true,replayed:true}:{ok:false,reason:"conflict"};
 if(!o||o.revision!==a.revision||o.time>r.now||r.now-o.time>90||o.call!=="idle")return {ok:false,reason:"active_or_unknown_call"};
 if(s.changes.some(x=>x.account===id&&x.state==="pending"))return {ok:false,reason:"pending"};
 s.changes.push({id:r.id,account:id,revision:r.revision,state:"pending"});return {ok:true,action:"eligible_for_scoped_apply"}
}

function revoke(s,id,auth){const a=s.accounts.find(x=>x.id===id);if(!a||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.actions,"sip.manage")||!hasScope(auth.workspaces,a.workspace))return false;a.enabled=false;a.revision++;return true}

function runSipTests(){
 const s=createSip(),auth={verified:true,tenant:"t1",actions:["sip.manage","sip.apply"],workspaces:["w1"]},a={id:"a1",tenant:"t1",principal:"u1",workspace:"w1",provider:"p1",secretRef:"vault-ref-1",mode:"direct"},tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 check("cross tenant denied",!addAccount(s,{...a,tenant:"t2"},auth));
 check("raw secret rejected",!addAccount(s,{...a,password:"synthetic"},auth));
 check("account created",addAccount(s,a,auth));
 check("multiple accounts per workspace",addAccount(s,{...a,id:"a2",provider:"p2",mode:"pbx"},auth));
 check("no telemetry is unknown",health(s,"a1",10)==="unknown");
 const o={account:"a1",tenant:"t1",workspace:"w1",revision:1,verified:true,time:10,registration:"registered",media:"unknown",microphone:"ready",call:"idle"};
 check("foreign observation rejected",!observe(s,{...o,tenant:"t2"}));
 check("registration not equivalent to audio",observe(s,o)&&health(s,"a1",10)==="registered_unverified");
 check("stale observation rejected",!observe(s,{...o,time:9}));
 check("audio fault separate",observe(s,{...o,time:11,media:"failed"})&&health(s,"a1",11)==="media_failed");
 check("microphone fault separate",observe(s,{...o,time:12,media:"healthy",microphone:"failed"})&&health(s,"a1",12)==="microphone_failed");
 check("healthy verified",observe(s,{...o,time:13,media:"healthy"})&&health(s,"a1",13)==="healthy");
 check("old health unknown",health(s,"a1",200)==="unknown");
 const r={id:"c1",revision:1,targetVerified:true,secretAvailable:true,ownershipVerified:true,rollbackVerified:true,now:14};
 check("active call blocks change",observe(s,{...o,time:14,call:"active"})&&!reconcile(s,"a1",r,auth).ok);
 check("unknown call blocks change",observe(s,{...o,time:15,call:"unknown"})&&!reconcile(s,"a1",{...r,now:15},auth).ok);
 check("idle allows reviewed apply",observe(s,{...o,time:16})&&reconcile(s,"a1",{...r,now:16},auth).ok);
 check("replay idempotent",reconcile(s,"a1",{...r,now:16},auth).replayed);
 check("pending change blocks concurrent update",!reconcile(s,"a1",{...r,id:"c2",now:16},auth).ok);
 check("offboard blocks future changes",revoke(s,"a1",auth)&&!reconcile(s,"a1",{...r,now:16},auth).ok);
 check("revoked observation rejected",!observe(s,{...o,time:17}));
 const badScopes=["sip.manage,sip.apply",{includes:()=>true},["sip.manage",7],Object.assign(["wrong"],{includes:()=>true}),Array(1),Object.defineProperty([],0,{get(){throw Error("scope getter called")},enumerable:true})];
 for(const actions of badScopes){
  const local=createSip(),bad={...auth,actions};
  check("invalid action scope cannot create",!addAccount(local,a,bad)&&local.accounts.length===0);
  check("valid scope creates",addAccount(local,a,auth));
  check("invalid scope cannot revoke",!revoke(local,"a1",bad)&&local.accounts[0].enabled&&local.accounts[0].revision===1);
 }
 for(const workspaces of ["w10",{includes:()=>true},["w1",null],Object.assign(["w2"],{includes:()=>true}),Array(1),Object.defineProperty([],0,{get(){throw Error("scope getter called")},enumerable:true})]){
  const local=createSip(),bad={...auth,workspaces};
  check("invalid workspace scope cannot create",!addAccount(local,a,bad)&&local.accounts.length===0);
  check("valid workspace creates",addAccount(local,a,auth));
  check("idle evidence",observe(local,{...o,time:10}));
  check("invalid workspace scope cannot apply",!reconcile(local,"a1",{...r,now:10},bad).ok&&local.changes.length===0);
  check("invalid workspace scope cannot revoke",!revoke(local,"a1",bad)&&local.accounts[0].enabled);
 }
 for(const actions of ["sip.apply",{includes:()=>true},["sip.apply",null],Object.assign(["wrong"],{includes:()=>true})]){
  const local=createSip();addAccount(local,a,auth);observe(local,o);
  check("invalid apply scope cannot reconcile",!reconcile(local,"a1",{...r,now:10},{...auth,actions}).ok&&local.changes.length===0);
  check("valid apply remains available",reconcile(local,"a1",{...r,now:10},auth).ok);
 }
 return tests
}

export {createSip,addAccount,observe,health,reconcile,revoke,runSipTests};
