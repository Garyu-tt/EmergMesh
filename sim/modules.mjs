import {isProxy} from "node:util/types";
function createRegistry(){return {modules:[],journal:[]}}

// Manifest arrays are JSON-style dense own data, not executable collection interfaces.
function manifestArray(a){
 if(isProxy(a)||!Array.isArray(a)||Object.getPrototypeOf(a)!==Array.prototype||Reflect.ownKeys(a).length!==a.length+1)return false;
 for(let i=0;i<a.length;i++){
  const d=Object.getOwnPropertyDescriptor(a,String(i));
  if(!d||!d.enumerable||!Object.hasOwn(d,"value")||typeof d.value!=="string"||!d.value.length)return false;
 }
 return true;
}

function validManifest(m){
 return !!m&&typeof m.id==="string"&&/^[a-z][a-z0-9.-]{0,80}$/.test(m.id)&&Number.isSafeInteger(m.version)&&m.version>0&&Number.isSafeInteger(m.api)&&m.api>0&&typeof m.digest==="string"&&/^sha256:[a-f0-9]{64}$/.test(m.digest)&&manifestArray(m.provides)&&m.provides.length>0&&manifestArray(m.requires)&&manifestArray(m.permissions)&&new Set(m.provides).size===m.provides.length&&!m.requires.some(x=>m.provides.includes(x));
}

function planInstall(s,m,policy,e){
 const deny=reason=>({ok:false,reason});
 if(!validManifest(m)||!policy||!e)return deny("invalid");
 if(e.signatureVerified!==true||e.digestVerified!==true||e.metadataFresh!==true||e.publisherApproved!==true||e.artifactDigest!==m.digest)return deny("untrusted_artifact");
 if(!policy.apiVersions?.includes(m.api)||!m.permissions.every(x=>policy.allowedPermissions?.includes(x)))return deny("incompatible_or_permission");
 if(s.modules.some(x=>x.id===m.id&&x.state==="staged"))return deny("pending");
 const prior=s.modules.filter(x=>x.id===m.id&&x.state==="active");
 if(prior.length&&m.version<=prior[0].version)return deny("version_not_forward");
 const providers=new Set(s.modules.filter(x=>x.state==="active"&&x.id!==m.id).flatMap(x=>x.provides));
 if(!m.requires.every(x=>providers.has(x)))return deny("missing_dependency");
 if(prior.length&&(!e.backupVerified||!e.rollbackVerified))return deny("recovery_gate");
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
 let manifestReads=0;
 for(const field of ["provides","requires","permissions"]){
  const value=field==="provides"?"workspace.start":field==="requires"?"network":"root";
  const accessor=Object.defineProperty([value],"0",{enumerable:true,get(){manifestReads++;return value}});
  const override=Object.assign([value],{every:()=>true,some:()=>false});
  const iterable=Object.assign([value],{[Symbol.iterator]:function*(){yield "workspace.start"}});
  const inherited=Object.setPrototypeOf([value],Object.create(Array.prototype));
  for(const [label,array] of [["accessor",accessor],["method override",override],["iterator override",iterable],["custom prototype",inherited],["hole",Array(1)]]){
   const before=JSON.stringify(s);
   check("manifest "+field+" "+label+" rejected",!stage(s,{...m,[field]:array},p,e).ok&&JSON.stringify(s)===before);
  }
 }
 check("manifest accessor was not invoked",manifestReads===0);
 check("stage verified module",stage(s,m,p,e).ok);
 check("staged not active",s.modules[0].state==="staged");
 check("canary required",!activate(s,"compute",1,{...a,canaryVerified:false}));
 check("approved activation",activate(s,"compute",1,a));
 const d={...m,id:"client",provides:["client.connect"],requires:["workspace.start"]};
 check("dependent module",stage(s,d,p,e).ok&&activate(s,"client",1,a));
 check("removal blocked by dependency",!remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 check("update cannot drop needed capability",!stage(s,{...m,version:2,provides:["other"]},p,e).ok);
 check("update requires rollback proof",!stage(s,{...m,version:2},p,{...e,rollbackVerified:false}).ok);
 check("upgrade staged",stage(s,{...m,version:2},p,e).ok);
 check("in-flight operation blocks activation",!activate(s,"compute",2,{...a,activeOperationsSafe:false}));
 check("verified upgrade",activate(s,"compute",2,a));
 check("unverified restore blocks rollback",!rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:false,activeOperationsSafe:true,policyRechecked:true}));
 check("verified rollback",rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true}));
 check("old version not ordinary upgrade",!stage(s,m,p,e).ok);
 check("remove dependent first",remove(s,"client",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 check("remove independent module",remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 return tests;
}

export {createRegistry,validManifest,planInstall,stage,activate,rollback,remove,runModuleTests};
