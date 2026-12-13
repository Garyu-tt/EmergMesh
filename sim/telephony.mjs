import {types} from 'node:util';

// Scopes are explicit lists of own string data, not arbitrary includes methods.
function ownData(record,key){
 if(!record||typeof record!=="object"||types.isProxy(record))return undefined;
 const d=Object.getOwnPropertyDescriptor(record,key);
 return d&&Object.hasOwn(d,"value")?d.value:undefined;
}

function hasScope(auth,key,required){
 if(!auth||typeof auth!=="object"||types.isProxy(auth)||typeof required!=="string"||!required)return false;
 const d=Object.getOwnPropertyDescriptor(auth,key);
 if(!d||!Object.hasOwn(d,"value")||types.isProxy(d.value)||!Array.isArray(d.value))return false;
 const list=d.value;
 let found=false;
 // Inspect own indexed entries only, without calling user-supplied getters.
 for(let i=0;i<list.length;i++){
  const item=Object.getOwnPropertyDescriptor(list,String(i));
  if(!item||!Object.hasOwn(item,"value")||typeof item.value!=="string"||!item.value)return false;
  if(item.value===required)found=true;
 }
 return found;
}

function createSip(){return {accounts:[],observations:[],changes:[]}}

function accountData(a){
 if(!a||typeof a!=="object"||types.isProxy(a)||Array.isArray(a))return null;
 const keys=["id","tenant","principal","workspace","provider","secretRef","mode"];
 if(Reflect.ownKeys(a).length!==keys.length)return null;
 const record={};
 for(const key of keys){
  const d=Object.getOwnPropertyDescriptor(a,key);
  if(!d||!d.enumerable||!Object.hasOwn(d,"value")||typeof d.value!=="string"||!d.value)return null;
  record[key]=d.value;
 }
 return record;
}

function addAccount(s,a,auth){
 a=accountData(a);
 if(!a||!["direct","pbx"].includes(a.mode)||ownData(auth,"verified")!==true||ownData(auth,"tenant")!==a.tenant||!hasScope(auth,"actions","sip.manage")||!hasScope(auth,"workspaces",a.workspace)||s.accounts.some(x=>x.id===a.id))return false;
 s.accounts.push({...a,revision:1,enabled:true});return true
}

function observationData(e){
 if(!e||typeof e!=="object"||types.isProxy(e)||Array.isArray(e))return null;
 const required=["account","tenant","workspace","revision","verified","time","registration","media","microphone","call"];
 const keys=Reflect.ownKeys(e),hasPlacement=keys.includes("epoch")||keys.includes("node");
 const fields=hasPlacement?[...required,"epoch","node"]:required;
 if(keys.length!==fields.length)return null;
 const record={};
 for(const key of fields){
  const d=Object.getOwnPropertyDescriptor(e,key);
  if(!d||!d.enumerable||!Object.hasOwn(d,"value"))return null;
  const value=d.value;
  if(key==="verified"?value!==true:key==="time"?!Number.isFinite(value):key==="revision"||key==="epoch"?!Number.isSafeInteger(value)||value<1:typeof value!=="string"||!value)return null;
  record[key]=value;
 }
 return record;
}

