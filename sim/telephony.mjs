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

function observe(s,e){
 // Telemetry is a fixed, flat record; never retain unknown fields (including secrets).
 const fields=["account","tenant","workspace","revision","verified","time","registration","media","microphone","call"];
 if(!e||typeof e!=="object"||types.isProxy(e)||Object.getPrototypeOf(e)!==Object.prototype||Reflect.ownKeys(e).length!==fields.length)return false;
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
 // Snapshot only inert own request evidence before replay or authorization.
 if(!r||typeof r!=="object"||types.isProxy(r)||Array.isArray(r))return {ok:false,reason:"authority_or_recovery"};
 r=Object.fromEntries(["id","revision","targetVerified","secretAvailable","ownershipVerified","rollbackVerified","now"].map(k=>[k,ownData(r,k)]));
 if(typeof r.id!=="string"||!r.id)return {ok:false,reason:"authority_or_recovery"};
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
 const retained=JSON.stringify(s);
 for(const revision of [1,2,3]){
  for(const registration of ["registered","unregistered","unknown"]){
   check("disabled account rejects telemetry "+revision+" "+registration,!observe(s,{...o,revision,registration,time:18})&&JSON.stringify(s)===retained);
  }
 }
 check("disabled health remains disabled",health(s,"a1",18)==="disabled_or_missing");
 check("other enabled account still accepts telemetry",observe(s,{...o,account:"a2",time:18,media:"healthy"})&&health(s,"a2",18)==="healthy");
 const lab=createSip();
 check("telemetry shape fixture",addAccount(lab,a,auth)&&observe(lab,o));
 let telemetryTraps=0;
 const newer={...o,time:20,media:"healthy"};
 const accessor={...newer};Object.defineProperty(accessor,"time",{enumerable:true,get(){telemetryTraps++;return 20}});
 const hidden={...newer};Object.defineProperty(hidden,"time",{enumerable:false});
 const inherited=Object.assign(Object.create({time:20}),newer);delete inherited.time;
 const missing={...newer};delete missing.call;
 const proxy=new Proxy(newer,{getPrototypeOf(){telemetryTraps++;throw Error("unexpected trap")}});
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
 check("no telemetry accessor or proxy trap",telemetryTraps===0);
 check("valid telemetry still replaces old record",observe(lab,newer)&&health(lab,"a1",20)==="healthy"&&lab.observations.length===1);
 newer.media="failed";check("telemetry stored by value",health(lab,"a1",20)==="healthy");
 const revokedRequest=Proxy.revocable({},{});revokedRequest.revoke();
 const badRequests=[Object.create(r),Object.assign([],r),Object.assign(()=>{},r),new Proxy(r,{get:trap,getOwnPropertyDescriptor:trap}),revokedRequest.proxy,...[1,true,{},[],"",null].map(id=>({...r,id}))];
 for(const key of Object.keys(r)){
  const rest={...r};delete rest[key];
  badRequests.push(Object.assign(Object.create({[key]:r[key]}),rest),Object.defineProperty({...r},key,{get:trap}));
 }
 for(const [i,bad] of badRequests.entries())for(const replay of [false,true]){
  const sample=createSip();
  if(!addAccount(sample,a,auth)||!observe(sample,o))throw Error("SIP setup failed");
  if(replay&&!reconcile(sample,"a1",r,auth).ok)throw Error("SIP replay setup failed");
  const before=JSON.stringify(sample),result=reconcile(sample,"a1",bad,auth);
  check(`invalid request ${i} replay ${replay}`,!result.ok&&result.reason==="authority_or_recovery"&&JSON.stringify(sample)===before);
 }
 check("no request hooks executed",traps===0);
 const fresh=createSip();
 if(!addAccount(fresh,a,auth)||!observe(fresh,o))throw Error("SIP setup failed");
 check("null prototype request accepted",reconcile(fresh,"a1",Object.assign(Object.create(null),r),auth).ok);
 check("own request replay accepted",reconcile(fresh,"a1",r,auth).replayed===true);
 return tests
}

export {createSip,addAccount,observe,health,reconcile,revoke,runSipTests};
