// Scope is a dense array of nonempty string identifiers, never a substring or a sparse list.
function hasScope(scope,id){
 if(!Array.isArray(scope)||scope.length===0)return false;
 let found=false;
 for(let i=0;i<scope.length;i++){
  const entry=Object.getOwnPropertyDescriptor(scope,i);
  if(!entry||!Object.hasOwn(entry,"value")||typeof entry.value!=="string"||entry.value.length===0)return false;
  if(entry.value===id)found=true;
 }
 return found
}

function createSip(){return {accounts:[],observations:[],changes:[]}}

function addAccount(s,a,auth){
 if(!a||!a.id||!a.tenant||!a.principal||!a.workspace||!a.provider||!a.secretRef||!["direct","pbx"].includes(a.mode)||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.actions,"sip.manage")||!hasScope(auth.workspaces,a.workspace)||s.accounts.some(x=>x.id===a.id))return false;
 if(Object.keys(a).some(k=>!["id","tenant","principal","workspace","provider","secretRef","mode"].includes(k)))return false;
 s.accounts.push({...a,revision:1,enabled:true});return true
}

function observe(s,e){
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
 if(!a||!a.enabled||!r||typeof r.id!=="string"||!r.id.trim()||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.workspaces,a.workspace)||!hasScope(auth.actions,"sip.apply")||r.revision!==a.revision||r.targetVerified!==true||r.secretAvailable!==true||r.ownershipVerified!==true||r.rollbackVerified!==true||!Number.isFinite(r.now))return {ok:false,reason:"authority_or_recovery"};
 const old=s.changes.find(x=>x.id===r.id);if(old)return old.account===id&&old.revision===r.revision?{ok:true,replayed:true}:{ok:false,reason:"conflict"};
 if(!o||o.revision!==a.revision||o.time>r.now||r.now-o.time>90||o.call!=="idle")return {ok:false,reason:"active_or_unknown_call"};
 if(s.changes.some(x=>x.account===id&&x.state==="reconcile_required"))return {ok:false,reason:"reconciliation_required"};
 if(s.changes.some(x=>x.account===id&&x.state==="pending"))return {ok:false,reason:"pending"};
 s.changes.push({id:r.id,account:id,revision:r.revision,state:"pending"});return {ok:true,action:"eligible_for_scoped_apply"}
}

