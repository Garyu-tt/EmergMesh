function createAccessState(){
return {devices:[{id:"vm-1",tenant:"t1",kind:"workspace",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"laptop-1",tenant:"t1",kind:"corporate",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"personal-1",tenant:"t1",kind:"personal",owner:"u1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"agent-vm",tenant:"t1",kind:"agent_workspace",owner:"a1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"vm-2",tenant:"t2",kind:"workspace",owner:"u2",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]}],grants:[],sessions:[],journal:[]}}

function issueGrant(s,issuer,g,now){
const d=s.devices.find(x=>x.id===g?.target);
if(!d||issuer?.valid!==true||issuer.tenant!==d.tenant||issuer.canDelegate!==true||!issuer.targets?.includes(d.id)||!g.id||!g.task||!g.subject||!["human","agent"].includes(g.subjectKind)||!Array.isArray(g.actions)||!g.actions.length||!Number.isFinite(now)||!Number.isFinite(g.expires)||g.expires<=now||g.expires-now>900||s.grants.some(x=>x.id===g.id)||!g.actions.every(x=>d.capabilities.includes(x)&&issuer.actions?.includes(x)))return false;
s.grants.push({...g,actions:[...new Set(g.actions)],tenant:d.tenant,epoch:d.epoch,revoked:false});return true}

function authorize(s,subject,r,env){
const deny=reason=>({ok:false,reason});
const d=s.devices.find(x=>x.id===r?.target),g=s.grants.find(x=>x.id===r?.grant);
if(subject?.valid!==true||!subject.id||!["human","agent"].includes(subject.kind)||!d||!g||!Number.isFinite(env?.now))return deny("invalid");
if(subject.tenant!==d.tenant||g.tenant!==d.tenant||g.subject!==subject.id||g.subjectKind!==subject.kind||g.target!==d.id||g.task!==r.task||!g.actions.includes(r.action)||!d.capabilities.includes(r.action))return deny("scope");
if(g.revoked||env.now>=g.expires||env.policyFresh!==true||env.targetVerified!==true||env.epoch!==d.epoch||g.epoch!==d.epoch||!d.online)return deny("stale_or_unavailable");
if(subject.kind==="agent"&&env.agentIdentityVerified!==true)return deny("agent_identity");
if(d.kind==="personal"&&!(env.consent?.active===true&&env.consent.owner===d.owner&&env.consent.target===d.id&&env.consent.subject===subject.id&&env.consent.task===r.task&&env.consent.session===r.session&&env.consent.actions?.includes(r.action)&&env.consent.expires>env.now))return deny("personal_consent");
if(["screen","input"].includes(r.action)&&d.kind!=="agent_workspace"&&d.owner!==subject.id&&env.interactiveApproved!==true)return deny("interactive_approval");
if(r.action==="repair"&&env.changeApproved!==true)return deny("change_approval");
if(r.action==="input"&&s.sessions.some(x=>x.target===d.id&&x.id!==r.session&&x.active&&x.input))return deny("input_busy");
return {ok:true}}

