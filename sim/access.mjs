function createAccessState(){
return {devices:[{id:"vm-1",tenant:"t1",kind:"workspace",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"laptop-1",tenant:"t1",kind:"corporate",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"personal-1",tenant:"t1",kind:"personal",owner:"u1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"agent-vm",tenant:"t1",kind:"agent_workspace",owner:"a1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"vm-2",tenant:"t2",kind:"workspace",owner:"u2",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]}],grants:[],sessions:[],journal:[]}}

// Authority scopes are lists of exact identifiers, never substring matches.
function scopeIncludes(values,value){
return Array.isArray(values)&&typeof value==="string"&&value.length>0&&[...values].every(x=>typeof x==="string"&&x.length>0)&&values.includes(value)}

function issueGrant(s,issuer,g,now){
const d=s.devices.find(x=>x.id===g?.target);
if(!d||issuer?.valid!==true||issuer.tenant!==d.tenant||issuer.canDelegate!==true||!scopeIncludes(issuer.targets,d.id)||!g.id||!g.task||!g.subject||!Array.isArray(g.actions)||!g.actions.length||!Number.isFinite(now)||!Number.isFinite(g.expires)||g.expires<=now||g.expires-now>900||s.grants.some(x=>x.id===g.id)||![...g.actions].every(x=>scopeIncludes(d.capabilities,x)&&scopeIncludes(issuer.actions,x)))return false;
s.grants.push({...g,actions:[...new Set(g.actions)],tenant:d.tenant,epoch:d.epoch,issuedAt:now,revoked:false});return true}

function authorize(s,subject,r,env){
const deny=reason=>({ok:false,reason});
const d=s.devices.find(x=>x.id===r?.target),g=s.grants.find(x=>x.id===r?.grant);
if(subject?.valid!==true||!subject.id||!["human","agent"].includes(subject.kind)||!d||!g||!Number.isFinite(env?.now))return deny("invalid");
if(subject.tenant!==d.tenant||g.tenant!==d.tenant||g.subject!==subject.id||g.target!==d.id||g.task!==r.task||!g.actions.includes(r.action)||!d.capabilities.includes(r.action))return deny("scope");
if(g.revoked||!Number.isFinite(g.issuedAt)||env.now<g.issuedAt||env.now>=g.expires||env.policyFresh!==true||env.targetVerified!==true||env.epoch!==d.epoch||g.epoch!==d.epoch||d.online!==true)return deny("stale_or_unavailable");
if(subject.kind==="agent"&&env.agentIdentityVerified!==true)return deny("agent_identity");
if(d.kind==="personal"&&!(env.consent?.active===true&&env.consent.owner===d.owner&&env.consent.target===d.id&&env.consent.subject===subject.id&&env.consent.task===r.task&&env.consent.session===r.session&&scopeIncludes(env.consent.actions,r.action)&&Number.isFinite(env.consent.expires)&&env.consent.expires>env.now))return deny("personal_consent");
if(["screen","input"].includes(r.action)&&d.kind!=="agent_workspace"&&d.owner!==subject.id&&env.interactiveApproved!==true)return deny("interactive_approval");
if(r.action==="repair"&&env.changeApproved!==true)return deny("change_approval");
if(r.action==="input"&&s.sessions.some(x=>x.target===d.id&&x.id!==r.session&&x.active&&x.input))return deny("input_busy");
return {ok:true}}

