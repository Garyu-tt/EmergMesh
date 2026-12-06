const nonemptyString=value=>typeof value==='string'&&value.length>0;
function createIncidentState(){return {incidents:[],plans:[],audit:[]}}

function ingest(s,e){
 if(!e||!nonemptyString(e.tenant)||!nonemptyString(e.target)||!nonemptyString(e.kind)||!nonemptyString(e.id)||!Number.isFinite(e.now)||e.trustedSource!==true)return null;
 const prior=s.incidents.find(i=>i.eventIds.includes(e.id)&&i.tenant===e.tenant);
 if(prior)return prior.target===e.target&&prior.kind===e.kind?prior.id:null;
 const found=s.incidents.find(i=>i.tenant===e.tenant&&i.target===e.target&&i.kind===e.kind&&!["resolved","closed"].includes(i.state));
 if(found){found.eventIds.push(e.id);found.count++;return found.id}
 const id="incident-"+(s.incidents.length+1);s.incidents.push({id,tenant:e.tenant,target:e.target,kind:e.kind,eventIds:[e.id],count:1,state:"detected",attempts:0,opened:e.now});return id;
}

function propose(s,id,p){
 const i=s.incidents.find(x=>x.id===id);
 if(!i||!["detected","diagnosed","retry"].includes(i.state)||!p||!nonemptyString(p.id)||s.plans.some(x=>x.id===p.id)||p.tenant!==i.tenant||p.target!==i.target||!nonemptyString(p.action)||!["diagnostic","reversible","disruptive"].includes(p.risk)||!Number.isSafeInteger(p.epoch)||p.epoch<1)return false;
 s.plans.push({...p,incident:id,state:"proposed"});i.state="planned";return true;
}

function admit(s,planId,env){
 const p=s.plans.find(x=>x.id===planId),i=s.incidents.find(x=>x.id===p?.incident);
 const deny=reason=>({ok:false,reason});
 if(!p||!i||i.state!=="planned"||p.state!=="proposed")return deny("state");
 if(!env||env.policyFresh!==true||env.targetVerified!==true||env.agentVerified!==true||env.grantValid!==true||env.tenant!==i.tenant||env.target!==i.target||env.epoch!==p.epoch||!Number.isFinite(env.now)||env.now<i.opened)return deny("authority");
 // Retries cannot precede the last accepted decision for this incident.
 if(i.lastDecisionAt!==undefined&&env.now<i.lastDecisionAt)return deny("authority");
 if(i.attempts>=2)return deny("attempt_limit");
 if(!Array.isArray(env.allowedActions)||!env.allowedActions.includes(p.action))return deny("action_not_allowed");
 if(env.personal===true&&env.consent!==true)return deny("consent");
 if(p.risk==="disruptive"&&env.approved!==true)return deny("approval");
 if(p.risk!=="diagnostic"&&(env.rollbackVerified!==true||env.checkpointVerified!==true||env.changeWindow!==true))return deny("recovery_gate");
 if(s.plans.some(x=>x.id!==p.id&&x.tenant===p.tenant&&x.target===p.target&&["executing","unknown","rollback_required"].includes(x.state)))return deny("target_busy");
 p.admittedAt=env.now;i.lastDecisionAt=env.now;p.state="executing";i.state="executing";i.attempts++;s.audit.push({event:"admitted",plan:p.id,incident:i.id,time:env.now});return {ok:true};
}

function outcome(s,id,e){
 const p=s.plans.find(x=>x.id===id),i=s.incidents.find(x=>x.id===p?.incident);
 if(!p||!i||p.state!=="executing"||!e||!Number.isFinite(e.now)||!Number.isFinite(p.admittedAt)||e.now<p.admittedAt)return false;
 p.outcomeAt=e.now;i.lastDecisionAt=e.now;
 if(e.known!==true||e.authoritative!==true||e.epoch!==p.epoch){
  p.state="unknown";i.state="reconcile";
  s.audit.push({event:p.state,plan:p.id,incident:i.id,time:e.now});return true;
 }
 if(e.healthy===true&&e.symptomCleared===true){p.state="verified";i.state="resolved"}
 else if(p.risk==="diagnostic"){p.state="failed";i.state=i.attempts>=2?"escalated":"retry"}
 else{p.state="rollback_required";i.state="rollback_required"}
 s.audit.push({event:p.state,plan:p.id,incident:i.id,time:e.now});return true;
}