function openSession(s,subject,r,env){
if(!r?.session||s.sessions.some(x=>x.id===r.session))return {ok:false,reason:"session_id"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
s.sessions.push({id:r.session,target:r.target,subject:subject.id,subjectKind:subject.kind,tenant:subject.tenant,grant:r.grant,task:r.task,input:r.action==="input",active:true});
s.journal.push({event:"opened",session:r.session,target:r.target,subject:subject.id,subjectKind:subject.kind,tenant:subject.tenant,grant:r.grant,task:r.task});return a}

function execute(s,subject,r,env){
const x=s.sessions.find(x=>x.id===r?.session);
if(!x||!x.active||x.subject!==subject?.id||x.subjectKind!==subject?.kind||x.tenant!==subject?.tenant||x.target!==r.target||x.grant!==r.grant||x.task!==r.task)return {ok:false,reason:"session_scope"};
const a=authorize(s,subject,r,env);if(!a.ok)return a;
if(r.action==="input"&&!x.input)return {ok:false,reason:"input_session_required"};
s.journal.push({event:"authorized_action",session:x.id,target:x.target,subject:x.subject,subjectKind:x.subjectKind,tenant:x.tenant,grant:x.grant,task:x.task,action:r.action});return a}

function revoke(s,issuer,id){
const g=s.grants.find(x=>x.id===id);if(!g||issuer?.valid!==true||issuer.tenant!==g.tenant||issuer.canDelegate!==true||!issuer.targets?.includes(g.target))return false;
g.revoked=true;for(const x of s.sessions)if(x.grant===id)x.active=false;return true}

function validateWorkspace(w){
if(!w||!w.id||!w.tenant||!w.owner||!["human","agent"].includes(w.ownerKind)||!["windows","linux"].includes(w.os)||!w.baseDigest||!w.profile||!w.recoveryPolicy)return false;
return ["ram","cpu","disk","gpu"].every(k=>Number.isFinite(w.minimum?.[k])&&Number.isFinite(w.maximum?.[k])&&w.minimum[k]>=0&&w.maximum[k]>=w.minimum[k])&&w.minimum.ram>0&&w.minimum.cpu>0&&w.minimum.disk>0}

function runAccessTests(){
const s=createAccessState(),issuer={valid:true,tenant:"t1",canDelegate:true,targets:["vm-1","laptop-1","personal-1","agent-vm"],actions:["diagnose","repair","screen","input"]},agent={valid:true,id:"a1",tenant:"t1",kind:"agent"},env={now:10,policyFresh:true,targetVerified:true,epoch:1,agentIdentityVerified:true,interactiveApproved:true,changeApproved:true},g={id:"g1",target:"vm-1",subject:"a1",subjectKind:"agent",task:"ticket-1",actions:["diagnose","screen","input","repair"],expires:100},r={session:"s1",grant:"g1",target:"vm-1",task:"ticket-1",action:"input"};const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
check("explicit scoped grant",issueGrant(s,issuer,g,10));
check("cross tenant delegation denied",!issueGrant(s,issuer,{...g,id:"g2",target:"vm-2"},10));
check("grant without typed subject refused",!issueGrant(s,issuer,{...g,id:"untyped",subjectKind:undefined},10));
check("grant with invalid subject kind refused",!issueGrant(s,issuer,{...g,id:"bad-kind",subjectKind:"device"},10));
check("human cannot use an agent grant even with matching identifier",!openSession(s,{...agent,kind:"human"},r,{...env,agentIdentityVerified:false}).ok);
check("agent can open approved employee VM",openSession(s,agent,r,env).ok);
check("human cannot reuse an agent session",!execute(s,{...agent,kind:"human"},r,{...env,agentIdentityVerified:false}).ok);
check("human grant",issueGrant(s,issuer,{...g,id:"human-grant",subjectKind:"human",actions:["diagnose"]},10));
check("agent cannot use human grant",!openSession(s,agent,{...r,session:"human-session",grant:"human-grant",action:"diagnose"},env).ok);
check("human can use human grant",openSession(s,{...agent,kind:"human"},{...r,session:"human-session",grant:"human-grant",action:"diagnose"},env).ok);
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

// Same identifier, distinct principal types: the session and audit evidence must be distinguishable.
const human={...agent,kind:"human"},hr={...r,session:"human-session",grant:"human-grant",action:"diagnose"};
check("typed human action",execute(s,human,hr,env).ok);
for(const [request,kind] of [[r,"agent"],[hr,"human"]]){
 const session=s.sessions.find(x=>x.id===request.session),opened=s.journal.find(x=>x.event==="opened"&&x.session===request.session);
 check("typed session "+kind,session.subjectKind===kind&&session.tenant==="t1"&&session.grant===request.grant);
 check("typed open evidence "+kind,opened.subjectKind===kind&&opened.tenant==="t1"&&opened.grant===request.grant);
}
check("typed human action evidence",s.journal.some(x=>x.event==="authorized_action"&&x.session===hr.session&&x.subjectKind==="human"&&x.tenant==="t1"&&x.grant===hr.grant));
const h=s.sessions.find(x=>x.id===hr.session),before=s.journal.length;
h.subjectKind="agent";
check("inconsistent stored session kind denied",!execute(s,human,hr,env).ok&&s.journal.length===before);
h.subjectKind="human";h.tenant="t2";
check("inconsistent stored session tenant denied",!execute(s,human,hr,env).ok&&s.journal.length===before);
h.tenant="t1";
check("valid session retry",execute(s,human,hr,env).ok);
return tests}

export {createAccessState,issueGrant,authorize,openSession,execute,revoke,validateWorkspace,runAccessTests};
