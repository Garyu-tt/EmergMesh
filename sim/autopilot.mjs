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
 if(!i||!["detected","diagnosed","retry"].includes(i.state)||!p||!p.id||s.plans.some(x=>x.id===p.id)||p.tenant!==i.tenant||p.target!==i.target||!p.action||!["diagnostic","reversible","disruptive"].includes(p.risk)||!Number.isSafeInteger(p.epoch)||p.epoch<1)return false;
 s.plans.push({...p,incident:id,state:"proposed"});i.state="planned";return true;
}

function admit(s,planId,env){
 const p=s.plans.find(x=>x.id===planId),i=s.incidents.find(x=>x.id===p?.incident);
 const deny=reason=>({ok:false,reason});
 if(!p||!i||i.state!=="planned"||p.state!=="proposed")return deny("state");
 if(!env||env.policyFresh!==true||env.targetVerified!==true||env.agentVerified!==true||env.grantValid!==true||env.tenant!==i.tenant||env.target!==i.target||env.epoch!==p.epoch||!Number.isFinite(env.now))return deny("authority");
 if(i.attempts>=2)return deny("attempt_limit");
 if(!Array.isArray(env.allowedActions))return deny("action_not_allowed");
 let allowed=false;
 for(let j=0;j<env.allowedActions.length;j++){
  if(!Object.hasOwn(env.allowedActions,j)||typeof env.allowedActions[j]!=="string"||!env.allowedActions[j].length)return deny("action_not_allowed");
  if(env.allowedActions[j]===p.action)allowed=true;
 }
 if(!allowed)return deny("action_not_allowed");
 if(env.personal!==undefined&&typeof env.personal!=="boolean")return deny("authority");
 if(env.personal===true&&env.consent!==true)return deny("consent");
 if(p.risk==="disruptive"&&env.approved!==true)return deny("approval");
 if(p.risk!=="diagnostic"&&(env.rollbackVerified!==true||env.checkpointVerified!==true||env.changeWindow!==true))return deny("recovery_gate");
 if(s.plans.some(x=>x.id!==p.id&&x.tenant===p.tenant&&x.target===p.target&&["executing","unknown","rollback_required"].includes(x.state)))return deny("target_busy");
 p.state="executing";i.state="executing";i.attempts++;s.audit.push({event:"admitted",plan:p.id,incident:i.id,time:env.now});return {ok:true};
}

function outcome(s,id,e){
 const p=s.plans.find(x=>x.id===id),i=s.incidents.find(x=>x.id===p?.incident);
 if(!p||!i||p.state!=="executing"||!e||!Number.isFinite(e.now))return false;
 if(e.known!==true||e.authoritative!==true||e.epoch!==p.epoch){p.state="unknown";i.state="reconcile";s.audit.push({event:p.state,plan:p.id,incident:i.id,time:e.now});return true}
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
 // Unknown outcomes must be recorded just like successful or failed outcomes.
 for(const fields of [{known:false,authoritative:true,epoch:1},{known:true,authoritative:false,epoch:1},{known:true,authoritative:true,epoch:2}]){
  const fresh=createIncidentState(),incident=ingest(fresh,e);
  check("unknown fixture proposal",propose(fresh,incident,p));
  check("unknown fixture admission",admit(fresh,p.id,env).ok);
  check("uncertain outcome requires reconciliation",outcome(fresh,p.id,{now:30,...fields})&&fresh.plans[0].state==="unknown"&&fresh.incidents[0].state==="reconcile");
  const expected={event:"unknown",plan:p.id,incident,time:30};
  check("uncertain outcome audited exactly once",fresh.audit.length===2&&JSON.stringify(fresh.audit[1])===JSON.stringify(expected));
  check("duplicate uncertain outcome refused",!outcome(fresh,p.id,{now:31,...fields})&&fresh.audit.length===2);
 }
 // Explicitly malformed authority metadata must not bypass consent or allowlist gates.
 for(const bad of [null,0,1,"true","false",{},[]]){
  const fresh=createIncidentState(),incident=ingest(fresh,e);
  propose(fresh,incident,p);const before=JSON.stringify(fresh);
  check("malformed personal classification refused",!admit(fresh,p.id,{...env,personal:bad}).ok&&JSON.stringify(fresh)===before);
  check("valid personal classification still requires consent",!admit(fresh,p.id,{...env,personal:true}).ok&&JSON.stringify(fresh)===before);
  check("explicit nonpersonal control",admit(fresh,p.id,{...env,personal:false}).ok);
 }
 for(const list of [["repair.audio",null],["repair.audio",1],["repair.audio",""],["repair.audio",,],Object.assign(["other"],{includes:()=>true})]){
  const fresh=createIncidentState(),incident=ingest(fresh,e);propose(fresh,incident,p);
  const before=JSON.stringify(fresh);
  check("malformed or unauthorized action list refused",!admit(fresh,p.id,{...env,allowedActions:list}).ok&&JSON.stringify(fresh)===before);
  check("valid action list permits retry",admit(fresh,p.id,{...env,allowedActions:["other","repair.audio"]}).ok);
 }
 for(const epoch of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,Infinity,"1"]){
  const fresh=createIncidentState(),incident=ingest(fresh,e);const before=JSON.stringify(fresh);
  check("unsafe proposal epoch refused",!propose(fresh,incident,{...p,epoch})&&JSON.stringify(fresh)===before);
  check("maximum safe epoch allowed",propose(fresh,incident,{...p,epoch:Number.MAX_SAFE_INTEGER}));
 }
 return tests;
}

export {createIncidentState,ingest,propose,admit,outcome,rollbackResult,runAutopilotTests};
