function createAccessState(){
return {devices:[{id:"vm-1",tenant:"t1",kind:"workspace",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"laptop-1",tenant:"t1",kind:"corporate",owner:"u1",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]},{id:"personal-1",tenant:"t1",kind:"personal",owner:"u1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"agent-vm",tenant:"t1",kind:"agent_workspace",owner:"a1",epoch:1,online:true,capabilities:["diagnose","screen","input"]},{id:"vm-2",tenant:"t2",kind:"workspace",owner:"u2",epoch:1,online:true,capabilities:["diagnose","repair","screen","input"]}],grants:[],sessions:[],journal:[]}}

function issueGrant(s,issuer,g,now){
const d=s.devices.find(x=>x.id===g?.target);
if(!d||issuer?.valid!==true||issuer.tenant!==d.tenant||issuer.canDelegate!==true||!issuer.targets?.includes(d.id)||!g.id||!g.task||!g.subject||!Array.isArray(g.actions)||!g.actions.length||!Number.isFinite(now)||!Number.isFinite(g.expires)||g.expires<=now||g.expires-now>900||s.grants.some(x=>x.id===g.id)||!g.actions.every(x=>d.capabilities.includes(x)&&issuer.actions?.includes(x)))return false;
s.grants.push({...g,actions:[...new Set(g.actions)],tenant:d.tenant,epoch:d.epoch,revoked:false});return true}

// Trusted local endpoint evidence only. No server connectivity, grant or remote
// operator acknowledgement is needed to stop. This is an offline policy model.
function localEmergencyStop(s,local){
 const d=s.devices.find(x=>x.id===local?.target);
 if(!d||local?.verified!==true||local.local!==true||local.id!==d.owner||
    local.tenant!==d.tenant||local.epoch!==d.epoch)return false;
 const previous=Object.hasOwn(d,"localStopGeneration")?d.localStopGeneration:0;
 // Exhausted/corrupt generation stays latched closed rather than wrapping.
 d.localStopGeneration=Number.isSafeInteger(previous)&&previous>=0&&previous<Number.MAX_SAFE_INTEGER?previous+1:null;
 const closedSessions=[];
 for(const x of s.sessions)if(x.target===d.id&&x.active){x.active=false;closedSessions.push(x.id)}
 s.journal.push({event:"local_emergency_stop",target:d.id,subject:d.owner,epoch:d.epoch,
  generation:d.localStopGeneration,closedSessions});
 return true
}

function localConsentCurrent(d,subject,r,env){
 if(!Object.hasOwn(d,"localStopGeneration"))return true;
 const c=env.localConsent,g=d.localStopGeneration;
 return Number.isSafeInteger(g)&&g>0&&c?.verified===true&&c.local===true&&c.active===true&&
  c.owner===d.owner&&c.tenant===d.tenant&&c.target===d.id&&c.epoch===d.epoch&&
  c.generation===g&&c.subject===subject.id&&c.task===r.task&&c.session===r.session&&
  Array.isArray(c.actions)&&c.actions.includes(r.action)&&Number.isFinite(c.expires)&&c.expires>env.now
}

function authorize(s,subject,r,env){
const deny=reason=>({ok:false,reason});
const d=s.devices.find(x=>x.id===r?.target),g=s.grants.find(x=>x.id===r?.grant);
if(subject?.valid!==true||!subject.id||!["human","agent"].includes(subject.kind)||!d||!g||!Number.isFinite(env?.now))return deny("invalid");
if(subject.tenant!==d.tenant||g.tenant!==d.tenant||g.subject!==subject.id||g.target!==d.id||g.task!==r.task||!g.actions.includes(r.action)||!d.capabilities.includes(r.action))return deny("scope");
if(g.revoked||env.now>=g.expires||env.policyFresh!==true||env.targetVerified!==true||env.epoch!==d.epoch||g.epoch!==d.epoch||!d.online)return deny("stale_or_unavailable");
if(subject.kind==="agent"&&env.agentIdentityVerified!==true)return deny("agent_identity");
if(!localConsentCurrent(d,subject,r,env))return deny("local_consent_required");
if(d.kind==="personal"&&!(env.consent?.active===true&&env.consent.owner===d.owner&&env.consent.target===d.id&&env.consent.subject===subject.id&&env.consent.task===r.task&&env.consent.session===r.session&&env.consent.actions?.includes(r.action)&&env.consent.expires>env.now))return deny("personal_consent");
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
const g=s.grants.find(x=>x.id===id);if(!g||issuer?.valid!==true||issuer.tenant!==g.tenant||issuer.canDelegate!==true||!issuer.targets?.includes(g.target))return false;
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
// Local emergency stop is authoritative even when broker/endpoint connectivity is unavailable.
const stopState=createAccessState(),owner={verified:true,local:true,id:"u1",tenant:"t1",target:"vm-1",epoch:1};
check("local stop fixture grant",issueGrant(stopState,issuer,g,10));
check("local stop fixture open",openSession(stopState,agent,r,env).ok);
check("local stop fixture screen",openSession(stopState,agent,{...r,session:"view",action:"screen"},env).ok);
check("local stop independent target grant",issueGrant(stopState,issuer,{...g,id:"other-grant",target:"laptop-1"},10));
const other={...r,session:"other",grant:"other-grant",target:"laptop-1"};
check("local stop independent target session",openSession(stopState,agent,other,env).ok);
for(const invalid of [{...owner,local:false},{...owner,verified:false},{...owner,id:"a1"},{...owner,tenant:"t2"},{...owner,epoch:2}]){
 const before=JSON.stringify(stopState);
 check("untrusted local stop denied without mutation",!localEmergencyStop(stopState,invalid)&&JSON.stringify(stopState)===before);
}
stopState.devices.find(d=>d.id==="vm-1").online=false;
check("local emergency stop works offline",localEmergencyStop(stopState,owner));
check("local emergency stop closes all target sessions",stopState.sessions.filter(x=>x.target==="vm-1").every(x=>!x.active));
check("local emergency stop audit",stopState.journal.at(-1).event==="local_emergency_stop"&&stopState.journal.at(-1).closedSessions.length===2);
check("local emergency stop isolates other device",execute(stopState,agent,other,env).ok);
stopState.devices.find(d=>d.id==="vm-1").online=true;
check("old remote input and screen stay revoked",!execute(stopState,agent,r,env).ok&&!execute(stopState,agent,{...r,session:"view",action:"screen"},env).ok);
const fresh={...r,session:"fresh"};
check("broker approval alone cannot reconnect",!openSession(stopState,agent,fresh,env).ok);
const approval={verified:true,local:true,active:true,owner:"u1",tenant:"t1",target:"vm-1",epoch:1,generation:1,subject:"a1",task:r.task,session:"fresh",actions:["input","screen"],expires:50};
for(const bad of [{...approval,generation:0},{...approval,session:"s1"},{...approval,verified:false},{...approval,expires:10},{...approval,owner:"a1"},{...approval,tenant:"t2"},{...approval,epoch:2},{...approval,actions:["screen"]}]){
 check("stale or mismatched local consent cannot reconnect",!openSession(stopState,agent,fresh,{...env,localConsent:bad}).ok);
}
check("fresh local consent reconnects",openSession(stopState,agent,fresh,{...env,localConsent:approval}).ok);
check("fresh local consent checked per action",execute(stopState,agent,{...fresh,action:"screen"},{...env,localConsent:approval}).ok&&!execute(stopState,agent,{...fresh,action:"repair"},{...env,localConsent:approval}).ok);
check("withdrawn renewed local consent blocks further input",!execute(stopState,agent,fresh,{...env,localConsent:{...approval,active:false}}).ok);
const {active:ignoredActive,...missingActive}=approval;
check("missing active evidence denies continued input",!execute(stopState,agent,fresh,{...env,localConsent:missingActive}).ok);
check("renewed local consent expires during session",!execute(stopState,agent,fresh,{...env,now:50,localConsent:approval}).ok);
check("second local stop revokes fresh session",localEmergencyStop(stopState,owner)&&!execute(stopState,agent,fresh,{...env,localConsent:approval}).ok);
check("old generation cannot open another session",!openSession(stopState,agent,{...fresh,session:"fresh2"},{...env,localConsent:{...approval,session:"fresh2"}}).ok);
stopState.devices.find(d=>d.id==="vm-1").localStopGeneration=Number.MAX_SAFE_INTEGER;
check("local stop generation never wraps",localEmergencyStop(stopState,owner)&&stopState.devices.find(d=>d.id==="vm-1").localStopGeneration===null);
check("exhausted local generation fails closed",!openSession(stopState,agent,{...fresh,session:"fresh3"},{...env,localConsent:{...approval,session:"fresh3",generation:null}}).ok);
const w={id:"w1",tenant:"t1",owner:"u1",ownerKind:"human",os:"windows",baseDigest:"base1",profile:"office",recoveryPolicy:"r1",minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:12,cpu:4,disk:80,gpu:0}};
check("human workspace standard",validateWorkspace(w));
check("agent workspace same standard",validateWorkspace({...w,id:"a-vm",owner:"a1",ownerKind:"agent",os:"linux",profile:"agent"}));
check("resource limits validated",!validateWorkspace({...w,maximum:{...w.maximum,ram:2}}));
return tests}

export {createAccessState,issueGrant,authorize,openSession,execute,revoke,localEmergencyStop,validateWorkspace,runAccessTests};
