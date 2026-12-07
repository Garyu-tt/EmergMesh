function createAccessState(){
return {devices:[{id:"vm-1",tenant:"t1",kind:"workspace",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"laptop-1",tenant:"t1",kind:"corporate",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"personal-1",tenant:"t1",kind:"personal",owner:"u1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"agent-vm",tenant:"t1",kind:"agent_workspace",owner:"a1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"vm-2",tenant:"t2",kind:"workspace",owner:"u2",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]}],grants:[],sessions:[],journal:[]}}

// A scope is a list of exact values, never a substring or a custom includes method.
// Snapshot only dense own string data; never use caller array methods or inherited slots.
function scopeList(scope){
 if(!Array.isArray(scope))return null;
 const length=scope.length;
 if(Reflect.ownKeys(scope).length!==length+1)return null;
 const values=[];
 for(let i=0;i<length;i++){
  const entry=Object.getOwnPropertyDescriptor(scope,String(i));
  if(!entry||!Object.hasOwn(entry,"value")||typeof entry.value!=="string")return null;
  values.push(entry.value);
 }
 return values;
}
function scopeHas(scope,value){return scopeList(scope)?.includes(value)===true}

function issueGrant(s,issuer,g,now){
const d=s.devices.find(x=>x.id===g?.target),actions=scopeList(g?.actions);
if(!d||issuer?.valid!==true||issuer.tenant!==d.tenant||issuer.canDelegate!==true||!scopeHas(issuer.targets,d.id)||!g.id||!g.task||!g.subject||!actions?.length||!Number.isFinite(now)||!Number.isFinite(g.expires)||g.expires<=now||g.expires-now>900||s.grants.some(x=>x.id===g.id)||!actions.every(x=>d.capabilities.includes(x)&&scopeHas(issuer.actions,x)))return false;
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
// Ordinary malformed arrays must not add a grant or invoke caller methods.
let scopeHooks=0;
const malformedScope=value=>{
 const inherited=new Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:value}));
 const getter=[];Object.defineProperty(getter,"0",{get(){scopeHooks++;return value},enumerable:true});
 return [inherited,getter,Object.assign([value],{every(){scopeHooks++;return true}}),Object.assign([value],{[Symbol.iterator](){scopeHooks++;return [value][Symbol.iterator]()}}),new Array(1),[value,1]];
};
for(const bad of malformedScope("vm-1"))check("non-own-data target scope refused",!issueGrant(s,{...issuer,targets:bad},g,10));
for(const bad of malformedScope("diagnose")){
 check("non-own-data issuer action scope refused",!issueGrant(s,{...issuer,actions:bad},{...g,actions:["diagnose"]},10));
 check("non-own-data grant action list refused",!issueGrant(s,issuer,{...g,actions:bad},10));
}
check("malformed own-data scope has no effect",s.grants.length===0&&scopeHooks===0);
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
for(const bad of malformedScope("vm-1"))check("non-own-data revoke refused",!revoke(s,{...issuer,targets:bad},"g1")&&s.sessions[0].active&&!s.grants[0].revoked);
check("revocation closes session",revoke(s,issuer,"g1")&&!execute(s,agent,r,env).ok);
check("corporate laptop grant",issueGrant(s,issuer,{...g,id:"g3",target:"laptop-1"},10));
check("corporate diagnostics independent of guest VM",openSession(s,agent,{...r,session:"s3",grant:"g3",target:"laptop-1",action:"diagnose"},env).ok);
check("personal grant",issueGrant(s,issuer,{...g,id:"g4",target:"personal-1",actions:["screen"]},10));
const pr={...r,session:"s4",grant:"g4",target:"personal-1",action:"screen"};
check("personal requires explicit consent",!openSession(s,agent,pr,env).ok);
const consent={active:true,owner:"u1",target:"personal-1",subject:"a1",task:"ticket-1",session:"s4",actions:["screen"],expires:50};
for(const bad of ["screenshot",{includes:()=>true},42,null])check("malformed consent scope refused",!openSession(s,agent,pr,{...env,consent:{...consent,actions:bad}}).ok);
for(const bad of [Infinity,"50",NaN,10])check("malformed or expired consent refused",!openSession(s,agent,pr,{...env,consent:{...consent,expires:bad}}).ok);
for(const bad of malformedScope("screen"))check("non-own-data consent refused",!openSession(s,agent,pr,{...env,consent:{...consent,actions:bad}}).ok);
check("personal scoped consent",openSession(s,agent,pr,{...env,consent}).ok);
check("malformed consent cannot continue session",!execute(s,agent,pr,{...env,consent:{...consent,actions:"screenshot"}}).ok);
for(const bad of malformedScope("screen"))check("non-own-data consent cannot continue",!execute(s,agent,pr,{...env,consent:{...consent,actions:bad}}).ok);
check("no scope hooks invoked",scopeHooks===0);
check("withdrawn consent blocks continued use",!execute(s,agent,pr,{...env,consent:{...consent,active:false}}).ok);
check("own agent workspace grant",issueGrant(s,issuer,{...g,id:"g5",target:"agent-vm",actions:["input"]},10));
check("agent workspace same session interface",openSession(s,agent,{...r,session:"s5",grant:"g5",target:"agent-vm"},env).ok);
const w={id:"w1",tenant:"t1",owner:"u1",ownerKind:"human",os:"windows",baseDigest:"base1",profile:"office",recoveryPolicy:"r1",minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:12,cpu:4,disk:80,gpu:0}};
check("human workspace standard",validateWorkspace(w));
check("agent workspace same standard",validateWorkspace({...w,id:"a-vm",owner:"a1",ownerKind:"agent",os:"linux",profile:"agent"}));
check("resource limits validated",!validateWorkspace({...w,maximum:{...w.maximum,ram:2}}));
// A grant owns a deduplicated snapshot; later caller edits are not a new grant.
const lifetime=createAccessState(),requested=["diagnose","diagnose"],permitted=["diagnose","repair"];
const owner={...issuer,targets:["vm-1"],actions:permitted};
check("mutable duplicate scope accepted",issueGrant(lifetime,owner,{...g,actions:requested},10));
check("grant snapshot deduplicated and detached",lifetime.grants[0].actions.length===1&&lifetime.grants[0].actions[0]==="diagnose"&&lifetime.grants[0].actions!==requested&&lifetime.grants[0].actions!==permitted);
requested.splice(0,requested.length,"repair","input");permitted.push("input");
check("caller edits cannot enlarge grant",lifetime.grants[0].actions.length===1&&lifetime.grants[0].actions[0]==="diagnose");
const lr={...r,action:"diagnose"};
check("original action still opens session",openSession(lifetime,agent,lr,env).ok);
const journalCount=lifetime.journal.length;
for(const action of ["repair","input"])check("caller edits cannot authorize a new action",!execute(lifetime,agent,{...lr,action},env).ok&&lifetime.journal.length===journalCount);
check("original action remains authorized",execute(lifetime,agent,lr,env).ok);
check("explicit revoke still closes snapshot grant",revoke(lifetime,owner,g.id)&&!execute(lifetime,agent,lr,env).ok);
check("frozen dense scope accepted",issueGrant(lifetime,issuer,{...g,id:"g-frozen",actions:Object.freeze(["diagnose"])},10));
return tests}

export {createAccessState,issueGrant,authorize,openSession,execute,revoke,validateWorkspace,runAccessTests};
