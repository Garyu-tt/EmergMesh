function createIncidentState(){return {incidents:[],plans:[],audit:[]}}

function ingest(s,e){
 if(!e||!e.tenant||!e.target||!e.kind||!e.id||!Number.isFinite(e.now)||e.trustedSource!==true)return null;
 const prior=s.incidents.find(i=>i.eventIds.includes(e.id)&&i.tenant===e.tenant);
 if(prior)return prior.target===e.target&&prior.kind===e.kind?prior.id:null;
 const found=s.incidents.find(i=>i.tenant===e.tenant&&i.target===e.target&&i.kind===e.kind&&!["resolved","closed"].includes(i.state));
 if(found){found.eventIds.push(e.id);found.count++;return found.id}
 const id="incident-"+(s.incidents.length+1);s.incidents.push({id,tenant:e.tenant,target:e.target,kind:e.kind,eventIds:[e.id],count:1,state:"detected",attempts:0,opened:e.now});return id;
}

function propose(s,id,p){
 const i=s.incidents.find(x=>x.id===id);
 if(!i||!["detected","diagnosed","retry"].includes(i.state)||!p||!p.id||s.plans.some(x=>x.id===p.id)||p.tenant!==i.tenant||p.target!==i.target||!p.action||!["diagnostic","reversible","disruptive"].includes(p.risk)||!Number.isInteger(p.epoch)||p.epoch<1)return false;
 s.plans.push({...p,incident:id,state:"proposed"});i.state="planned";return true;
}

function admit(s,planId,env){
 const p=s.plans.find(x=>x.id===planId),i=s.incidents.find(x=>x.id===p?.incident);
 const deny=reason=>({ok:false,reason});
 if(!p||!i||i.state!=="planned"||p.state!=="proposed")return deny("state");
 if(!env||env.policyFresh!==true||env.targetVerified!==true||env.agentVerified!==true||env.grantValid!==true||env.tenant!==i.tenant||env.target!==i.target||env.epoch!==p.epoch||!Number.isFinite(env.now))return deny("authority");
 if(i.attempts>=2)return deny("attempt_limit");
 if(!Array.isArray(env.allowedActions)||!env.allowedActions.includes(p.action))return deny("action_not_allowed");
 if(env.personal===true&&env.consent!==true)return deny("consent");
 if(p.risk==="disruptive"&&env.approved!==true)return deny("approval");
 if(p.risk!=="diagnostic"&&(env.rollbackVerified!==true||env.checkpointVerified!==true||env.changeWindow!==true))return deny("recovery_gate");
 if(s.plans.some(x=>x.id!==p.id&&x.tenant===p.tenant&&x.target===p.target&&["executing","unknown","rollback_required"].includes(x.state)))return deny("target_busy");
 p.state="executing";i.state="executing";i.attempts++;s.audit.push({event:"admitted",plan:p.id,incident:i.id,time:env.now});return {ok:true};
}

function outcome(s,id,e){
 const p=s.plans.find(x=>x.id===id),i=s.incidents.find(x=>x.id===p?.incident);
 if(!p||!i||p.state!=="executing"||!e||!Number.isFinite(e.now))return false;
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
 if(!p||!i||p.state!=="rollback_required"||!e||e.authoritative!==true||e.epoch!==p.epoch||!Number.isFinite(e.now))return false;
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
 check("disruptive action requires approval",!admit(s,"p2",env).ok);
 check("approved second attempt",admit(s,"p2",{...env,approved:true}).ok);
 check("second failed attempt rolled back",outcome(s,"p2",{now:23,known:true,authoritative:true,epoch:1,healthy:false,symptomCleared:false})&&rollbackResult(s,"p2",{now:24,epoch:1,authoritative:true,restored:true}));
 check("retry budget escalates",s.incidents[0].state==="escalated"&&!propose(s,id,{...p,id:"p3"}));
 const i2=ingest(s,{...e,id:"e3",target:"vm3"});propose(s,i2,{...p,id:"p4",target:"vm3"});admit(s,"p4",{...env,target:"vm3"});check("unknown outcome requires reconciliation",outcome(s,"p4",{now:25,known:false})&&s.incidents.find(x=>x.id===i2).state==="reconcile");
 const i3=ingest(s,{...e,id:"e4",target:"vm4"});propose(s,i3,{...p,id:"p5",target:"vm4"});admit(s,"p5",{...env,target:"vm4"});check("verified success closes incident",outcome(s,"p5",{now:26,known:true,authoritative:true,epoch:1,healthy:true,symptomCleared:true})&&s.incidents.find(x=>x.id===i3).state==="resolved");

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

 // Old outcome/rollback receipts must be inert while the next attempt is active.
 for(const secondRisk of ["diagnostic","reversible","disruptive"]){
  const q=createIncidentState(),iid=ingest(q,e);
  const bad={now:21,known:true,authoritative:true,epoch:1,healthy:false,symptomCleared:false};
  const restored={now:22,authoritative:true,epoch:1,restored:true};
  check("retry receipt setup "+secondRisk,propose(q,iid,p)&&admit(q,p.id,env).ok&&outcome(q,p.id,bad)&&rollbackResult(q,p.id,restored));
  const next={...p,id:"next-attempt",epoch:2,risk:secondRisk};
  check("retry proposed "+secondRisk,propose(q,iid,next));
  check("new epoch admitted "+secondRisk,admit(q,next.id,{...env,epoch:2,now:23,approved:true}).ok);
  const snapshot=JSON.stringify(q);
  check("old outcome inert during retry "+secondRisk,!outcome(q,p.id,{...bad,now:24,healthy:true,symptomCleared:true})&&JSON.stringify(q)===snapshot);
  check("old rollback inert during retry "+secondRisk,!rollbackResult(q,p.id,{...restored,now:24})&&JSON.stringify(q)===snapshot);
  check("new attempt resolves "+secondRisk,outcome(q,next.id,{...bad,now:25,epoch:2,healthy:true,symptomCleared:true})&&q.incidents[0].state==="resolved"&&q.incidents[0].attempts===2);
  check("audit attributes both attempts "+secondRisk,JSON.stringify(q.audit.map(a=>[a.event,a.plan,a.incident,a.time]))===JSON.stringify([["admitted",p.id,iid,20],["rollback_required",p.id,iid,21],["rolled_back",p.id,iid,22],["admitted",next.id,iid,23],["verified",next.id,iid,25]]));
 }
 return tests;
}

export {createIncidentState,ingest,propose,admit,outcome,rollbackResult,runAutopilotTests};