function observe(s,e){
 e=observationData(e);if(!e)return false;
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

// Admit only inert request data; the change ID must remain an immutable string.
function reconcileRequestData(input){
 if(!input||typeof input!=="object"||types.isProxy(input)||Array.isArray(input))return null;
 const fields=["id","revision","targetVerified","secretAvailable","ownershipVerified","rollbackVerified","now"];
 if(Reflect.ownKeys(input).length!==fields.length)return null;
 const record={};
 for(const key of fields){
  const d=Object.getOwnPropertyDescriptor(input,key);
  if(!d||!d.enumerable||!Object.hasOwn(d,"value"))return null;
  const value=d.value;
  if(key==="id"?typeof value!=="string"||!value:key==="revision"?!Number.isSafeInteger(value)||value<1:key==="now"?!Number.isFinite(value):value!==true)return null;
  record[key]=value;
 }
 return record;
}

function reconcile(s,id,r,auth){
 r=reconcileRequestData(r);
 const a=s.accounts.find(x=>x.id===id),o=s.observations.find(x=>x.account===id);
 if(!a||!a.enabled||!r||!r.id||ownData(auth,"verified")!==true||ownData(auth,"tenant")!==a.tenant||!hasScope(auth,"workspaces",a.workspace)||!hasScope(auth,"actions","sip.apply")||r.revision!==a.revision||r.targetVerified!==true||r.secretAvailable!==true||r.ownershipVerified!==true||r.rollbackVerified!==true||!Number.isFinite(r.now))return {ok:false,reason:"authority_or_recovery"};
 const old=s.changes.find(x=>x.id===r.id);if(old)return old.account===id&&old.revision===r.revision?{ok:true,replayed:true}:{ok:false,reason:"conflict"};
 if(!o||o.revision!==a.revision||o.time>r.now||r.now-o.time>90||o.call!=="idle")return {ok:false,reason:"active_or_unknown_call"};
 if(s.changes.some(x=>x.account===id&&x.state==="pending"))return {ok:false,reason:"pending"};
 s.changes.push({id:r.id,account:id,revision:r.revision,state:"pending"});return {ok:true,action:"eligible_for_scoped_apply"}
}

function revoke(s,id,auth){const a=s.accounts.find(x=>x.id===id);if(!a||ownData(auth,"verified")!==true||ownData(auth,"tenant")!==a.tenant||!hasScope(auth,"actions","sip.manage")||!hasScope(auth,"workspaces",a.workspace))return false;a.enabled=false;a.revision++;return true}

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
 // Invalid scopes and principal evidence must refuse without executing input hooks.
 let traps=0;
 const trap=()=>{traps++;throw Error("unexpected authorization hook")};
 const malformed=(field)=>{
  const valid=auth[field],getter=[];Object.defineProperty(getter,"0",{get:trap});
  const inherited=[];inherited.length=1;Object.setPrototypeOf(inherited,{0:valid[0],includes:Array.prototype.includes});
  const revoked=Proxy.revocable([],{});revoked.revoke();
  const values=[valid.join(" "),{includes:trap},Object.assign(["wrong"],{includes:trap}),getter,inherited,[...valid,42],[...valid,,],new Proxy(valid,{get:trap}),revoked.proxy,null];
  return [...values.map(value=>({...auth,[field]:value})),Object.defineProperty({...auth},field,{get:trap}),Object.assign(Object.create(auth),Object.fromEntries(Object.entries(auth).filter(([k])=>k!==field)))];
 };
 const badAuth=[...malformed("actions"),...malformed("workspaces"),Object.create(auth),Object.defineProperty({...auth},"verified",{get:trap}),Object.defineProperty({...auth},"tenant",{get:trap}),new Proxy(auth,{get:trap})];
 for(const [i,bad] of badAuth.entries()){
  const sample=createSip();
  check(`invalid authorization ${i} denies add`,!addAccount(sample,a,bad)&&JSON.stringify(sample)===JSON.stringify(createSip()));
  if(!addAccount(sample,a,auth)||!observe(sample,o))throw Error("SIP setup failed");
  const before=JSON.stringify(sample);
  check(`invalid authorization ${i} denies apply`,!reconcile(sample,"a1",{...r,now:10},bad).ok&&JSON.stringify(sample)===before);
  check(`invalid authorization ${i} denies revoke`,!revoke(sample,"a1",bad)&&JSON.stringify(sample)===before);
 }
 check("no authorization hooks executed",traps===0);
 // Account identity must be the same inert record at authorization and persistence.
 let reads=0;
 const switched=Object.defineProperty({...a},"tenant",{enumerable:true,get(){return ++reads===3?"t2":"t1"}});
 const invalidAccounts=[null,undefined,42,Object.assign([],a),Object.assign(()=>{},a),new Proxy(a,{get:trap,ownKeys:trap,getOwnPropertyDescriptor:trap}),{...a,[Symbol("secret")]:1},{...a,password:"synthetic"}];
 const revokedAccount=Proxy.revocable(a,{});revokedAccount.revoke();invalidAccounts.push(revokedAccount.proxy,switched);
 for(const key of Object.keys(a)){
  invalidAccounts.push({...a,[key]:42},{...a,[key]:""},{...a,[key]:null},Object.defineProperty({...a},key,{get:trap}),Object.defineProperty({...a},key,{enumerable:false}),Object.assign(Object.create(a),Object.fromEntries(Object.entries(a).filter(([k])=>k!==key))));
 }
 for(const [i,bad] of invalidAccounts.entries()){
  const sample=createSip();
  check(`invalid account ${i} refuses without mutation`,!addAccount(sample,bad,auth)&&JSON.stringify(sample)===JSON.stringify(createSip()));
  check(`valid retry ${i} persists exact account`,addAccount(sample,a,auth)&&JSON.stringify(sample.accounts)===JSON.stringify([{...a,revision:1,enabled:true}]));
 }
 const plain=createSip();
 check("null-prototype own account accepted",addAccount(plain,Object.assign(Object.create(null),a),auth));
 check("duplicate account refused",!addAccount(plain,a,auth));
 check("no account hooks executed",traps===0&&reads===0);
 // Snapshot evidence before checking identity or persisting it; no input hooks.
 const obsTrap=()=>{throw Error("unexpected observation hook")};
 const revokedObs=Proxy.revocable(o,{});revokedObs.revoke();
 const badObs=[null,42,[],Object.assign([],o),new Proxy(o,{get:obsTrap,ownKeys:obsTrap,getOwnPropertyDescriptor:obsTrap}),revokedObs.proxy,{...o,extra:1},{...o,[Symbol("extra")]:1},{...o,epoch:1,node:undefined}];
 for(const key of Object.keys(o)){
  const missing={...o};delete missing[key];
  badObs.push(missing,Object.assign(Object.create(o),missing),Object.defineProperty({...o},key,{get:obsTrap}),Object.defineProperty({...o},key,{enumerable:false}),{...o,[key]:null});
 }
 for(const [i,bad] of badObs.entries()){
  const sample=createSip();if(!addAccount(sample,a,auth))throw Error("setup");
  const before=JSON.stringify(sample);
  check("invalid observation unchanged "+i,!observe(sample,bad)&&JSON.stringify(sample)===before);
  check("valid observation retry "+i,observe(sample,o)&&JSON.stringify(sample.observations)==JSON.stringify([o]));
 }
 const disabled=createSip();addAccount(disabled,a,auth);revoke(disabled,a.id,auth);
 check("disabled account refuses current revision observation",!observe(disabled,{...o,revision:2})&&disabled.observations.length===0);
 const plainObs=createSip();addAccount(plainObs,a,auth);
 check("own null-prototype observation accepted",observe(plainObs,Object.assign(Object.create(null),o)));
 // Reconciliation must never execute caller hooks or store a mutable change ID.
 {
 const sample=createSip();check("request fixture account",addAccount(sample,a,auth));
 check("request fixture observation",observe(sample,{...o,time:10}));
 const valid={...r,now:10};let hooks=0;
 const bad=[];
 for(const key of Object.keys(valid)){
  const getter={...valid};Object.defineProperty(getter,key,{get(){hooks++;return valid[key]},enumerable:true});
  const inherited=Object.create(valid);for(const k of Object.keys(valid))if(k!==key)inherited[k]=valid[k];
  const hidden={...valid};Object.defineProperty(hidden,key,{enumerable:false});
  bad.push(getter,inherited,hidden);
 }
 bad.push({...valid,id:1},{...valid,id:{}},{...valid,id:[]},{...valid,id:""},{...valid,extra:1},{...valid,[Symbol("extra")]:1});
 bad.push(new Proxy(valid,{get(){hooks++;throw Error("request trap")},ownKeys(){hooks++;throw Error("request trap")}}));
 const revoked=Proxy.revocable(valid,{});revoked.revoke();bad.push(revoked.proxy);
 const before=JSON.stringify(sample);
 for(let i=0;i<bad.length;i++)check("inert request refusal "+i,!reconcile(sample,"a1",bad[i],auth).ok&&JSON.stringify(sample)===before);
 check("no request hooks",hooks===0);
 check("valid immutable request",reconcile(sample,"a1",Object.freeze({...valid}),auth).ok&&sample.changes[0].id===valid.id);
 const pending=JSON.stringify(sample);
 for(let i=0;i<bad.length;i++)check("inert replay refusal "+i,!reconcile(sample,"a1",bad[i],auth).ok&&JSON.stringify(sample)===pending);
 check("no replay hooks",hooks===0);
 check("valid immutable replay",reconcile(sample,"a1",Object.freeze({...valid}),auth).replayed===true);
 }
 return tests
}

export {createSip,addAccount,observationData,observe,health,reconcile,revoke,runSipTests};
