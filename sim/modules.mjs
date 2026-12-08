function createRegistry(){return {modules:[],journal:[]}}

function validManifest(m){
 return !!m&&typeof m.id==="string"&&/^[a-z][a-z0-9.-]{0,80}$/.test(m.id)&&Number.isSafeInteger(m.version)&&m.version>0&&Number.isSafeInteger(m.api)&&m.api>0&&typeof m.digest==="string"&&/^sha256:[a-f0-9]{64}$/.test(m.digest)&&Array.isArray(m.provides)&&m.provides.length>0&&Array.isArray(m.requires)&&Array.isArray(m.permissions)&&[...m.provides,...m.requires,...m.permissions].every(x=>typeof x==="string"&&x.length>0)&&new Set(m.provides).size===m.provides.length&&!m.requires.some(x=>m.provides.includes(x));
}

function planInstall(s,m,policy,e){
 const deny=reason=>({ok:false,reason});
 if(!validManifest(m)||!policy||!e)return deny("invalid");
 if(e.signatureVerified!==true||e.digestVerified!==true||e.metadataFresh!==true||e.publisherApproved!==true||e.artifactDigest!==m.digest)return deny("untrusted_artifact");
 if(!policy.apiVersions?.includes(m.api)||!m.permissions.every(x=>policy.allowedPermissions?.includes(x)))return deny("incompatible_or_permission");
 if(s.modules.some(x=>x.id===m.id&&x.state==="staged"))return deny("pending");
 const prior=s.modules.filter(x=>x.id===m.id&&x.state==="active");
 // Rollback changes the active release, not the monotonic metadata floor.
 if(s.modules.some(x=>x.id===m.id&&m.version<=x.version))return deny("version_not_forward");
 const providers=new Set(s.modules.filter(x=>x.state==="active"&&x.id!==m.id).flatMap(x=>x.provides));
 if(!m.requires.every(x=>providers.has(x)))return deny("missing_dependency");
 if(prior.length&&(e.backupVerified!==true||e.rollbackVerified!==true))return deny("recovery_gate");
 const replacedCapabilities=prior.flatMap(x=>x.provides).filter(x=>!m.provides.includes(x)&&!providers.has(x));
 if(s.modules.some(x=>x.id!==m.id&&x.state==="active"&&x.requires.some(c=>replacedCapabilities.includes(c))))return deny("dependent_capability");
 return {ok:true};
}

function stage(s,m,policy,e){
 const p=planInstall(s,m,policy,e);if(!p.ok)return p;
 s.modules.push({...m,provides:[...m.provides],requires:[...m.requires],permissions:[...m.permissions],state:"staged"});
 s.journal.push({event:"staged",id:m.id,version:m.version});return p;
}

function activate(s,id,version,e){
 const m=s.modules.find(x=>x.id===id&&x.version===version&&x.state==="staged");
 if(!m||e?.approved!==true||e.digest!==m.digest||e.healthVerified!==true||e.canaryVerified!==true||e.policyRechecked!==true||e.dependenciesRechecked!==true||e.activeOperationsSafe!==true)return false;
 const providers=new Set(s.modules.filter(x=>x.state==="active"&&x.id!==id).flatMap(x=>x.provides));if(!m.requires.every(c=>providers.has(c)))return false;
 const prior=s.modules.find(x=>x.id===id&&x.state==="active");
 if(prior&&s.modules.some(x=>x.id!==id&&x.state==="active"&&x.requires.some(c=>prior.provides.includes(c)&&!m.provides.includes(c)&&!providers.has(c))))return false;
 if(prior)prior.state="previous";m.state="active";s.journal.push({event:"active",id,version});return true;
}

function rollback(s,id,e){
 const cur=s.modules.find(x=>x.id===id&&x.state==="active");
 const prior=s.modules.filter(x=>x.id===id&&x.state==="previous").sort((a,b)=>b.version-a.version)[0];
 if(!cur||!prior||e?.approved!==true||e.previousArtifactVerified!==true||e.stateRestored!==true||e.activeOperationsSafe!==true||e.policyRechecked!==true)return false;
 const others=s.modules.filter(x=>x.state==="active"&&x.id!==id),providers=new Set(others.flatMap(x=>x.provides));if(!prior.requires.every(c=>providers.has(c))||others.some(x=>x.requires.some(c=>cur.provides.includes(c)&&!prior.provides.includes(c)&&!providers.has(c))))return false;
 cur.state="failed";prior.state="active";s.journal.push({event:"rollback",id,version:prior.version});return true;
}

function remove(s,id,e){
 const m=s.modules.find(x=>x.id===id&&x.state==="active");if(!m||e?.approved!==true||e.exitVerified!==true||e.dataPreserved!==true||e.activeOperationsSafe!==true)return false;
 if(s.modules.some(x=>x.id===id&&x.state==="staged"))return false;
 const rest=s.modules.filter(x=>x.id!==id&&x.state==="active"),caps=new Set(rest.flatMap(x=>x.provides));if(rest.some(x=>x.requires.some(c=>!caps.has(c))))return false;
 m.state="retired";s.journal.push({event:"retired",id,version:m.version});return true;
}

