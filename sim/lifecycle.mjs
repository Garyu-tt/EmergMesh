function createLifecycle(){return {records:[],journal:[]}}
const refId=x=>typeof x==='string'&&x.length>0;
// A grant must be a list of strings, not a substring or caller-supplied includes method.
const grantList=x=>Array.isArray(x)&&Array.prototype.every.call(x,refId);
const hasGrant=(list,value)=>Array.prototype.includes.call(list,value);

function validProfile(p){return !!p&&typeof p.id==="string"&&p.id.length>0&&Number.isInteger(p.version)&&p.version>0&&["human","agent"].includes(p.kind)&&["windows","linux"].includes(p.os)&&typeof p.baseDigest==="string"&&p.baseDigest.length>0&&Array.isArray(p.roles)&&p.roles.every(x=>typeof x==="string")&&["ram","cpu","disk","gpu"].every(k=>Number.isFinite(p.minimum?.[k])&&Number.isFinite(p.maximum?.[k])&&p.minimum[k]>=0&&p.maximum[k]>=p.minimum[k])&&p.minimum.ram>0&&p.minimum.cpu>0&&p.minimum.disk>0}

function onboard(s,r,p,auth){
 const deny=reason=>({ok:false,reason});
 if(!r||!r.id||!r.principal||!r.tenant||!r.workspace||!validProfile(p)||r.kind!==p.kind)return deny("invalid");
 if(auth?.verified!==true||auth.tenant!==r.tenant||!grantList(auth.actions)||!hasGrant(auth.actions,"onboard")||!grantList(auth.profiles)||!hasGrant(auth.profiles,p.id)||!grantList(auth.roles)||!p.roles.every(x=>hasGrant(auth.roles,x)))return deny("authorization");
 const existing=s.records.find(x=>x.id===r.id);
 if(existing)return existing.tenant===r.tenant&&existing.principal===r.principal&&existing.workspace===r.workspace&&existing.kind===r.kind&&existing.profile===p.id&&existing.profileVersion===p.version?{ok:true,replayed:true}:deny("request_conflict");
 if(s.records.some(x=>x.workspace===r.workspace||x.tenant===r.tenant&&x.principal===r.principal&&x.state!=="retired"))return deny("duplicate_identity_or_workspace");
 s.records.push({id:r.id,tenant:r.tenant,principal:r.principal,workspace:r.workspace,kind:r.kind,profile:p.id,profileVersion:p.version,state:"provisioning",step:0,generation:1,accessEnabled:false,evidence:[],offboardStep:0});return {ok:true};
}

function provision(s,id,e){
 const r=s.records.find(x=>x.id===id),steps=["identity_created","policy_applied","capacity_reserved","image_verified","workspace_ready","backup_verified","access_verified"];
 if(!r||r.state!=="provisioning"||e?.verified!==true||e.tenant!==r.tenant||e.workspace!==r.workspace||e.generation!==r.generation||e.step!==steps[r.step]||!refId(e.ref)||r.evidence.includes(e.ref))return false;
 r.evidence.push(e.ref);r.step++;s.journal.push({id,step:e.step,ref:e.ref});
 if(r.step===steps.length){r.state="active";r.accessEnabled=true}return true;
}

function beginOffboard(s,id,req,auth){
 const r=s.records.find(x=>x.id===id);
 if(!r||!refId(req?.id)||!Number.isFinite(req.cloudDeadline)||!Number.isFinite(req.now)||req.cloudDeadline<req.now||auth?.verified!==true||auth.tenant!==r.tenant||!grantList(auth.actions)||!hasGrant(auth.actions,"offboard"))return false;
 if(req.legalHold!==undefined&&typeof req.legalHold!=="boolean")return false;
 if(r.offboardId===req.id)return (r.state==="offboarding"||r.state==="retired")&&r.cloudDeadline===req.cloudDeadline&&r.legalHold===(req.legalHold===true);
 if(!["active","provisioning"].includes(r.state))return false;
 r.state="offboarding";r.accessEnabled=false;r.generation++;r.offboardId=req.id;r.cloudDeadline=req.cloudDeadline;r.legalHold=req.legalHold===true;r.offboardStep=0;s.journal.push({id,step:"access_denied_locally",ref:req.id});return true;
}