function openSession(s,subject,r,env){
if(typeof r?.session!=="string"||r.session.length===0||s.sessions.some(x=>x.id===r.session))return {ok:false,reason:"session_id"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
s.sessions.push({id:r.session,target:r.target,subject:subject.id,grant:r.grant,task:r.task,input:r.action==="input",active:true});
s.journal.push({event:"opened",session:r.session,target:r.target,subject:subject.id,task:r.task});return a}

function execute(s,subject,r,env){
if(typeof r?.session!=="string"||r.session.length===0)return {ok:false,reason:"session_scope"};
const x=s.sessions.find(x=>x.id===r?.session);
if(!x||!x.active||x.subject!==subject?.id||x.target!==r.target||x.grant!==r.grant||x.task!==r.task)return {ok:false,reason:"session_scope"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
if(r.action==="input"&&!x.input)return {ok:false,reason:"input_session_required"};
s.journal.push({event:"authorized_action",session:x.id,target:x.target,subject:x.subject,task:x.task,action:r.action});return a}

function revoke(s,issuer,id){
const g=s.grants.find(x=>x.id===id);if(!g||issuer?.valid!==true||issuer.tenant!==g.tenant||issuer.canDelegate!==true||!scopeIncludes(issuer.targets,g.target))return false;
g.revoked=true;for(const x of s.sessions)if(x.grant===id)x.active=false;return true}

function validateWorkspace(w){
if(!w||!w.id||!w.tenant||!w.owner||!["human","agent"].includes(w.ownerKind)||!["windows","linux"].includes(w.os)||!w.baseDigest||!w.profile||!w.recoveryPolicy)return false;
return ["ram","cpu","disk","gpu"].every(k=>Number.isFinite(w.minimum?.[k])&&Number.isFinite(w.maximum?.[k])&&w.minimum[k]>=0&&w.maximum[k]>=w.minimum[k])&&w.minimum.ram>0&&w.minimum.cpu>0&&w.minimum.disk>0}

function runAccessTests(){
const s=createAccessState(),issuer={valid:true,tenant:"t1",canDelegate:true,targets:["vm-1","laptop-1","personal-1","agent-vm"],actions:["diagnose","repair","screen","input"]},agent={valid:true,id:"a1",tenant:"t1",kind:"agent"},env={now:10,policyFresh:true,targetVerified:true,epoch:1,agentIdentityVerified:true,interactiveApproved:true,changeApproved:true},g={id:"g1",target:"vm-1",subject:"a1",task:"ticket-1",actions:["diagnose","screen","input","repair"],expires:100},r={session:"s1",grant:"g1",target:"vm-1",task:"ticket-1",action:"input"};const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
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
check("revocation closes session",revoke(s,issuer,"g1")&&!execute(s,agent,r,env).ok);
check("corporate laptop grant",issueGrant(s,issuer,{...g,id:"g3",target:"laptop-1"},10));
check("corporate diagnostics independent of guest VM",openSession(s,agent,{...r,session:"s3",grant:"g3",target:"laptop-1",action:"diagnose"},env).ok);
check("personal grant",issueGrant(s,issuer,{...g,id:"g4",target:"personal-1",actions:["screen"]},10));
const pr={...r,session:"s4",grant:"g4",target:"personal-1",action:"screen"};
check("personal requires explicit consent",!openSession(s,agent,pr,env).ok);
const consent={active:true,owner:"u1",target:"personal-1",subject:"a1",task:"ticket-1",session:"s4",actions:["screen"],expires:50};
check("personal scoped consent",openSession(s,agent,pr,{...env,consent}).ok);
check("withdrawn consent blocks continued use",!execute(s,agent,pr,{...env,consent:{...consent,active:false}}).ok);
check("own agent workspace grant",issueGrant(s,issuer,{...g,id:"g5",target:"agent-vm",actions:["input"]},10));
check("agent workspace same session interface",openSession(s,agent,{...r,session:"s5",grant:"g5",target:"agent-vm"},env).ok);
const w={id:"w1",tenant:"t1",owner:"u1",ownerKind:"human",os:"windows",baseDigest:"base1",profile:"office",recoveryPolicy:"r1",minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:12,cpu:4,disk:80,gpu:0}};
check("human workspace standard",validateWorkspace(w));
check("agent workspace same standard",validateWorkspace({...w,id:"a-vm",owner:"a1",ownerKind:"agent",os:"linux",profile:"agent"}));
check("resource limits validated",!validateWorkspace({...w,maximum:{...w.maximum,ram:2}}));
// Synthetic authority evidence must fail closed without creating grants or sessions.
const strict=createAccessState(),sg={...g,id:"strict",target:"personal-1",actions:["screen"]};
for(const bad of ["personal-1",["personal-1",null],["personal-1",,]]){
 const before=JSON.stringify(strict);
 check("malformed delegated targets denied",!issueGrant(strict,{...issuer,targets:bad},sg,10)&&JSON.stringify(strict)===before);
}
for(const bad of ["screens",["screen",null],["screen",,]]){
 const before=JSON.stringify(strict);
 check("malformed delegated actions denied",!issueGrant(strict,{...issuer,actions:bad},sg,10)&&JSON.stringify(strict)===before);
}
check("sparse requested actions denied",!issueGrant(strict,issuer,{...sg,actions:["screen",,]},10)&&strict.grants.length===0);
check("exact personal grant allowed",issueGrant(strict,issuer,sg,10));
const sr={...pr,session:"strict-session",grant:"strict"};
const sc={...consent,session:sr.session};
for(const bad of ["screens",["screen",null],["screen",,]]){
 const before=JSON.stringify(strict);
 check("malformed personal consent denied",!openSession(strict,agent,sr,{...env,consent:{...sc,actions:bad}}).ok&&JSON.stringify(strict)===before);
}
check("exact consent allowed",openSession(strict,agent,sr,{...env,consent:sc}).ok);
for(const bad of ["personal-1",["personal-1",null],["personal-1",,]]){
 const before=JSON.stringify(strict);
 check("malformed revoker targets denied",!revoke(strict,{...issuer,targets:bad},"strict")&&JSON.stringify(strict)===before);
}
check("exact revoke closes session",revoke(strict,issuer,"strict")&&!strict.sessions[0].active);

const journalBefore=JSON.stringify(s.journal);
for(const expires of [Infinity,"50",NaN,null,10,9]){
 check("invalid personal consent expiry "+String(expires),!execute(s,agent,pr,{...env,consent:{...consent,expires}}).ok);
}
const personal=s.devices.find(x=>x.id==="personal-1");
for(const online of ["false",1,{},null,undefined]){
 personal.online=online;
 check("nonboolean online observation "+String(online),!execute(s,agent,pr,{...env,consent}).ok);
}
check("rejected evidence leaves journal unchanged",JSON.stringify(s.journal)===journalBefore);
personal.online=true;
check("finite consent permits existing session",execute(s,agent,pr,{...env,consent}).ok);

// Session keys are durable audit identifiers, not caller-owned object identities.
{
const isolated=createAccessState();
check("session identifier fixture grant",issueGrant(isolated,issuer,g,10));
for(const [i,session] of [undefined,null,"",1,true,{},[],["s1"],new String("s1")].entries()){
 const before=JSON.stringify(isolated);
 const request={...r,session};
 check("reject malformed session open "+i,openSession(isolated,agent,request,env).reason==="session_id");
 check("reject malformed session execute "+i,execute(isolated,agent,request,env).reason==="session_scope");
 check("malformed session leaves state unchanged "+i,JSON.stringify(isolated)===before);
}
check("valid session opens after malformed requests",openSession(isolated,agent,r,env).ok);
check("valid session executes",execute(isolated,agent,r,env).ok);
const before=JSON.stringify(isolated);
check("duplicate string session refused",openSession(isolated,agent,r,env).reason==="session_id");
check("duplicate refusal is atomic",JSON.stringify(isolated)===before);
check("valid session can be revoked",revoke(isolated,issuer,g.id)&&!execute(isolated,agent,r,env).ok);
}
{
// Grant time is injected by the issuer boundary, never by the request.
const temporal=createAccessState(), tg={...g,id:"time-grant",issuedAt:-999,expires:100},tr={...r,grant:tg.id,session:"time-session"};
check("grant records authoritative issuance time",issueGrant(temporal,issuer,tg,10)&&temporal.grants[0].issuedAt===10);
const before=JSON.stringify(temporal);
check("grant not usable before issuance",!authorize(temporal,agent,tr,{...env,now:9}).ok);
check("early session rejected without mutation",!openSession(temporal,agent,tr,{...env,now:9}).ok&&JSON.stringify(temporal)===before);
check("grant usable at issuance boundary",openSession(temporal,agent,tr,env).ok);
const opened=JSON.stringify(temporal);
check("backdated continued use refused without mutation",!execute(temporal,agent,tr,{...env,now:9}).ok&&JSON.stringify(temporal)===opened);
check("last instant before expiry accepted",execute(temporal,agent,tr,{...env,now:99}).ok);
check("exact expiry refused",!execute(temporal,agent,tr,{...env,now:100}).ok);
for(const issuedAt of [undefined,null,NaN,Infinity,-Infinity,"10"]){
 const invalid={...temporal,grants:[{...temporal.grants[0],issuedAt}]};
 check("missing or invalid trusted issuance refused: "+String(issuedAt),!authorize(invalid,agent,tr,env).ok);
}
check("revoked grant still refused",revoke(temporal,issuer,tg.id)&&!authorize(temporal,agent,tr,env).ok);
}
return tests}

export {createAccessState,issueGrant,authorize,openSession,execute,revoke,validateWorkspace,runAccessTests};
