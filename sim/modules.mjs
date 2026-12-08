import {types} from "node:util";

function createRegistry(){return {modules:[],journal:[]}}

// Optional metadata is inert JSON data, not an executable or aliased object graph.
// Bound copied values and nesting; repeated references are copied independently.
function snapshotMetadata(value,budget,ancestors=new Set(),depth=0){
 if(--budget.left<0||depth>32)throw Error("metadata limit");
 if(value===null||typeof value==="string"||typeof value==="boolean"||Number.isFinite(value))return value;
 if(typeof value!=="object"||types.isProxy(value)||ancestors.has(value))throw Error("metadata value");
 const array=Array.isArray(value),proto=Object.getPrototypeOf(value);
 if(array?proto!==Array.prototype:proto!==null&&proto!==Object.prototype)throw Error("metadata prototype");
 const ds=Object.getOwnPropertyDescriptors(value),out=array?[]:Object.create(null);
 ancestors.add(value);
 try{
  if(array){
   const n=ds.length.value;
   if(n>budget.left||Reflect.ownKeys(ds).length!==n+1)throw Error("metadata array");
   for(let i=0;i<n;i++){
    const d=Object.getOwnPropertyDescriptor(ds,String(i))?.value;
    if(!d||!Object.hasOwn(d,"value"))throw Error("metadata element");
    out.push(snapshotMetadata(d.value,budget,ancestors,depth+1));
   }
  }else{
   for(const key of Reflect.ownKeys(ds)){
    const d=ds[key];if(typeof key!=="string"||!Object.hasOwn(d,"value"))throw Error("metadata property");
    if(d.enumerable)out[key]=snapshotMetadata(d.value,budget,ancestors,depth+1);
   }
  }
  return out;
 }finally{ancestors.delete(value)}
}

function snapshotManifest(m){
 if(!m||typeof m!=="object"||types.isProxy(m)||Array.isArray(m))return null;
 const proto=Object.getPrototypeOf(m);if(proto!==null&&proto!==Object.prototype)return null;
 const out=Object.create(null),descriptors=Object.getOwnPropertyDescriptors(m),budget={left:4096};
 const fields=new Set(["id","version","api","digest","provides","requires","permissions"]);
 for(const key of Reflect.ownKeys(descriptors)){
  const d=descriptors[key];if(typeof key!=="string"||!Object.hasOwn(d,"value"))return null;
  if(d.enumerable){
   if(fields.has(key))out[key]=d.value;
   else{try{out[key]=snapshotMetadata(d.value,budget)}catch{return null}}
  }
 }
 for(const key of ["provides","requires","permissions"]){
  const a=out[key];if(!a||types.isProxy(a)||!Array.isArray(a)||Object.getPrototypeOf(a)!==Array.prototype)return null;
  const ds=Object.getOwnPropertyDescriptors(a),n=ds.length.value;
  if(Reflect.ownKeys(ds).length<n+1)return null;
  const copy=[];
  for(let i=0;i<n;i++){const d=Object.getOwnPropertyDescriptor(ds,String(i))?.value;if(!d||!Object.hasOwn(d,"value")||typeof d.value!=="string")return null;copy.push(d.value)}
  out[key]=copy;
 }
 return out;
}

function validManifest(m){
 m=snapshotManifest(m);
 return !!m&&typeof m.id==="string"&&/^[a-z][a-z0-9.-]{0,80}$/.test(m.id)&&Number.isSafeInteger(m.version)&&m.version>0&&Number.isSafeInteger(m.api)&&m.api>0&&typeof m.digest==="string"&&/^sha256:[a-f0-9]{64}$/.test(m.digest)&&Array.isArray(m.provides)&&m.provides.length>0&&Array.isArray(m.requires)&&Array.isArray(m.permissions)&&[...m.provides,...m.requires,...m.permissions].every(x=>typeof x==="string"&&x.length>0)&&new Set(m.provides).size===m.provides.length&&!m.requires.some(x=>m.provides.includes(x));
}

