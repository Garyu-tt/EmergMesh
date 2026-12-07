function createAccessState(){
return {devices:[{id:"vm-1",tenant:"t1",kind:"workspace",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"laptop-1",tenant:"t1",kind:"corporate",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"personal-1",tenant:"t1",kind:"personal",owner:"u1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"agent-vm",tenant:"t1",kind:"agent_workspace",owner:"a1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"vm-2",tenant:"t2",kind:"workspace",owner:"u2",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]}],grants:[],sessions:[],journal:[]}}

// A scope is a list of exact values, never a substring or a custom includes method.
function scopeHas(scope,value){
 if(!Array.isArray(scope))return false;
 let found=false;
 for(let i=0;i<scope.length;i++){
  const entry=Object.getOwnPropertyDescriptor(scope,String(i));
  if(!entry||!Object.hasOwn(entry,"value")||typeof entry.value!=="string")return false;
  if(entry.value===value)found=true;
 }
 return found;
}

function issueGrant(s,issuer,g,now){
const d=s.devices.find(x=>x.id===g?.target);
if(!d||issuer?.valid!==true||issuer.tenant!==d.tenant||issuer.canDelegate!==true||!scopeHas(issuer.targets,d.id)||!g.id||!g.task||!g.subject||!Array.isArray(g.actions)||!g.actions.length||!Number.isFinite(now)||!Number.isFinite(g.expires)||g.expires<=now||g.expires-now>900||s.grants.some(x=>x.id===g.id))return false;
const actions=[];
for(let i=0;i<g.actions.length;i++){
 const entry=Object.getOwnPropertyDescriptor(g.actions,String(i));
 if(!entry||!Object.hasOwn(entry,"value")||!d.capabilities.includes(entry.value)||!scopeHas(issuer.actions,entry.value))return false;
 actions.push(entry.value);
}
s.grants.push({...g,actions:[...new Set(actions)],tenant:d.tenant,epoch:d.epoch,revoked:false});return true}

function authorize(s,subject,r,env){
const deny=reason=>({ok:false,reason});
const d=s.devices.find(x=>x.id===r?.target),g=s.grants.find(x=>x.id===r?.grant);
if(subject?.valid!==true||!subject.id||!["human","agent"].includes(subject.kind)||!d||!g||!Number.isFinite(env?.now))return deny("invalid");
if(subject.tenant!==d.tenant||g.tenant!==d.tenant||g.subject!==subject.id||g.target!==d.id||g.task!==r.task||!g.actions.includes(r.action)||!d.capabilities.includes(r.action))return deny("scope");
if(g.revoked||env.now>=g.expires||env.policyFresh!==true||env.targetVerified!==true||env.epoch!==d.epoch||g.epoch!==d.epoch||!d.online)return deny("stale_or_unavailable");
if(subject.kind==="agent"&&env.agentIdentityVerified!==true)return deny("agent_identity");
if(d.kind==="personal"&&!(env.consent?.active===true&&env.consent.owner===d.owner&&env.consent.target===d.id&&env.consent.subject===subject.id&&env.consent.task===r.task&&env.consent.session===r.session&&scopeHas(env.consent.actions,r.action)&&Number.isFinite(env.consent.expires)&&env.consent.expires>env.now))return deny("personal_consent");
if(["screen","input"].includes(r.action)&&d.kind!=="agent_workspace"&&d.owner!==subject.id&&env.interactiveApproved!==true)return deny("interactive_approval");
if(r.action==="repair"&&env.changeApproved!==true)return deny("change_approval");
if(r.action==="input"&&s.sessions.some(x=>x.target===d.id&&x.id!==r.session&&x.active&&x.input))return deny("input_busy");
return {ok:true}}

