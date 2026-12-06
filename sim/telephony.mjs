import {isProxy} from 'node:util/types';

// Scope is a dense array of nonempty string identifiers, never a substring or a sparse list.
function hasScope(scope,id){return Array.isArray(scope)&&scope.length>0&&Array.from(scope).every(x=>typeof x==="string"&&x.length>0)&&scope.includes(id)}

function createSip(){return {accounts:[],observations:[],changes:[]}}

function addAccount(s,a,auth){
 if(!a||!a.id||!a.tenant||!a.principal||!a.workspace||!a.provider||!a.secretRef||!["direct","pbx"].includes(a.mode)||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.actions,"sip.manage")||!hasScope(auth.workspaces,a.workspace)||s.accounts.some(x=>x.id===a.id))return false;
 if(Object.keys(a).some(k=>!["id","tenant","principal","workspace","provider","secretRef","mode"].includes(k)))return false;
 s.accounts.push({...a,revision:1,enabled:true});return true
}

function observe(s,e){
 // Telemetry is a fixed, flat record; never retain unknown fields (including secrets).
 const fields=["account","tenant","workspace","revision","verified","time","registration","media","microphone","call"];
 if(!e||typeof e!=="object"||isProxy(e)||Object.getPrototypeOf(e)!==Object.prototype||Reflect.ownKeys(e).length!==fields.length)return false;
 for(const key of fields){const d=Object.getOwnPropertyDescriptor(e,key);if(!d?.enumerable||!Object.hasOwn(d,"value"))return false}
 if(!["account","tenant","workspace"].every(k=>typeof e[k]==="string"&&e[k].trim())||!Number.isSafeInteger(e.revision)||e.revision<1)return false;
 const a=s.accounts.find(x=>x.id===e?.account);
 if(!a||a.enabled!==true||e.tenant!==a.tenant||e.workspace!==a.workspace||e.revision!==a.revision||e.verified!==true||!Number.isFinite(e.time)||!["registered","auth_failed","unreachable","unregistered","unknown"].includes(e.registration)||!["healthy","failed","unknown"].includes(e.media)||!["ready","failed","unknown"].includes(e.microphone)||!["idle","active","unknown"].includes(e.call))return false;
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
 const retained=JSON.stringify(s);
 for(const revision of [1,2,3]){
  for(const registration of ["registered","unregistered","unknown"]){
   check("disabled account rejects telemetry "+revision+" "+registration,!observe(s,{...o,revision,registration,time:18})&&JSON.stringify(s)===retained);
  }
 }
 check("disabled health remains disabled",health(s,"a1",18)==="disabled_or_missing");
 check("other enabled account still accepts telemetry",observe(s,{...o,account:"a2",time:18,media:"healthy"})&&health(s,"a2",18)==="healthy");
 const malformed=[{actions:"prefix-sip.manage-sip.apply-suffix"},{workspaces:"prefix-w1-suffix"},{actions:["sip.manage","sip.apply",null]},{workspaces:["w1",1]},{actions:["sip.manage","sip.apply",,"other"]},{workspaces:["w1",""]}];
 for(const [i,extra] of malformed.entries()){
  const lab=createSip(),bad={...auth,...extra};
  const empty=JSON.stringify(lab);
  check("malformed scope add "+i,!addAccount(lab,a,bad)&&JSON.stringify(lab)===empty);
  check("valid scope control "+i,addAccount(lab,a,auth)&&observe(lab,o));
  const before=JSON.stringify(lab);
  check("malformed scope apply "+i,!reconcile(lab,"a1",r,bad).ok&&JSON.stringify(lab)===before);
  check("malformed scope revoke "+i,!revoke(lab,"a1",bad)&&JSON.stringify(lab)===before);
 }
 const lab=createSip();
 check("telemetry shape fixture",addAccount(lab,a,auth)&&observe(lab,o));
 let traps=0;
 const newer={...o,time:20,media:"healthy"};
 const accessor={...newer};Object.defineProperty(accessor,"time",{enumerable:true,get(){traps++;return 20}});
 const hidden={...newer};Object.defineProperty(hidden,"time",{enumerable:false});
 const inherited=Object.assign(Object.create({time:20}),newer);delete inherited.time;
 const missing={...newer};delete missing.call;
 const proxy=new Proxy(newer,{getPrototypeOf(){traps++;throw Error("unexpected trap")}});
 const revoked=Proxy.revocable(newer,{});revoked.revoke();
 const before=JSON.stringify(lab);
 const malformedTelemetry=[
  ["raw password",{...newer,password:"synthetic"}],
  ["symbol",{...newer,[Symbol("extra")]:1}],
  ["accessor",accessor],["hidden",hidden],["inherited",inherited],["missing",missing],
  ["proxy",proxy],["revoked proxy",revoked.proxy],
  ["object identity",{...newer,account:{id:"a1"}}],
  ["unsafe revision",{...newer,revision:Number.MAX_SAFE_INTEGER+1}],
  ["nested media",{...newer,media:{secret:"synthetic"}}]
 ];
 for(const [name,bad] of malformedTelemetry)
  check("telemetry refuses "+name,!observe(lab,bad)&&JSON.stringify(lab)===before);
 check("no telemetry accessor or proxy trap",traps===0);
 check("valid telemetry still replaces old record",observe(lab,newer)&&health(lab,"a1",20)==="healthy"&&lab.observations.length===1);
 newer.media="failed";check("telemetry stored by value",health(lab,"a1",20)==="healthy");
 return tests
}

export {createSip,addAccount,observe,health,reconcile,revoke,runSipTests};
