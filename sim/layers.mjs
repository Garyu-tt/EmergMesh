function restorePlan(spec, target, proof){
 const deny=reason=>({ok:false,reason});
 if(!spec||!target||!proof||!Number.isSafeInteger(spec.generation)||spec.generation<1||!spec.workspace||!spec.baseDigest||!Array.isArray(spec.objects)||!spec.objects.length)return deny("invalid_manifest");
 if(typeof spec.tenant!=="string"||!spec.tenant||typeof spec.workspace!=="string"||!spec.workspace||typeof spec.baseDigest!=="string"||!spec.baseDigest||!Number.isSafeInteger(spec.ownerEpoch)||spec.ownerEpoch<1)return deny("invalid_manifest");
 if(spec.tenant!==target.tenant)return deny("tenant_mismatch");
 if(proof.manifestVerified!==true||proof.consistentCheckpoint!==true||proof.generation!==spec.generation)return deny("unverified_checkpoint");
 if(!target.baseDigests.includes(spec.baseDigest))return deny("exact_base_required");
 if(proof.keysAvailable!==true||proof.machineStateVerified!==true)return deny("identity_or_keys_unavailable");
 if(proof.ownerEpoch!==spec.ownerEpoch||proof.sourceFenced!==true||proof.destinationGrant!==true)return deny("exclusive_ownership_required");
 const missing=spec.objects.filter(o=>!target.verifiedObjects.includes(o.digest));
 if(missing.some(o=>!o.digest||!Number.isSafeInteger(o.bytes)||o.bytes<0))return deny("invalid_object");
 return {ok:true,missing:missing.map(o=>o.digest),bytes:missing.reduce((n,o)=>n+o.bytes,0),mode:"cold_restore",ramSessionPreserved:false};
}

function runLayerTests(){
 const s={workspace:"w1",tenant:"t1",generation:4,ownerEpoch:2,baseDigest:"base-A",objects:[{digest:"delta1",bytes:100},{digest:"delta2",bytes:20},{digest:"machine-state",bytes:5}]};
 const t={tenant:"t1",baseDigests:["base-A"],verifiedObjects:["delta1"]};
 const p={manifestVerified:true,consistentCheckpoint:true,generation:4,keysAvailable:true,machineStateVerified:true,ownerEpoch:2,sourceFenced:true,destinationGrant:true};
 const tests=[],check=(name,ok)=>{if(!ok)throw Error(name);tests.push(name)};
 check("cached base and objects not transferred",restorePlan(s,t,p).bytes===25);
 check("cold restore not live RAM migration",restorePlan(s,t,p).ramSessionPreserved===false);
 check("exact base required",!restorePlan(s,{...t,baseDigests:["base-B"]},p).ok);
 check("tenant mismatch denied",!restorePlan(s,{...t,tenant:"t2"},p).ok);
 check("inconsistent checkpoint denied",!restorePlan(s,t,{...p,consistentCheckpoint:false}).ok);
 check("machine identity required",!restorePlan(s,t,{...p,machineStateVerified:false}).ok);
 check("keys required",!restorePlan(s,t,{...p,keysAvailable:false}).ok);
 check("stale epoch denied",!restorePlan(s,t,{...p,ownerEpoch:1}).ok);
 check("source fence required",!restorePlan(s,t,{...p,sourceFenced:false}).ok);
 check("destination grant required",!restorePlan(s,t,{...p,destinationGrant:false}).ok);

 for(const epoch of [undefined,null,0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,"2",true]){
  check("malformed matching ownership epoch refused "+String(epoch),!restorePlan({...s,ownerEpoch:epoch},t,{...p,ownerEpoch:epoch}).ok);
 }
 for(const key of ["tenant","workspace","baseDigest"])for(const value of [undefined,null,"",1,true,{}]){
  const bad={...s,[key]:value},candidate=key==="tenant"?{...t,tenant:value}:key==="baseDigest"?{...t,baseDigests:[value]}:t;
  check("invalid manifest identity "+key+" "+String(value),!restorePlan(bad,candidate,p).ok);
 }
 check("maximum safe epoch accepted",restorePlan({...s,ownerEpoch:Number.MAX_SAFE_INTEGER},t,{...p,ownerEpoch:Number.MAX_SAFE_INTEGER}).ok);
 return tests;
}

export {restorePlan,runLayerTests};