function ownEvidence(e,keys){
 if(!e||typeof e!=="object"||types.isProxy(e)||Array.isArray(e))return null;
 const p=Object.getPrototypeOf(e);if(p!==null&&p!==Object.prototype)return null;
 const out=Object.create(null);
 for(const key of keys){
  const d=Object.getOwnPropertyDescriptor(e,key);
  if(d&&!Object.hasOwn(d,"value"))return null;
  out[key]=d?.value;
 }
 return out;
}

function snapshotPolicy(policy){
 const p=ownEvidence(policy,["apiVersions","allowedPermissions"]);if(!p)return null;
 for(const key of ["apiVersions","allowedPermissions"]){
  const a=p[key];if(!a||types.isProxy(a)||!Array.isArray(a)||Object.getPrototypeOf(a)!==Array.prototype)return null;
  const ds=Object.getOwnPropertyDescriptors(a),n=ds.length.value,copy=[];
  if(Reflect.ownKeys(ds).length<n+1)return null;
  for(let i=0;i<n;i++){
   const d=Object.getOwnPropertyDescriptor(ds,String(i))?.value;
   if(!d||!Object.hasOwn(d,"value")||(key==="apiVersions"?(!Number.isSafeInteger(d.value)||d.value<=0):(typeof d.value!=="string"||!d.value.length)))return null;
   copy.push(d.value);
  }
  p[key]=copy;
 }
 return p;
}

function planInstall(s,m,policy,e){
 const deny=reason=>({ok:false,reason});
 m=snapshotManifest(m);
 if(!validManifest(m)||!policy||!e)return deny("invalid");
 e=ownEvidence(e,["signatureVerified","digestVerified","metadataFresh","publisherApproved","artifactDigest","backupVerified","rollbackVerified"]);if(!e)return deny("untrusted_artifact");
 if(e.signatureVerified!==true||e.digestVerified!==true||e.metadataFresh!==true||e.publisherApproved!==true||e.artifactDigest!==m.digest)return deny("untrusted_artifact");
 policy=snapshotPolicy(policy);
 if(!policy||!policy.apiVersions.includes(m.api)||!m.permissions.every(x=>policy.allowedPermissions.includes(x)))return deny("incompatible_or_permission");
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
 m=snapshotManifest(m);
 const p=planInstall(s,m,policy,e);if(!p.ok)return p;
 s.modules.push({...m,provides:[...m.provides],requires:[...m.requires],permissions:[...m.permissions],state:"staged"});
 s.journal.push({event:"staged",id:m.id,version:m.version});return p;
}

function activate(s,id,version,e){
 const m=s.modules.find(x=>x.id===id&&x.version===version&&x.state==="staged");
 if(!m)return false;
 e=ownEvidence(e,["approved","digest","healthVerified","canaryVerified","policyRechecked","dependenciesRechecked","activeOperationsSafe"]);
 if(!e||e.approved!==true||e.digest!==m.digest||e.healthVerified!==true||e.canaryVerified!==true||e.policyRechecked!==true||e.dependenciesRechecked!==true||e.activeOperationsSafe!==true)return false;
 const providers=new Set(s.modules.filter(x=>x.state==="active"&&x.id!==id).flatMap(x=>x.provides));if(!m.requires.every(c=>providers.has(c)))return false;
 const prior=s.modules.find(x=>x.id===id&&x.state==="active");
 if(prior&&s.modules.some(x=>x.id!==id&&x.state==="active"&&x.requires.some(c=>prior.provides.includes(c)&&!m.provides.includes(c)&&!providers.has(c))))return false;
 if(prior)prior.state="previous";m.state="active";s.journal.push({event:"active",id,version});return true;
}