function runModuleTests(){
 const s=createRegistry(),tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const digest="sha256:"+"a".repeat(64),m={id:"compute",version:1,api:1,digest,provides:["workspace.start"],requires:[],permissions:["vm.start"]},p={apiVersions:[1],allowedPermissions:["vm.start"]},e={signatureVerified:true,digestVerified:true,metadataFresh:true,publisherApproved:true,artifactDigest:digest,backupVerified:true,rollbackVerified:true};
 const a={approved:true,digest,healthVerified:true,canaryVerified:true,policyRechecked:true,dependenciesRechecked:true,activeOperationsSafe:true};
 check("unsigned blocked",!stage(s,m,p,{...e,signatureVerified:false}).ok);
 check("artifact digest mismatch blocked",!stage(s,m,p,{...e,artifactDigest:"other"}).ok);
 check("expired metadata blocked",!stage(s,m,p,{...e,metadataFresh:false}).ok);
 check("unknown publisher blocked",!stage(s,m,p,{...e,publisherApproved:false}).ok);
 check("API incompatible blocked",!stage(s,{...m,api:2},p,e).ok);
 check("privilege expansion blocked",!stage(s,{...m,permissions:["root"]},p,e).ok);
 check("dependency missing blocked",!stage(s,{...m,requires:["network"]},p,e).ok);
 check("stage verified module",stage(s,m,p,e).ok);
 check("staged not active",s.modules[0].state==="staged");
 check("canary required",!activate(s,"compute",1,{...a,canaryVerified:false}));
 check("approved activation",activate(s,"compute",1,a));
 const d={...m,id:"client",provides:["client.connect"],requires:["workspace.start"]};
 check("dependent module",stage(s,d,p,e).ok&&activate(s,"client",1,a));
 check("removal blocked by dependency",!remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 check("update cannot drop needed capability",!stage(s,{...m,version:2,provides:["other"]},p,e).ok);
 check("update requires rollback proof",!stage(s,{...m,version:2},p,{...e,rollbackVerified:false}).ok);
 for(const field of ["backupVerified","rollbackVerified"]){
  for(const value of [false,undefined,null,1,"true",{},[],new Boolean(true)]){
   const before=JSON.stringify(s);
   check(field+" refuses non-true proof without mutation ("+String(value)+")",stage(s,{...m,version:2},p,{...e,[field]:value}).reason==="recovery_gate"&&JSON.stringify(s)===before);
  }
 }
 check("upgrade staged",stage(s,{...m,version:2},p,e).ok);
 check("in-flight operation blocks activation",!activate(s,"compute",2,{...a,activeOperationsSafe:false}));
 check("verified upgrade",activate(s,"compute",2,a));
 check("unverified restore blocks rollback",!rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:false,activeOperationsSafe:true,policyRechecked:true}));
 check("verified rollback",rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true}));
 check("old version not ordinary upgrade",!stage(s,m,p,e).ok);
 const historyBefore=JSON.stringify(s);
 for(const version of [1,2]){
  check("recorded release rejected after rollback "+version,stage(s,{...m,version},p,e).reason==="version_not_forward");
  check("refusal leaves registry and journal unchanged "+version,JSON.stringify(s)===historyBefore);
 }
 check("new release after rollback",stage(s,{...m,version:3},p,e).ok&&activate(s,"compute",3,a));
 check("retired module keeps version floor",remove(s,"client",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 const retiredBefore=JSON.stringify(s);
 check("retired version cannot be restaged",stage(s,d,p,e).reason==="version_not_forward"&&JSON.stringify(s)===retiredBefore);
 check("unrelated module has independent floor",stage(s,{...d,id:"new-client"},p,e).ok);
 check("strictly newer retired module may be staged",stage(s,{...d,version:2},p,e).ok);
 check("remove independent module",remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 const pending=createRegistry(),exit={approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true};
 check("pending-removal initial active",stage(pending,m,p,e).ok&&activate(pending,m.id,1,a));
 check("pending-removal upgrade staged",stage(pending,{...m,version:2},p,e).ok);
 const beforeRemoval=JSON.stringify(pending);
 check("pending upgrade blocks retirement without changes",!remove(pending,m.id,exit)&&JSON.stringify(pending)===beforeRemoval);
 check("pending-removal activation settles",activate(pending,m.id,2,a));
 check("settled upgrade permits retirement",remove(pending,m.id,exit)&&pending.modules.every(x=>x.state!=="active"&&x.state!=="staged"));
 return tests;
}

export {createRegistry,validManifest,planInstall,stage,activate,rollback,remove,runModuleTests};