function offboard(s,id,e){
 const r=s.records.find(x=>x.id===id);
 const steps=["credentials_revoked","sessions_terminated","workspace_stopped","retention_classified","recovery_verified","resources_released","cloud_retention_registered","retirement_verified"];
 if(!r||r.state!=="offboarding"||e?.verified!==true||e.tenant!==r.tenant||e.workspace!==r.workspace||e.generation!==r.generation||e.step!==steps[r.offboardStep]||!refId(e.ref)||r.evidence.includes(e.ref))return false;
 if(e.step==="retention_classified"&&r.legalHold&&e.protectedArchivePlanned!==true)return false;
 if(e.step==="recovery_verified"&&e.independentCopyVerified!==true)return false;
 if(e.step==="resources_released"&&e.exclusiveOwnershipCleared!==true)return false;
 if(e.step==="cloud_retention_registered"&&e.deadline!==r.cloudDeadline)return false;
 r.evidence.push(e.ref);r.offboardStep++;s.journal.push({id,step:e.step,ref:e.ref});
 if(r.offboardStep===steps.length)r.state="retired";return true;
}

function cloudCleanup(s,id,req){
 const r=s.records.find(x=>x.id===id);
 if(!r||r.state!=="retired"||req?.authorized!==true||req.tenant!==r.tenant||req.workspace!==r.workspace||req.generation!==r.generation||req.inventoryVerified!==true||req.independentRequiredRecordsVerified!==true||!Number.isFinite(req.now)||r.legalHold&&req.protectedArchiveVerified!==true)return {ok:false,reason:"retention_or_authorization"};
 return {ok:true,action:"eligible_for_reviewed_cloud_cleanup",verifyTrash:true,deadlineReached:req.now>=r.cloudDeadline}
}

