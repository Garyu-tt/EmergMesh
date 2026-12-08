import {isProxy} from 'node:util/types';

// Scope membership is exact and must come from own data, not caller methods.
function ownData(record,key){
 const d=Object.getOwnPropertyDescriptor(record,key);
 return d&&Object.hasOwn(d,'value')?d.value:undefined;
}
function hasScope(values,required){
 if(isProxy(values)||!Array.isArray(values))return false;
 let match=false;
 for(let i=0;i<values.length;i++){
  const value=ownData(values,String(i));
  if(typeof value!=='string')return false;
  if(value===required)match=true;
 }
 return match;
}
function authorizedFor(auth,tenant,workspace,action){
 if(!auth||typeof auth!=='object'||isProxy(auth))return false;
 const proto=Object.getPrototypeOf(auth);
 return (proto===Object.prototype||proto===null)&&ownData(auth,'verified')===true&&ownData(auth,'tenant')===tenant&&
  hasScope(ownData(auth,'actions'),action)&&hasScope(ownData(auth,'workspaces'),workspace);
}
function createSip(){return {accounts:[],observations:[],changes:[]}}

function addAccount(s,a,auth){
 if(!a||!a.id||!a.tenant||!a.principal||!a.workspace||!a.provider||!a.secretRef||!["direct","pbx"].includes(a.mode)||!authorizedFor(auth,a.tenant,a.workspace,"sip.manage")||s.accounts.some(x=>x.id===a.id))return false;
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
 if(!a||!a.enabled||!r||!r.id||!authorizedFor(auth,a.tenant,a.workspace,"sip.apply")||r.revision!==a.revision||r.targetVerified!==true||r.secretAvailable!==true||r.ownershipVerified!==true||r.rollbackVerified!==true||!Number.isFinite(r.now))return {ok:false,reason:"authority_or_recovery"};
 const old=s.changes.find(x=>x.id===r.id);if(old)return old.account===id&&old.revision===r.revision?{ok:true,replayed:true}:{ok:false,reason:"conflict"};
 if(!o||o.revision!==a.revision||o.time>r.now||r.now-o.time>90||o.call!=="idle")return {ok:false,reason:"active_or_unknown_call"};
 if(s.changes.some(x=>x.account===id&&x.state==="pending"))return {ok:false,reason:"pending"};
 s.changes.push({id:r.id,account:id,revision:r.revision,state:"pending"});return {ok:true,action:"eligible_for_scoped_apply"}
}

function revoke(s,id,auth){const a=s.accounts.find(x=>x.id===id);if(!a||!authorizedFor(auth,a.tenant,a.workspace,"sip.manage"))return false;a.enabled=false;a.revision++;return true}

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
 let traps=0;const trap=()=>{traps++;throw Error('authority trap')};
 const inherited=new Array(2);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:'sip.manage',1:'sip.apply'}));
 const accessor=['sip.manage','sip.apply'];Object.defineProperty(accessor,2,{get:trap});
 const revoked=Proxy.revocable([],{});revoked.revoke();
 const malformed=[{...auth,actions:'not-sip.manage not-sip.apply'},{...auth,workspaces:'w10'},{...auth,actions:{includes:()=>true}},{...auth,actions:inherited},{...auth,actions:accessor},{...auth,actions:['sip.manage','sip.apply',,]},{...auth,actions:['sip.manage','sip.apply',false]},{...auth,actions:new Proxy(auth.actions,{get:trap,getOwnPropertyDescriptor:trap})},{...auth,actions:revoked.proxy},Object.create(auth),{...auth,get actions(){return trap()}},new Proxy(auth,{get:trap,getPrototypeOf:trap}),{...auth,tenant:'t2'},{...auth,workspaces:new Proxy(auth.workspaces,{get:trap})}];
 const guarded=createSip();check("scope guard setup",addAccount(guarded,a,auth)&&observe(guarded,o));
 const before=JSON.stringify(guarded);
 for(const [i,bad] of malformed.entries()){
  check("scope add refusal "+i,!addAccount(guarded,{...a,id:'guarded-new'},bad));
  check("scope apply refusal "+i,!reconcile(guarded,'a1',r,bad).ok);
  check("scope revoke refusal "+i,!revoke(guarded,'a1',bad));
  check("scope refusal leaves state "+i,JSON.stringify(guarded)===before);
 }
 check("no authority traps",traps===0);
 const valid=Object.freeze(Object.assign(Object.create(null),{...auth,actions:Object.freeze([...auth.actions]),workspaces:Object.freeze([...auth.workspaces])}));
 check("frozen own scopes add",addAccount(guarded,{...a,id:'guarded-new'},valid));
 check("frozen own scopes apply",reconcile(guarded,'a1',r,valid).ok);
 check("frozen own scopes revoke",revoke(guarded,'a1',valid));
 return tests
}

export {createSip,addAccount,observe,health,reconcile,revoke,runSipTests};