function rollbackResult(s,id,e){
 const p=s.plans.find(x=>x.id===id),i=s.incidents.find(x=>x.id===p?.incident);
 if(!p||!i||p.state!=="rollback_required"||!e||e.authoritative!==true||e.epoch!==p.epoch||!Number.isFinite(e.now)||!Number.isFinite(p.outcomeAt)||e.now<p.outcomeAt)return false;
 i.lastDecisionAt=e.now;
 p.state=e.restored===true?"rolled_back":"unknown";i.state=e.restored===true&&i.attempts<2?"retry":"escalated";
 s.audit.push({event:p.state,plan:p.id,incident:i.id,time:e.now});return true;
}

function runAutopilotTests(){
 const s=createIncidentState(),e={id:"e1",tenant:"t1",target:"vm1",kind:"audio",now:10,trustedSource:true},tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 check("untrusted event denied",ingest(s,{...e,trustedSource:false})===null);
 const id=ingest(s,e);check("incident created",id==="incident-1");
 check("duplicate event idempotent",ingest(s,e)===id&&s.incidents[0].count===1);
 check("same symptom correlated",ingest(s,{...e,id:"e2"})===id&&s.incidents[0].count===2);
 check("tenant separation",ingest(s,{...e,tenant:"t2"})!==id);
 const p={id:"p1",tenant:"t1",target:"vm1",action:"repair.audio",risk:"reversible",epoch:1};
 check("target substitution denied",!propose(s,id,{...p,target:"vm2"}));
 check("plan created",propose(s,id,p));
 const env={policyFresh:true,targetVerified:true,agentVerified:true,grantValid:true,tenant:"t1",target:"vm1",epoch:1,now:20,allowedActions:["repair.audio"],rollbackVerified:true,checkpointVerified:true,changeWindow:true};
 check("stale epoch denied",!admit(s,"p1",{...env,epoch:2}).ok);
 check("unapproved action denied",!admit(s,"p1",{...env,allowedActions:[]}).ok);
 check("personal consent required",!admit(s,"p1",{...env,personal:true}).ok);
 check("checkpoint required",!admit(s,"p1",{...env,checkpointVerified:false}).ok);
 check("allowed repair admitted",admit(s,"p1",env).ok);
 check("no duplicate dispatch",!admit(s,"p1",env).ok);
 check("failed symptom requires rollback",outcome(s,"p1",{now:21,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:false})&&s.incidents[0].state==="rollback_required");
 check("unverified rollback not accepted",!rollbackResult(s,"p1",{now:22,epoch:1,restored:true}));
 check("verified rollback permits retry",rollbackResult(s,"p1",{now:22,epoch:1,authoritative:true,restored:true})&&s.incidents[0].state==="retry");
 check("second plan",propose(s,id,{...p,id:"p2",risk:"disruptive"}));
 check("disruptive action requires approval",!admit(s,"p2",{...env,now:22}).ok);
 check("approved second attempt",admit(s,"p2",{...env,now:22,approved:true}).ok);
 check("second failed attempt rolled back",outcome(s,"p2",{now:23,known:true,authoritative:true,epoch:1,healthy:false,symptomCleared:false})&&rollbackResult(s,"p2",{now:24,epoch:1,authoritative:true,restored:true}));
 check("retry budget escalates",s.incidents[0].state==="escalated"&&!propose(s,id,{...p,id:"p3"}));
 const i2=ingest(s,{...e,id:"e3",target:"vm3"});propose(s,i2,{...p,id:"p4",target:"vm3"});admit(s,"p4",{...env,target:"vm3"});check("unknown outcome requires reconciliation",outcome(s,"p4",{now:25,known:false})&&s.incidents.find(x=>x.id===i2).state==="reconcile");
 const i3=ingest(s,{...e,id:"e4",target:"vm4"});propose(s,i3,{...p,id:"p5",target:"vm4"});admit(s,"p5",{...env,target:"vm4"});check("verified success closes incident",outcome(s,"p5",{now:26,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:true})&&s.incidents.find(x=>x.id===i3).state==="resolved");
 const malformed=[null,undefined,"",0,1,true,[],{},new String("id")];
 for(const field of ["id","tenant","target","kind"])for(const value of malformed){
  const fresh=createIncidentState(),before=JSON.stringify(fresh);
  check("malformed event "+field+" "+String(value),ingest(fresh,{...e,[field]:value})===null&&JSON.stringify(fresh)===before);
 }
 for(const field of ["id","action"])for(const value of malformed){
  const fresh=createIncidentState(),incident=ingest(fresh,e),before=JSON.stringify(fresh);
  check("malformed plan "+field+" "+String(value),!propose(fresh,incident,{...p,[field]:value})&&JSON.stringify(fresh)===before);
 }
 // An indeterminate outcome is a durable decision in the simulator audit,
 // not verified success. It must be recorded once and leave the target fenced.
 for(const bad of [{known:false},{authoritative:false},{epoch:2}]){
  const x=createIncidentState(),iid=ingest(x,e);
  check("unknown audit plan proposed",propose(x,iid,p));
  check("unknown audit plan admitted",admit(x,p.id,env).ok);
  const evidence={now:31,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:true,...bad};
  check("unknown outcome accepted",outcome(x,p.id,evidence));
  check("unknown outcome recorded once",x.audit.length===2&&JSON.stringify(x.audit[1])===JSON.stringify({event:"unknown",plan:p.id,incident:iid,time:31}));
  check("unknown outcome requires reconciliation",x.incidents[0].state==="reconcile"&&x.plans[0].state==="unknown");
  const before=JSON.stringify(x);
  check("late success cannot overwrite unknown audit",!outcome(x,p.id,{...evidence,known:true,authoritative:true,epoch:1})&&JSON.stringify(x)===before);
  const other=ingest(x,{...e,id:"next",kind:"network"});
  check("another plan proposed",propose(x,other,{...p,id:"other"}));
  check("unknown audit does not release fence",admit(x,"other",env).reason==="target_busy"&&x.audit.length===2);
 }
 for(const epoch of [0,-1,1.5,Infinity,NaN,Number.MAX_SAFE_INTEGER+1,Number.MAX_SAFE_INTEGER+2,"1"]){
  const fresh=createIncidentState(),incident=ingest(fresh,e),before=JSON.stringify(fresh);
  check("unsafe epoch "+String(epoch),!propose(fresh,incident,{...p,epoch})&&JSON.stringify(fresh)===before);
 }
 const maxState=createIncidentState(),maxIncident=ingest(maxState,e);
 check("safe epoch boundary admitted",propose(maxState,maxIncident,{...p,epoch:Number.MAX_SAFE_INTEGER})&&admit(maxState,p.id,{...env,epoch:Number.MAX_SAFE_INTEGER}).ok);
 check("safe epoch boundary verified",outcome(maxState,p.id,{now:21,known:true,authoritative:true,epoch:Number.MAX_SAFE_INTEGER,healthy:true,symptomCleared:true})&&maxState.incidents[0].state==="resolved");
 // Causal time: stale evidence must not advance a synthetic recovery attempt.
 for(const delta of [0,1]){
  const q=createIncidentState(),first=ingest(q,e);
  check("causal setup "+delta,propose(q,first,p));
  let before=JSON.stringify(q);
  check("admission precedes incident "+delta,admit(q,p.id,{...env,now:e.now-1}).reason==="authority"&&JSON.stringify(q)===before);
  check("admission at or after incident "+delta,admit(q,p.id,{...env,now:e.now+delta}).ok);
  before=JSON.stringify(q);
  const result={known:true,authoritative:true,epoch:1,healthy:false,symptomCleared:false};
  check("stale authoritative outcome "+delta,!outcome(q,p.id,{...result,now:e.now+delta-1})&&JSON.stringify(q)===before);
  check("stale unknown outcome "+delta,!outcome(q,p.id,{...result,known:false,now:e.now+delta-1})&&JSON.stringify(q)===before);
  check("causal outcome "+delta,outcome(q,p.id,{...result,now:e.now+2*delta})&&q.plans[0].state==="rollback_required");
  before=JSON.stringify(q);
  const evidence={authoritative:true,epoch:1,restored:true};
  check("stale rollback "+delta,!rollbackResult(q,p.id,{...evidence,now:e.now+2*delta-1})&&JSON.stringify(q)===before);
  check("causal rollback "+delta,rollbackResult(q,p.id,{...evidence,now:e.now+3*delta})&&q.plans[0].state==="rolled_back"&&q.incidents[0].state==="retry");
 }
 // Evidence must not predate the operation whose outcome it certifies.
 for(const risk of ["diagnostic","reversible","disruptive"]){
  const x=createIncidentState(),iid=ingest(x,e),plan={...p,risk};
  check("ordered evidence plan proposed",propose(x,iid,plan));
  check("ordered evidence plan admitted",admit(x,plan.id,{...env,approved:true}).ok);
  const success={now:19,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:true};
  const before=JSON.stringify(x);
  check("pre-admission success rejected without mutation",!outcome(x,plan.id,success)&&JSON.stringify(x)===before);
  check("pre-admission unknown rejected without mutation",!outcome(x,plan.id,{...success,known:false})&&JSON.stringify(x)===before);
  check("current failure accepted",outcome(x,plan.id,{...success,now:21,healthy:false}));
  if(risk!=="diagnostic"){
   const pending=JSON.stringify(x);
   const rollback={now:20,authoritative:true,epoch:1,restored:true};
   check("rollback evidence predating requirement rejected without mutation",!rollbackResult(x,plan.id,rollback)&&JSON.stringify(x)===pending);
   check("same-time rollback evidence accepted",rollbackResult(x,plan.id,{...rollback,now:21})&&x.plans[0].state==="rolled_back"&&x.incidents[0].state==="retry");
  }
 }
 // Equal-time evidence is legal; invalid timestamps and late duplicates must not mutate state.
 for(const risk of ["diagnostic","reversible","disruptive"]){
  const x=createIncidentState(),iid=ingest(x,e);
  check("boundary plan proposed",propose(x,iid,{...p,risk}));
  check("boundary plan admitted",admit(x,p.id,{...env,approved:true}).ok);
  const evidence={now:env.now,known:true,authoritative:true,epoch:p.epoch,healthy:true,symptomCleared:true};
  const before=JSON.stringify(x);
  for(const now of [NaN,Infinity,-Infinity,undefined,"20",null])
   check("invalid evidence clock refuses without mutation",!outcome(x,p.id,{...evidence,now})&&JSON.stringify(x)===before);
  check("same-time success resolves",outcome(x,p.id,evidence)&&x.plans[0].state==="verified"&&x.incidents[0].state==="resolved");
  check("same-time audit records verified outcome",x.audit.length===2&&x.audit[1].event==="verified"&&x.audit[1].time===env.now);
  const after=JSON.stringify(x);
  check("duplicate success refuses without mutation",!outcome(x,p.id,{...evidence,now:env.now+1})&&JSON.stringify(x)===after);
 }

 // Across retries, a new admission cannot precede the prior outcome or rollback.
 for(const risk of ["diagnostic","reversible","disruptive"]){
  const q=createIncidentState(),iid=ingest(q,e);
  check("retry chronology setup",propose(q,iid,{...p,risk})&&admit(q,p.id,{...env,approved:true}).ok);
  check("retry chronology failure",outcome(q,p.id,{now:21,known:true,authoritative:true,epoch:1,healthy:false}));
  if(risk!=="diagnostic")check("retry chronology rollback",rollbackResult(q,p.id,{now:22,authoritative:true,epoch:1,restored:true}));
  check("retry chronology proposed",propose(q,iid,{...p,id:"next",risk}));
  const before=JSON.stringify(q),last=risk==="diagnostic"?21:22;
  check("backdated retry denied without mutation",admit(q,"next",{...env,now:last-1,approved:true}).reason==="authority"&&JSON.stringify(q)===before);
  check("same-time retry accepted",admit(q,"next",{...env,now:last,approved:true}).ok);
 }

 // Rejected future evidence must not poison a later valid retry's chronology.
 for(const risk of ["reversible","disruptive"]){
  const q=createIncidentState(),iid=ingest(q,e);
  check("clock isolation initial admission",propose(q,iid,{...p,risk})&&admit(q,p.id,{...env,approved:true}).ok);
  check("clock isolation rollback required",outcome(q,p.id,{now:21,known:true,authoritative:true,epoch:1,healthy:false}));
  const before=JSON.stringify(q);
  const evidence={now:1000,authoritative:true,epoch:1,restored:true};
  for(const bad of [{authoritative:false},{epoch:2},{authoritative:"true"},{epoch:"1"}])
   check("future invalid rollback leaves clock unchanged",!rollbackResult(q,p.id,{...evidence,...bad})&&JSON.stringify(q)===before);
  check("earlier valid rollback accepted",rollbackResult(q,p.id,{...evidence,now:22})&&q.incidents[0].lastDecisionAt===22);
  check("clock isolation next plan",propose(q,iid,{...p,id:"next",risk}));
  const pending=JSON.stringify(q);
  check("future denied admission leaves clock unchanged",admit(q,"next",{...env,now:1000,approved:true,grantValid:false}).reason==="authority"&&JSON.stringify(q)===pending);
  check("future duplicate rollback leaves clock unchanged",!rollbackResult(q,p.id,evidence)&&JSON.stringify(q)===pending);
  check("earlier authorized retry accepted",admit(q,"next",{...env,now:22,approved:true}).ok&&q.incidents[0].attempts===2);
  check("retry can verify at same time",outcome(q,"next",{now:22,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:true})&&q.incidents[0].state==="resolved");
  check("audit contains only accepted decisions",q.audit.map(a=>a.time).join(",")==="20,21,22,22,22");
 }
 return tests;
}

export {createIncidentState,ingest,propose,admit,outcome,rollbackResult,runAutopilotTests};