function runLifecycleTests(){
 const s=createLifecycle(),t=[],check=(n,b)=>{if(!b)throw Error(n);t.push(n)};
 const p={id:"p1",version:1,kind:"human",os:"windows",baseDigest:"base-a",roles:["office"],minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:12,cpu:4,disk:80,gpu:0}};
 const r={id:"r1",tenant:"t1",principal:"u1",workspace:"w1",kind:"human"};
 const a={verified:true,tenant:"t1",actions:["onboard","offboard"],profiles:["p1"],roles:["office"]};
 check("cross-tenant onboarding denied",!onboard(s,{...r,tenant:"t2"},p,a).ok);
 check("unapproved role denied",!onboard(s,r,{...p,roles:["admin"]},a).ok);
 check("invalid profile denied",!onboard(s,r,{...p,maximum:{...p.maximum,ram:1}},a).ok);
 check("onboard",onboard(s,r,p,a).ok);
 check("retry idempotent",onboard(s,r,p,a).replayed);
 check("changed request conflicts",!onboard(s,{...r,workspace:"w2"},p,a).ok);
 check("duplicate workspace denied",!onboard(s,{...r,id:"r2",principal:"u2"},p,a).ok);
 check("inactive until verified",!s.records[0].accessEnabled);
 const ev=(step,i,extra={})=>({verified:true,tenant:"t1",workspace:"w1",generation:1,step,ref:"proof-"+i,...extra});
 check("cannot skip identity",!provision(s,"r1",ev("workspace_ready",1)));
 check("foreign evidence denied",!provision(s,"r1",ev("identity_created",0,{tenant:"t2"})));
 for(const [i,step] of ["identity_created","policy_applied","capacity_reserved","image_verified","workspace_ready","backup_verified","access_verified"].entries())check("provision "+step,provision(s,"r1",ev(step,i)));
 check("access after all checks",s.records[0].state==="active"&&s.records[0].accessEnabled);
 check("same lifecycle for agent",onboard(s,{...r,id:"r2",principal:"a1",workspace:"w2",kind:"agent"},{...p,kind:"agent",os:"linux"},a).ok);
 const q={id:"off1",now:100,cloudDeadline:200,legalHold:true};
 check("unauthorized offboard denied",!beginOffboard(s,"r1",q,{...a,verified:false}));
 check("offboard immediately denies broker access",beginOffboard(s,"r1",q,a)&&!s.records[0].accessEnabled);
 check("stale provisioning result denied",!provision(s,"r1",ev("access_verified",8)));
 check("offboard replay",beginOffboard(s,"r1",q,a));
 {
  const before=JSON.stringify(s);
  for(const changed of [{cloudDeadline:199},{cloudDeadline:201},{legalHold:false},{legalHold:undefined},{legalHold:"true"},{legalHold:1}]){
   check("changed offboard replay refused "+JSON.stringify(changed),!beginOffboard(s,"r1",{...q,...changed},a)&&JSON.stringify(s)===before);
  }
  check("same policy replay read only",beginOffboard(s,"r1",{...q,now:101},a)&&JSON.stringify(s)===before);
  const candidate=JSON.parse(before),fresh=candidate.records.find(x=>x.id==="r2");
  for(const legalHold of ["false",0,null,{},[]]){
   check("malformed initial hold refused "+JSON.stringify(legalHold),!beginOffboard(candidate,fresh.id,{...q,legalHold},a)&&JSON.stringify(candidate)===before);
  }
  check("omitted initial hold remains supported",beginOffboard(candidate,fresh.id,{...q,legalHold:undefined},a)&&fresh.legalHold===false);
  const after=JSON.stringify(candidate);
  check("explicit false replays omitted hold",beginOffboard(candidate,fresh.id,{...q,legalHold:false},a)&&JSON.stringify(candidate)===after);
 }
 const oe=(step,i,extra={})=>ev(step,i+20,{generation:2,...extra});
 check("retention cannot precede revocation",!offboard(s,"r1",oe("retention_classified",3)));
 for(const [i,step] of ["credentials_revoked","sessions_terminated","workspace_stopped"].entries())check("offboard "+step,offboard(s,"r1",oe(step,i)));
 check("hold requires archive plan",!offboard(s,"r1",oe("retention_classified",3)));
 check("archive plan verified",offboard(s,"r1",oe("retention_classified",3,{protectedArchivePlanned:true})));
 check("independent copy required",!offboard(s,"r1",oe("recovery_verified",4)));
 check("recovery verified",offboard(s,"r1",oe("recovery_verified",4,{independentCopyVerified:true})));
 check("ownership release required",!offboard(s,"r1",oe("resources_released",5)));
 check("resource release",offboard(s,"r1",oe("resources_released",5,{exclusiveOwnershipCleared:true})));
 check("wrong deadline denied",!offboard(s,"r1",oe("cloud_retention_registered",6,{deadline:201})));
 check("cloud retention registered",offboard(s,"r1",oe("cloud_retention_registered",6,{deadline:200})));
 check("retired",offboard(s,"r1",oe("retirement_verified",7))&&s.records[0].state==="retired");
 {
  const before=JSON.stringify(s);
  check("retired exact policy replay",beginOffboard(s,"r1",q,a)&&JSON.stringify(s)===before);
  check("retired changed hold refused",!beginOffboard(s,"r1",{...q,legalHold:false},a)&&JSON.stringify(s)===before);
  check("retired changed deadline refused",!beginOffboard(s,"r1",{...q,cloudDeadline:201},a)&&JSON.stringify(s)===before);
 }
 // Evidence and offboard request IDs must survive serialization with stable equality.
 {
  const malformed=[undefined,null,"",0,1,true,false,{},[],new String("proof"),1n,Symbol("proof"),()=>{},NaN];
  for(const phase of ["provision","begin","offboard"]){
   const sample={records:[{id:"r",tenant:"t",workspace:"w",generation:1,state:phase==="offboard"?"offboarding":"provisioning",step:0,offboardStep:0,evidence:[]}],journal:[]};
   const before=JSON.stringify(sample),auth={verified:true,tenant:"t",actions:["offboard"]};
   const apply=(state,ref)=>phase==="begin"?beginOffboard(state,"r",{id:ref,now:1,cloudDeadline:2},auth):(phase==="provision"?provision:offboard)(state,"r",{verified:true,tenant:"t",workspace:"w",generation:1,step:phase==="provision"?"identity_created":"credentials_revoked",ref});
   for(const [index,ref] of malformed.entries()){
    const candidate=JSON.parse(before);
    check(phase+" malformed reference "+index,!apply(candidate,ref)&&JSON.stringify(candidate)===before);
   }
   check(phase+" accepts string reference",apply(sample,"proof"));
   check(phase+" journals string reference",sample.journal[0].ref==="proof");
   const restored=JSON.parse(JSON.stringify(sample));
   if(phase==="begin")check("serialized offboard replay",apply(restored,"proof")&&restored.journal.length===1);
   else {
    const prior=JSON.stringify(restored),step=phase==="provision"?"policy_applied":"sessions_terminated";
    check(phase+" duplicate proof after restore",!(phase==="provision"?provision:offboard)(restored,"r",{verified:true,tenant:"t",workspace:"w",generation:1,step,ref:"proof"})&&JSON.stringify(restored)===prior);
   }
  }
 }
 // Verify malformed grant lists fail closed, including on existing requests.
 {
  for(const [field,token] of [["actions","onboard"],["profiles","p1"],["roles","office"]]){
   const bad=[token,"prefix-"+token+"-suffix",{},42,null,undefined,[token,42],{includes:()=>true},Object.assign(["other"],{includes:()=>true})];
   for(const [i,value] of bad.entries()){
    const state=createLifecycle(),badAuth={...a,[field]:value};
    check("malformed onboard grant "+field+" "+i,!onboard(state,r,p,badAuth).ok&&state.records.length===0&&state.journal.length===0);
    onboard(state,r,p,a);const before=JSON.stringify(state);
    check("malformed replay grant "+field+" "+i,!onboard(state,r,p,badAuth).ok&&JSON.stringify(state)===before);
   }
  }
  for(const [i,actions] of ["offboard","prefix-offboard-suffix",{},42,null,undefined,["offboard",42],{includes:()=>true},Object.assign(["other"],{includes:()=>true})].entries()){
   const state=createLifecycle();onboard(state,r,p,a);const before=JSON.stringify(state);
   check("malformed offboard grant "+i,!beginOffboard(state,"r1",q,{...a,actions})&&JSON.stringify(state)===before);
   check("valid offboard control "+i,beginOffboard(state,"r1",q,a));
   const after=JSON.stringify(state);
   check("malformed offboard replay "+i,!beginOffboard(state,"r1",q,{...a,actions})&&JSON.stringify(state)===after);
  }
 }
 const cleanup={authorized:true,tenant:"t1",workspace:"w1",generation:2,inventoryVerified:true,independentRequiredRecordsVerified:true,protectedArchiveVerified:true,now:200};
 check("verified cleanup allowed before deadline",cloudCleanup(s,"r1",{...cleanup,now:199}).ok&&!cloudCleanup(s,"r1",{...cleanup,now:199}).deadlineReached);
 check("hold protection required",!cloudCleanup(s,"r1",{...cleanup,protectedArchiveVerified:false}).ok);
 check("reviewed cleanup eligibility",cloudCleanup(s,"r1",cleanup).ok);
 return t;
}

export {createLifecycle,validProfile,onboard,provision,beginOffboard,offboard,cloudCleanup,runLifecycleTests};
