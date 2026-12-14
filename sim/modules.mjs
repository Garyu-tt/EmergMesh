function createRegistry(){return {modules:[],journal:[]}}

function validManifest(m){
 return !!m&&typeof m.id==="string"&&/^[a-z][a-z0-9.-]{0,80}$/.test(m.id)&&Number.isSafeInteger(m.version)&&m.version>0&&Number.isSafeInteger(m.api)&&m.api>0&&typeof m.digest==="string"&&/^sha256:[a-f0-9]{64}$/.test(m.digest)&&Array.isArray(m.provides)&&m.provides.length>0&&Array.isArray(m.requires)&&Array.isArray(m.permissions)&&[...m.provides,...m.requires,...m.permissions].every(x=>typeof x==="string"&&x.length>0)&&new Set(m.provides).size===m.provides.length&&!m.requires.some(x=>m.provides.includes(x));
}

function planInstall(s,m,policy,e){
 const deny=reason=>({ok:false,reason});
 if(!validManifest(m)||!policy||!e)return deny("invalid");
 if(e.signatureVerified!==true||e.digestVerified!==true||e.metadataFresh!==true||e.publisherApproved!==true||e.artifactDigest!==m.digest)return deny("untrusted_artifact");
 if(!policy.apiVersions?.includes(m.api)||!m.permissions.every(x=>policy.allowedPermissions?.includes(x)))return deny("incompatible_or_permission");
 if(s.modules.some(x=>x.id===m.id&&x.version===m.version&&x.digest!==m.digest))return deny("release_digest_conflict");
 const sameSet=(a,b)=>a.every(x=>b.includes(x))&&b.every(x=>a.includes(x));
 if(s.modules.some(x=>x.id===m.id&&x.version===m.version&&(x.api!==m.api||!sameSet(x.provides,m.provides)||!sameSet(x.requires,m.requires)||!sameSet(x.permissions,m.permissions))))return deny("release_manifest_conflict");
 if(s.modules.some(x=>x.id===m.id&&x.state==="staged"))return deny("pending");
 const prior=s.modules.filter(x=>x.id===m.id&&x.state==="active");
 if(prior.length&&m.version<=prior[0].version)return deny("version_not_forward");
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
 // A staged upgrade was proved against the pre-rollback active release.
 for(const pending of s.modules)if(pending.id===id&&pending.state==="staged")pending.state="retired";
 cur.state="failed";prior.state="active";s.journal.push({event:"rollback",id,version:prior.version});return true;
}