function revoke(s,id,auth){const a=s.accounts.find(x=>x.id===id);if(!a||auth?.verified!==true||auth.tenant!==a.tenant||!hasScope(auth.actions,"sip.manage")||!hasScope(auth.workspaces,a.workspace))return false;if(!a.enabled)return true;a.enabled=false;a.revision++;return true}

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
 for(const [name,badId] of [["numeric",1],["boolean",true],["object",{}],["array",["c1"]],["blank","  "],["empty",""],["null",null],["undefined",undefined],["symbol",Symbol("id")]]){
  const before=JSON.stringify(s);
  const result=reconcile(s,"a1",{...r,id:badId,now:13},auth);
  check("reject "+name+" change ID before mutation",!result.ok&&result.reason==="authority_or_recovery"&&JSON.stringify(s)===before);
 }
 check("active call blocks change",observe(s,{...o,time:14,call:"active"})&&!reconcile(s,"a1",r,auth).ok);
 check("unknown call blocks change",observe(s,{...o,time:15,call:"unknown"})&&!reconcile(s,"a1",{...r,now:15},auth).ok);
 check("idle allows reviewed apply",observe(s,{...o,time:16})&&reconcile(s,"a1",{...r,now:16},auth).ok);
 check("replay idempotent",reconcile(s,"a1",{...r,now:16},auth).replayed);
 check("pending change blocks concurrent update",!reconcile(s,"a1",{...r,id:"c2",now:16},auth).ok);
 s.changes[0].state="reconcile_required";
 const before=JSON.stringify(s);
 check("unresolved apply blocks new change",reconcile(s,"a1",{...r,id:"c3",now:16},auth).reason==="reconciliation_required"&&JSON.stringify(s)===before);
 check("old receipt replay does not enqueue",reconcile(s,"a1",{...r,now:16},auth).replayed&&JSON.stringify(s)===before);
 check("other account can reconcile independently",observe(s,{...o,account:"a2",time:16})&&reconcile(s,"a2",{...r,id:"other",now:16},auth).ok);
 s.changes[0].state="succeeded";
 check("resolved apply permits new change",reconcile(s,"a1",{...r,id:"c3",now:16},auth).ok);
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
 const revoked=JSON.stringify(s);
 check("authorized repeat revoke is idempotent",revoke(s,"a1",auth)&&JSON.stringify(s)===revoked);
 check("foreign repeat revoke is denied",!revoke(s,"a1",{...auth,tenant:"t2"})&&JSON.stringify(s)===revoked);
 check("unverified repeat revoke is denied",!revoke(s,"a1",{...auth,verified:false})&&JSON.stringify(s)===revoked);
 check("out of scope repeat revoke is denied",!revoke(s,"a1",{...auth,workspaces:["w2"]})&&JSON.stringify(s)===revoked);
 check("repeat revoke without action is denied",!revoke(s,"a1",{...auth,actions:["sip.apply"]})&&JSON.stringify(s)===revoked);
 // Health classifies registration before audio; microphone failure precedes media failure.
 const statuses=["registered","auth_failed","unreachable","unregistered","unknown"];
 const audio=["healthy","failed","unknown"],mic=["ready","failed","unknown"];
 const expected=[["healthy","microphone_failed","registered_unverified"],["media_failed","microphone_failed","media_failed"],["registered_unverified","microphone_failed","registered_unverified"]];
 for(const registration of statuses)for(const [i,media] of audio.entries())for(const [j,microphone] of mic.entries())for(const call of ["idle","active","unknown"]){
  const isolated=createSip();
  const sample={...o,registration,media,microphone,call};
  const want=registration==="registered"?expected[i][j]:registration;
  check(`health matrix ${registration}/${media}/${microphone}/${call}`,addAccount(isolated,a,auth)&&observe(isolated,sample)&&health(isolated,a.id,sample.time)===want);
 }
 // A health classification must never outlive its observation or account.
 for(const registration of statuses)for(const media of audio)for(const microphone of mic){
  const sample=createSip(),event={...o,registration,media,microphone};
  check("health lifecycle setup "+registration+"/"+media+"/"+microphone,addAccount(sample,a,auth)&&observe(sample,event));
  const before=JSON.stringify(sample);
  check("future observation hidden",health(sample,a.id,event.time-1)==="unknown");
  check("expired classification hidden",health(sample,a.id,event.time+91)==="unknown");
  check("missing account takes precedence",health(sample,"absent",NaN)==="disabled_or_missing");
  check("health reads do not mutate",JSON.stringify(sample)===before);
  check("health lifecycle revoke",revoke(sample,a.id,auth));
  const revoked=JSON.stringify(sample);
  check("revoked account hides fresh classification",health(sample,a.id,event.time)==="disabled_or_missing");
  check("revoked account hides invalid query",health(sample,a.id,NaN)==="disabled_or_missing");
  check("revoked health read does not mutate",JSON.stringify(sample)===revoked);
 }
 // Reconciliation requires an idle observation within the inclusive 90-unit window.
 for(const [now,eligible] of [[9,false],[10,true],[99,true],[100,true],[101,false],[NaN,false],[Infinity,false]]){
  const sample=createSip();
  addAccount(sample,a,auth);
  observe(sample,{...o,media:"healthy"});
  const before=JSON.stringify(sample);
  const outcome=reconcile(sample,"a1",{...r,now},auth);
  check("SIP reconciliation age "+now,outcome.ok===eligible);
  check("SIP health age "+now,health(sample,"a1",now)===(eligible?"healthy":"unknown"));
  check("SIP reconciliation state "+now,eligible?sample.changes.length===1&&sample.changes[0].state==="pending":JSON.stringify(sample)===before);
 }
 for(const [now,maxAge,healthy] of [[10,0,true],[11,0,false],[9,0,false],[10,-1,false],[10,NaN,false],[10,Infinity,false],[20,10,true],[20,9,false]]){
  const sample=createSip();
  addAccount(sample,a,auth);observe(sample,{...o,media:"healthy"});
  check("SIP custom health window "+now+"/"+maxAge,health(sample,"a1",now,maxAge)===(healthy?"healthy":"unknown"));
 }
 // Scope authority comes only from own indexed data, not caller methods or inherited entries.
 for(const field of ["actions","workspaces"]){
  const good=auth[field],missing=field==="actions"?["other"]:["w2"];
  let calls=0;
  const forced=Object.assign([...missing],{includes(){calls++;return true}});
  const forged=Object.assign([null],{[Symbol.iterator]:function*(){calls++;yield* good},includes(){calls++;return true}});
  const inherited=Array(good.length);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),good));
  const accessor=[...good];Object.defineProperty(accessor,0,{get(){calls++;return good[0]}});
  for(const [name,scope] of [["forced includes",forced],["forged iterator",forged],["inherited entry",inherited],["accessor",accessor]]){
   const lab=createSip(),bad={...auth,[field]:scope};
   const empty=JSON.stringify(lab);
   check(field+" "+name+" add refusal",!addAccount(lab,a,bad)&&JSON.stringify(lab)===empty);
   check(field+" "+name+" setup",addAccount(lab,a,auth)&&observe(lab,o));
   const before=JSON.stringify(lab);
   check(field+" "+name+" apply refusal",!reconcile(lab,a.id,r,bad).ok&&JSON.stringify(lab)===before);
   check(field+" "+name+" revoke refusal",!revoke(lab,a.id,bad)&&JSON.stringify(lab)===before);
  }
  const lab=createSip(),frozen={...auth,[field]:Object.freeze([...good])};
  check(field+" frozen scope works",addAccount(lab,a,frozen)&&observe(lab,o)&&reconcile(lab,a.id,r,frozen).ok&&revoke(lab,a.id,frozen));
  check(field+" no untrusted scope method invoked",calls===0);
 }
 return tests
}

export {createSip,addAccount,observe,health,reconcile,revoke,runSipTests};