function openSession(s,subject,r,env){
if(!r?.session||s.sessions.some(x=>x.id===r.session))return {ok:false,reason:"session_id"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
s.sessions.push({id:r.session,target:r.target,subject:subject.id,grant:r.grant,task:r.task,input:r.action==="input",active:true});
s.journal.push({event:"opened",session:r.session,target:r.target,subject:subject.id,task:r.task});return a}

function execute(s,subject,r,env){
const x=s.sessions.find(x=>x.id===r?.session);
if(!x||!x.active||x.subject!==subject?.id||x.target!==r.target||x.grant!==r.grant||x.task!==r.task)return {ok:false,reason:"session_scope"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
if(r.action==="input"&&!x.input)return {ok:false,reason:"input_session_required"};
s.journal.push({event:"authorized_action",session:x.id,target:x.target,subject:x.subject,task:x.task,action:r.action});return a}

function revoke(s,issuer,id){
const g=s.grants.find(x=>x.id===id);if(!g||issuer?.valid!==true||issuer.tenant!==g.tenant||issuer.canDelegate!==true||!scopeHas(issuer.targets,g.target))return false;
g.revoked=true;for(const x of s.sessions)if(x.grant===id)x.active=false;return true}

function validateWorkspace(w){
if(!w||!w.id||!w.tenant||!w.owner||!["human","agent"].includes(w.ownerKind)||!["windows","linux"].includes(w.os)||!w.baseDigest||!w.profile||!w.recoveryPolicy)return false;
return ["ram","cpu","disk","gpu"].every(k=>Number.isFinite(w.minimum?.[k])&&Number.isFinite(w.maximum?.[k])&&w.minimum[k]>=0&&w.maximum[k]>=w.minimum[k])&&w.minimum.ram>0&&w.minimum.cpu>0&&w.minimum.disk>0}

function runAccessTests(){
const s=createAccessState(),issuer={valid:true,tenant:"t1",canDelegate:true,targets:["vm-1","laptop-1","personal-1","agent-vm"],actions:["diagnose","repair","screen","input"]},agent={valid:true,id:"a1",tenant:"t1",kind:"agent"},env={now:10,policyFresh:true,targetVerified:true,epoch:1,agentIdentityVerified:true,interactiveApproved:true,changeApproved:true},g={id:"g1",target:"vm-1",subject:"a1",task:"ticket-1",actions:["diagnose","screen","input","repair"],expires:100},r={session:"s1",grant:"g1",target:"vm-1",task:"ticket-1",action:"input"};const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
for(const bad of ["vm-1-other",{includes:()=>true},42,null])check("malformed delegation target refused",!issueGrant(s,{...issuer,targets:bad},g,10));
for(const bad of ["diagnose screen input repair extra",{includes:()=>true},42,null])check("malformed delegation actions refused",!issueGrant(s,{...issuer,actions:bad},g,10));
check("malformed delegation creates no grants",s.grants.length===0);
const limited={...issuer,actions:["diagnose"]};
const denied={...g,id:"snapshot-denied",actions:["repair"]};
denied.actions.every=()=>true;
check("overridden every cannot approve repair",!issueGrant(s,limited,denied,10));
let accessorCalls=0;
const accessor=["diagnose"];Object.defineProperty(accessor,"0",{get(){accessorCalls++;return "diagnose"}});
for(const actions of [Array(1),["diagnose",,"diagnose"],accessor])check("non-dense or accessor grant refused",!issueGrant(s,limited,{...denied,actions},10));
check("invalid action getter never invoked",accessorCalls===0);
check("malformed actions create no grants",s.grants.length===0);
const isolated=createAccessState(),altered=["diagnose","diagnose"];
altered[Symbol.iterator]=function*(){yield "repair"};
altered.every=()=>false;
check("valid own values used instead of caller methods",issueGrant(isolated,limited,{...g,actions:altered},10));
check("stored actions are validated deduplicated snapshot",JSON.stringify(isolated.grants[0].actions)==='["diagnose"]');
altered[0]="repair";
check("caller mutation cannot change stored scope",isolated.grants[0].actions[0]==="diagnose");
let scopeGetterCalls=0;
const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:"vm-1"}));
const accessorScope=(value)=>{const a=[value,"other"];Object.defineProperty(a,"1",{get(){scopeGetterCalls++;return "other"}});return a};
for(const targets of [inherited,["vm-1",,],accessorScope("vm-1"),["vm-1",null]]){
 check("malformed own target scope refused",!issueGrant(s,{...issuer,targets},g,10));
}
for(const actions of [["diagnose",,"repair","screen","input"],accessorScope("diagnose"),["diagnose",null]]){
 check("malformed own action scope refused",!issueGrant(s,{...issuer,actions},g,10));
}
check("invalid issuer scopes leave grants empty",s.grants.length===0);
check("issuer scope getters never invoked",scopeGetterCalls===0);
check("explicit scoped grant",issueGrant(s,issuer,g,10));
check("cross tenant delegation denied",!issueGrant(s,issuer,{...g,id:"g2",target:"vm-2"},10));
check("agent can open approved employee VM",openSession(s,agent,r,env).ok);
check("approved repair within session",execute(s,agent,{...r,action:"repair"},env).ok);
check("repair requires change approval",!execute(s,agent,{...r,action:"repair"},{...env,changeApproved:false}).ok);
check("task substitution denied",!execute(s,agent,{...r,task:"other"},env).ok);
check("second input session denied",!openSession(s,agent,{...r,session:"s2"},env).ok);
check("expired grant denied",!execute(s,agent,r,{...env,now:100}).ok);
check("stale placement denied",!execute(s,agent,r,{...env,epoch:2}).ok);
check("unverified agent denied",!execute(s,agent,r,{...env,agentIdentityVerified:false}).ok);
for(const bad of ["vm-1-other",{includes:()=>true},42,null])check("malformed revocation target refused",!revoke(s,{...issuer,targets:bad},"g1")&&s.sessions[0].active&&!s.grants[0].revoked);
for(const targets of [inherited,["vm-1",,],accessorScope("vm-1")])check("invalid own revocation scope preserves grant and session",!revoke(s,{...issuer,targets},"g1")&&s.sessions[0].active&&!s.grants[0].revoked);
check("revocation scope getters never invoked",scopeGetterCalls===0);
check("revocation closes session",revoke(s,issuer,"g1")&&!execute(s,agent,r,env).ok);
check("corporate laptop grant",issueGrant(s,issuer,{...g,id:"g3",target:"laptop-1"},10));
check("corporate diagnostics independent of guest VM",openSession(s,agent,{...r,session:"s3",grant:"g3",target:"laptop-1",action:"diagnose"},env).ok);
check("personal grant",issueGrant(s,issuer,{...g,id:"g4",target:"personal-1",actions:["screen"]},10));
const pr={...r,session:"s4",grant:"g4",target:"personal-1",action:"screen"};
check("personal requires explicit consent",!openSession(s,agent,pr,env).ok);
const consent={active:true,owner:"u1",target:"personal-1",subject:"a1",task:"ticket-1",session:"s4",actions:["screen"],expires:50};
for(const bad of ["screenshot",{includes:()=>true},42,null])check("malformed consent scope refused",!openSession(s,agent,pr,{...env,consent:{...consent,actions:bad}}).ok);
for(const bad of [Infinity,"50",NaN,10])check("malformed or expired consent refused",!openSession(s,agent,pr,{...env,consent:{...consent,expires:bad}}).ok);
check("personal scoped consent",openSession(s,agent,pr,{...env,consent}).ok);
check("malformed consent cannot continue session",!execute(s,agent,pr,{...env,consent:{...consent,actions:"screenshot"}}).ok);
const journalBefore=s.journal.length;
for(const actions of [["screen",,],accessorScope("screen"),["screen",false]]){
 check("malformed consent scope cannot continue",!execute(s,agent,pr,{...env,consent:{...consent,actions}}).ok);
 check("malformed consent scope cannot open",!openSession(s,agent,{...pr,session:"new"},{...env,consent:{...consent,session:"new",actions}}).ok);
}
check("denied consent leaves journal unchanged",s.journal.length===journalBefore);
check("consent scope getters never invoked",scopeGetterCalls===0);
const frozenActions=Object.freeze(["screen"]);
check("frozen dense consent remains valid",execute(s,agent,pr,{...env,consent:{...consent,actions:frozenActions}}).ok);
check("withdrawn consent blocks continued use",!execute(s,agent,pr,{...env,consent:{...consent,active:false}}).ok);
check("own agent workspace grant",issueGrant(s,issuer,{...g,id:"g5",target:"agent-vm",actions:["input"]},10));
check("agent workspace same session interface",openSession(s,agent,{...r,session:"s5",grant:"g5",target:"agent-vm"},env).ok);
const w={id:"w1",tenant:"t1",owner:"u1",ownerKind:"human",os:"windows",baseDigest:"base1",profile:"office",recoveryPolicy:"r1",minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:12,cpu:4,disk:80,gpu:0}};
check("human workspace standard",validateWorkspace(w));
check("agent workspace same standard",validateWorkspace({...w,id:"a-vm",owner:"a1",ownerKind:"agent",os:"linux",profile:"agent"}));
check("resource limits validated",!validateWorkspace({...w,maximum:{...w.maximum,ram:2}}));
return tests}

export {createAccessState,issueGrant,authorize,openSession,execute,revoke,validateWorkspace,runAccessTests};