function remove(s,id,e){
 const m=s.modules.find(x=>x.id===id&&x.state==="active");if(!m||e?.approved!==true||e.exitVerified!==true||e.dataPreserved!==true||e.activeOperationsSafe!==true)return false;
 const rest=s.modules.filter(x=>x.id!==id&&x.state==="active"),caps=new Set(rest.flatMap(x=>x.provides));if(rest.some(x=>x.requires.some(c=>!caps.has(c))))return false;
 for(const prior of s.modules)if(prior.id===id&&(prior.state==="previous"||prior.state==="staged"))prior.state="retired";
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
 const recoveryBefore=JSON.stringify(s);
 for(const field of ["backupVerified","rollbackVerified"])for(const value of [undefined,null,false,0,1,"true","false",[],{}]){
  const rejected=stage(s,{...m,version:2},p,{...e,[field]:value});
  check("strict recovery proof "+field+" "+String(value),!rejected.ok&&rejected.reason==="recovery_gate"&&JSON.stringify(s)===recoveryBefore);
 }
 check("upgrade staged",stage(s,{...m,version:2},p,e).ok);
 check("in-flight operation blocks activation",!activate(s,"compute",2,{...a,activeOperationsSafe:false}));
 check("verified upgrade",activate(s,"compute",2,a));
 check("unverified restore blocks rollback",!rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:false,activeOperationsSafe:true,policyRechecked:true}));
 check("verified rollback",rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true}));
 check("old version not ordinary upgrade",!stage(s,m,p,e).ok);
 const alternate="sha256:"+"b".repeat(64),before=JSON.stringify(s);
 check("failed release cannot be rebound to another digest",stage(s,{...m,version:2,digest:alternate},p,{...e,artifactDigest:alternate}).reason==="release_digest_conflict"&&JSON.stringify(s)===before);
 const widerPolicy={apiVersions:[1,2],allowedPermissions:["vm.start","vm.stop"]};
 for(const [field,value] of [["api",2],["provides",["workspace.start","workspace.stop"]],["requires",["client.connect"]],["permissions",["vm.start","vm.stop"]]]){
  check("same digest cannot change release "+field,stage(s,{...m,version:2,[field]:value},widerPolicy,e).reason==="release_manifest_conflict"&&JSON.stringify(s)===before);
 }
 check("same verified digest may be restaged",stage(s,{...m,version:2},p,e).ok);
 check("remove dependent first",remove(s,"client",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 check("remove independent module",remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 const fresh=createRegistry(),rollbackProof={approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true},exitProof={approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true};
 check("first installation",stage(fresh,m,p,e).ok&&activate(fresh,m.id,1,a));
 check("first upgrade",stage(fresh,{...m,version:2},p,e).ok&&activate(fresh,m.id,2,a));
 check("verified removal",remove(fresh,m.id,exitProof));
 check("fresh installation",stage(fresh,{...m,version:3},p,e).ok&&activate(fresh,m.id,3,a));
 const snapshot=JSON.stringify(fresh);
 check("rollback cannot cross verified removal",!rollback(fresh,m.id,rollbackProof)&&JSON.stringify(fresh)===snapshot);
 check("new upgrade",stage(fresh,{...m,version:4},p,e).ok&&activate(fresh,m.id,4,a));
 check("rollback within new lifecycle",rollback(fresh,m.id,rollbackProof)&&fresh.modules.find(x=>x.state==="active").version===3);

 const pending=createRegistry();
 check("install before pending upgrade",stage(pending,m,p,e).ok&&activate(pending,m.id,1,a));
 check("stage pending upgrade",stage(pending,{...m,version:2},p,e).ok);
 const unrelated={...m,id:"unrelated",provides:["other"]};
 check("unrelated stage",stage(pending,unrelated,p,e).ok);
 const pendingBefore=JSON.stringify(pending);
 check("denied removal preserves pending stage",!remove(pending,m.id,{...exitProof,approved:false})&&JSON.stringify(pending)===pendingBefore);
 check("verified removal retires pending upgrade",remove(pending,m.id,exitProof)&&pending.modules.filter(x=>x.id===m.id).every(x=>x.state==="retired"));
 const removedBefore=JSON.stringify(pending);
 check("pre-removal stage cannot activate",!activate(pending,m.id,2,a)&&JSON.stringify(pending)===removedBefore);
 check("unrelated stage survives removal",activate(pending,unrelated.id,1,a));
 check("fresh stage after removal",stage(pending,{...m,version:3},p,e).ok&&activate(pending,m.id,3,a));
 tests.push(...pendingRollbackTests(),...rollbackDependencyTests());
 tests.push(...stagedManifestSnapshotTests());
 return tests;
}

function pendingRollbackTests(){const s=createRegistry(),tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const digest="sha256:"+"a".repeat(64),m={id:"compute",version:1,api:1,digest,provides:["workspace.start"],requires:[],permissions:["vm.start"]},p={apiVersions:[1],allowedPermissions:["vm.start"]},e={signatureVerified:true,digestVerified:true,metadataFresh:true,publisherApproved:true,artifactDigest:digest,backupVerified:true,rollbackVerified:true},a={approved:true,digest,healthVerified:true,canaryVerified:true,policyRechecked:true,dependenciesRechecked:true,activeOperationsSafe:true},r={approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true};
 check("install",stage(s,m,p,e).ok&&activate(s,m.id,1,a));
 check("upgrade",stage(s,{...m,version:2},p,e).ok&&activate(s,m.id,2,a));
 check("pending upgrade",stage(s,{...m,version:3},p,e).ok);
 const other={...m,id:"other",provides:["other"]};
 check("unrelated stage",stage(s,other,p,e).ok);
 const before=JSON.stringify(s);
 // All recovery/exit proof fields must be literal true; every denial preserves the entire registry.
 for(const [operation,proof] of [[rollback,r],[remove,{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}]]){
  for(const field of Object.keys(proof)){
   for(const value of [undefined,null,false,0,1,"true","false",[],{}]){
    check("strict "+operation.name+" "+field+" "+String(value),!operation(s,m.id,{...proof,[field]:value})&&JSON.stringify(s)===before);
   }
   const missing={...proof};delete missing[field];
   check("missing "+operation.name+" "+field,!operation(s,m.id,missing)&&JSON.stringify(s)===before);
  }
 }
 check("denied rollback preserves stages",!rollback(s,m.id,{...r,stateRestored:false})&&JSON.stringify(s)===before);
 check("verified rollback",rollback(s,m.id,r));
 check("pending stage invalidated",s.modules.find(x=>x.id===m.id&&x.version===3).state==="retired");
 const after=JSON.stringify(s);
 check("stale activation rejected",!activate(s,m.id,3,a)&&JSON.stringify(s)===after);
 check("unrelated stage preserved",activate(s,other.id,1,a));
 check("fresh recovery required",!stage(s,{...m,version:3},p,{...e,backupVerified:false}).ok);
 check("fresh stage allowed",stage(s,{...m,version:3},p,e).ok&&activate(s,m.id,3,a));
 return tests;
}


function rollbackDependencyTests(){const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const digest="sha256:"+"a".repeat(64),m={id:"compute",version:1,api:1,digest,provides:["old"],requires:[],permissions:[]},p={apiVersions:[1],allowedPermissions:[]},e={signatureVerified:true,digestVerified:true,metadataFresh:true,publisherApproved:true,artifactDigest:digest,backupVerified:true,rollbackVerified:true},a={approved:true,digest,healthVerified:true,canaryVerified:true,policyRechecked:true,dependenciesRechecked:true,activeOperationsSafe:true},r={approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true},exit={approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true};
 for(const kind of ["missing prior requirement","dependent on current capability"]){
  const s=createRegistry(),install=x=>stage(s,x,p,e).ok&&activate(s,x.id,x.version,a);
  const provider={...m,id:"provider",provides:["dependency"]};
  check(kind+" provider",install(provider));
  check(kind+" initial",install({...m,requires:kind==="missing prior requirement"?["dependency"]:[]}));
  check(kind+" upgrade",install({...m,version:2,provides:["new"]}));
  const dependent={...m,id:"client",provides:["client"],requires:["new"]};
  if(kind==="missing prior requirement")check(kind+" remove provider",remove(s,provider.id,exit));
  else check(kind+" install dependent",install(dependent));
  check(kind+" stage",stage(s,{...m,version:3,provides:["new"]},p,e).ok);
  const before=JSON.stringify(s);
  check(kind+" rollback denied atomically",!rollback(s,m.id,r)&&JSON.stringify(s)===before);
  if(kind==="missing prior requirement")check(kind+" restore provider",install(provider));
  else check(kind+" remove dependent",remove(s,dependent.id,exit));
  check(kind+" rollback now succeeds",rollback(s,m.id,r));
  check(kind+" stage now retired",s.modules.find(x=>x.id===m.id&&x.version===3).state==="retired");
 }
 return tests;
}

function stagedManifestSnapshotTests(){
 const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const digest="sha256:"+"c".repeat(64),p={apiVersions:[1],allowedPermissions:["vm.start"]},e={signatureVerified:true,digestVerified:true,metadataFresh:true,publisherApproved:true,artifactDigest:digest,backupVerified:true,rollbackVerified:true},a={approved:true,digest,healthVerified:true,canaryVerified:true,policyRechecked:true,dependenciesRechecked:true,activeOperationsSafe:true};
 const provider={id:"provider",version:1,api:1,digest,provides:["network"],requires:[],permissions:[]};
 for(const field of ["provides","requires","permissions"]){
  const s=createRegistry(),m={id:"client",version:1,api:1,digest,provides:["desktop"],requires:["network"],permissions:["vm.start"]};
  check(field+" provider active",stage(s,provider,p,e).ok&&activate(s,provider.id,1,a));
  check(field+" client staged",stage(s,m,p,e).ok);
  const before=JSON.stringify(s),original=[...m[field]];
  m[field].splice(0,m[field].length,"unapproved");
  check(field+" caller mutation leaves registry and journal unchanged",JSON.stringify(s)===before);
  check(field+" original staged release activates",activate(s,"client",1,a));
  check(field+" active release retains approved values",JSON.stringify(s.modules.find(x=>x.id==="client")[field])===JSON.stringify(original));
  const active=JSON.stringify(s);
  check(field+" mutated caller cannot rebind release",!stage(s,m,p,e).ok&&JSON.stringify(s)===active);
 }
 return tests;
}

export {createRegistry,validManifest,planInstall,stage,activate,rollback,remove,runModuleTests};