function rollback(s,id,e){
 const cur=s.modules.find(x=>x.id===id&&x.state==="active");
 const prior=s.modules.filter(x=>x.id===id&&x.state==="previous").sort((a,b)=>b.version-a.version)[0];
 if(!cur||!prior)return false;
 e=ownEvidence(e,["approved","previousArtifactVerified","stateRestored","activeOperationsSafe","policyRechecked"]);
 if(!e||e.approved!==true||e.previousArtifactVerified!==true||e.stateRestored!==true||e.activeOperationsSafe!==true||e.policyRechecked!==true)return false;
 const others=s.modules.filter(x=>x.state==="active"&&x.id!==id),providers=new Set(others.flatMap(x=>x.provides));if(!prior.requires.every(c=>providers.has(c))||others.some(x=>x.requires.some(c=>cur.provides.includes(c)&&!prior.provides.includes(c)&&!providers.has(c))))return false;
 cur.state="failed";prior.state="active";s.journal.push({event:"rollback",id,version:prior.version});return true;
}

function remove(s,id,e){
 const m=s.modules.find(x=>x.id===id&&x.state==="active");if(!m)return false;
 e=ownEvidence(e,["approved","exitVerified","dataPreserved","activeOperationsSafe"]);
 if(!e||e.approved!==true||e.exitVerified!==true||e.dataPreserved!==true||e.activeOperationsSafe!==true)return false;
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
 for(const field of ["backupVerified","rollbackVerified"])for(const value of [undefined,null,false,0,1,"true","false",[],{}]){
  const before=JSON.stringify(s);
  check(field+" rejects "+String(value),stage(s,{...m,version:2},p,{...e,[field]:value}).reason==="recovery_gate"&&JSON.stringify(s)===before);
 }
 check("first install does not require upgrade recovery proof",stage(createRegistry(),m,p,{...e,backupVerified:undefined,rollbackVerified:undefined}).ok);
 check("upgrade staged",stage(s,{...m,version:2},p,e).ok);
 check("in-flight operation blocks activation",!activate(s,"compute",2,{...a,activeOperationsSafe:false}));
 check("verified upgrade",activate(s,"compute",2,a));
 check("unverified restore blocks rollback",!rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:false,activeOperationsSafe:true,policyRechecked:true}));
 check("verified rollback",rollback(s,"compute",{approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true}));
 check("old version not ordinary upgrade",!stage(s,m,p,e).ok);
 check("remove dependent first",remove(s,"client",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 check("remove independent module",remove(s,"compute",{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}));
 let evidenceCalls=0;
 for(const upgrade of [false,true]){
  const registry=createRegistry();
  if(upgrade)check("evidence fixture activation",stage(registry,m,p,e).ok&&activate(registry,m.id,m.version,a));
  const manifest={...m,version:upgrade?2:1},before=JSON.stringify(registry);
  for(const key of Object.keys(e)){
   const getter={...e};Object.defineProperty(getter,key,{get(){evidenceCalls++;return e[key]}});
   const inherited=Object.assign(Object.create({[key]:e[key]}),e);delete inherited[key];
   for(const [kind,input] of [["accessor",getter],["inherited",inherited]])check("install "+upgrade+" "+kind+" "+key,stage(registry,manifest,p,input).reason==="untrusted_artifact"&&JSON.stringify(registry)===before);
  }
  const rev=Proxy.revocable(e,{});rev.revoke();
  for(const input of [new Proxy(e,{get(){evidenceCalls++;throw Error("get")},getPrototypeOf(){evidenceCalls++;throw Error("proto")},getOwnPropertyDescriptor(){evidenceCalls++;throw Error("descriptor")}}),rev.proxy])check("install "+upgrade+" proxy refusal",stage(registry,manifest,p,input).reason==="untrusted_artifact"&&JSON.stringify(registry)===before);
  check("install "+upgrade+" null-prototype evidence",stage(registry,manifest,p,Object.assign(Object.create(null),e)).ok);
 }
 check("no install evidence accessors or proxy traps",evidenceCalls===0);
 let activationCalls=0;
 for(const upgrade of [false,true]){
  const registry=createRegistry(),version=upgrade?2:1;
  if(upgrade)check("activation fixture old active",stage(registry,m,p,e).ok&&activate(registry,m.id,1,a));
  check("activation fixture staged",stage(registry,{...m,version},p,e).ok);
  const before=JSON.stringify(registry);
  for(const key of Object.keys(a)){
   const getter={...a};Object.defineProperty(getter,key,{get(){activationCalls++;return a[key]}});
   const inherited=Object.assign(Object.create({[key]:a[key]}),a);delete inherited[key];
   for(const [kind,input] of [["accessor",getter],["inherited",inherited]])check("activation "+upgrade+" "+kind+" "+key,!activate(registry,m.id,version,input)&&JSON.stringify(registry)===before);
  }
  const rev=Proxy.revocable(a,{});rev.revoke();
  for(const input of [new Proxy(a,{get(){activationCalls++;throw Error("get")},getPrototypeOf(){activationCalls++;throw Error("proto")},getOwnPropertyDescriptor(){activationCalls++;throw Error("descriptor")}}),rev.proxy])check("activation "+upgrade+" proxy refusal",!activate(registry,m.id,version,input)&&JSON.stringify(registry)===before);
  check("activation "+upgrade+" null-prototype evidence",activate(registry,m.id,version,Object.assign(Object.create(null),a))&&registry.modules.at(-1).state==="active"&&(!upgrade||registry.modules[0].state==="previous"));
 }
 check("no activation evidence accessors or proxy traps",activationCalls===0);
 let exitCalls=0;
 for(const [operation,fn,evidence] of [["rollback",rollback,{approved:true,previousArtifactVerified:true,stateRestored:true,activeOperationsSafe:true,policyRechecked:true}],["remove",remove,{approved:true,exitVerified:true,dataPreserved:true,activeOperationsSafe:true}]]){
  const registry=createRegistry();
  check(operation+" fixture active",stage(registry,m,p,e).ok&&activate(registry,m.id,1,a));
  check(operation+" fixture upgraded",stage(registry,{...m,version:2},p,e).ok&&activate(registry,m.id,2,a));
  const before=JSON.stringify(registry);
  const deny=(kind,input)=>check(operation+" "+kind,!fn(registry,m.id,input)&&JSON.stringify(registry)===before);
  for(const key of Object.keys(evidence)){
   const getter={...evidence};Object.defineProperty(getter,key,{get(){exitCalls++;return true}});
   const inherited=Object.assign(Object.create({[key]:true}),evidence);delete inherited[key];
   const missing={...evidence};delete missing[key];
   for(const [kind,input] of [["accessor",getter],["inherited",inherited],["missing",missing],["nonboolean",{...evidence,[key]:1}]])deny(kind+" "+key,input);
  }
  const rev=Proxy.revocable(evidence,{});rev.revoke();
  for(const input of [null,[],new Proxy(evidence,{get(){exitCalls++;throw Error("get")},getPrototypeOf(){exitCalls++;throw Error("proto")},getOwnPropertyDescriptor(){exitCalls++;throw Error("descriptor")}}),rev.proxy])deny("malformed evidence",input);
  check(operation+" null-prototype evidence",fn(registry,m.id,Object.assign(Object.create(null),evidence))&&registry.modules[1].state===(operation==="rollback"?"failed":"retired")&&registry.journal.length===JSON.parse(before).journal.length+1);
 }
 check("no rollback/remove evidence accessors or proxy traps",exitCalls===0);
 let manifestCalls=0;
 const registry=createRegistry(),empty=JSON.stringify(registry);
 const denyManifest=(kind,input)=>check("manifest "+kind,!validManifest(input)&&!stage(registry,input,p,e).ok&&JSON.stringify(registry)===empty);
 for(const key of Object.keys(m)){
  const getter={...m};Object.defineProperty(getter,key,{get(){manifestCalls++;return m[key]},enumerable:true});
  const inherited=Object.assign(Object.create({[key]:m[key]}),m);delete inherited[key];
  const hidden={...m};Object.defineProperty(hidden,key,{enumerable:false});
  for(const input of [getter,inherited,hidden])denyManifest(key,input);
 }
 for(const key of ["provides","requires","permissions"]){
  const getter=[];Object.defineProperty(getter,0,{get(){manifestCalls++;return "x"}});
  const revoked=Proxy.revocable([],{});revoked.revoke();
  for(const input of [getter,new Array(1),new Proxy(["x"],{get(){manifestCalls++;throw Error("get")}}),revoked.proxy])denyManifest(key,{...m,[key]:input});
 }
 const revokedManifest=Proxy.revocable(m,{});revokedManifest.revoke();
 for(const input of [new Proxy(m,{get(){manifestCalls++;throw Error("get")}}),revokedManifest.proxy])denyManifest("proxy",input);
 const input=Object.assign(Object.create(null),m,{provides:[...m.provides]});
 check("manifest null-prototype stage",stage(registry,input,p,e).ok);
 input.provides[0]="changed";input.id="changed";
 check("manifest staged snapshot",registry.modules[0].id===m.id&&registry.modules[0].provides[0]===m.provides[0]);
 check("no manifest hooks",manifestCalls===0);
 let policyCalls=0;
 const policyRegistry=createRegistry(),policyBefore=JSON.stringify(policyRegistry);
 const rejectPolicy=input=>check("malformed policy denied",stage(policyRegistry,m,input,e).reason==="incompatible_or_permission"&&JSON.stringify(policyRegistry)===policyBefore);
 for(const key of Object.keys(p)){
  const getter={...p};Object.defineProperty(getter,key,{get(){policyCalls++;throw Error("get")}});
  const inherited=Object.assign(Object.create({[key]:p[key]}),p);delete inherited[key];
  const arr=[];Object.defineProperty(arr,0,{get(){policyCalls++;throw Error("element")}});
  const rev=Proxy.revocable([],{});rev.revoke();
  for(const input of [getter,inherited,{...p,[key]:arr},{...p,[key]:new Array(1)},{...p,[key]:rev.proxy},{...p,[key]:{includes(){policyCalls++;return true}}},{...p,[key]:[null]}])rejectPolicy(input);
  const spoof=[];Object.defineProperty(spoof,"includes",{get(){policyCalls++;return ()=>true}});
  rejectPolicy({...p,[key]:spoof});
 }
 const policyRev=Proxy.revocable(p,{});policyRev.revoke();
 rejectPolicy(policyRev.proxy);rejectPolicy(new Proxy(p,{get(){policyCalls++;throw Error("get")}}));
 check("null prototype policy",stage(policyRegistry,m,Object.assign(Object.create(null),p),e).ok);
 check("no policy hooks",policyCalls===0);
 let metadataCalls=0;
 const metadataRegistry=createRegistry(),metadataBefore=JSON.stringify(metadataRegistry);
 const nestedGetter={};Object.defineProperty(nestedGetter,"x",{get(){metadataCalls++;throw Error("getter")},enumerable:true});
 const cyclic={};cyclic.self=cyclic;
 const deep={};let cursor=deep;for(let i=0;i<34;i++){cursor.next={};cursor=cursor.next}
 const metadataRev=Proxy.revocable({},{});metadataRev.revoke();
 for(const value of [undefined,NaN,Infinity,1n,()=>true,new Date(),nestedGetter,cyclic,deep,new Array(1),Array(4097).fill(0),metadataRev.proxy,new Proxy({},{ownKeys(){metadataCalls++;throw Error("proxy")}}),{toJSON(){metadataCalls++;return {}}}]){
  check("unsafe metadata denied",!stage(metadataRegistry,{...m,metadata:value},p,e).ok&&JSON.stringify(metadataRegistry)===metadataBefore);
 }
 check("manifest toJSON denied",!stage(metadataRegistry,{...m,toJSON(){metadataCalls++;return {}}},p,e).ok&&JSON.stringify(metadataRegistry)===metadataBefore);
 const shared={label:"original"},metadata={first:shared,second:shared,items:[null,true,2,"text"]};
 check("inert metadata accepted",stage(metadataRegistry,{...m,metadata},p,e).ok);
 const saved=JSON.stringify(metadataRegistry);
 shared.label="mutated";metadata.items.push("new");
 check("metadata detached from input",JSON.stringify(metadataRegistry)===saved&&metadataRegistry.modules[0].metadata.first.label==="original");
 check("no metadata hooks",metadataCalls===0);

 return tests;
}

export {createRegistry,validManifest,planInstall,stage,activate,rollback,remove,runModuleTests};
