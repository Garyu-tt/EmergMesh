function restorePlan(spec, target, proof){
 const deny=reason=>({ok:false,reason});
 if(!spec||!target||!proof||!Number.isSafeInteger(spec.generation)||spec.generation<1||!spec.workspace||!spec.baseDigest||!Array.isArray(spec.objects)||!spec.objects.length)return deny("invalid_manifest");
 if(spec.tenant!==target.tenant)return deny("tenant_mismatch");
 if(proof.manifestVerified!==true||proof.consistentCheckpoint!==true||proof.generation!==spec.generation)return deny("unverified_checkpoint");
 if(!target.baseDigests.includes(spec.baseDigest))return deny("exact_base_required");
 if(proof.keysAvailable!==true||proof.machineStateVerified!==true)return deny("identity_or_keys_unavailable");
 if(proof.ownerEpoch!==spec.ownerEpoch||proof.sourceFenced!==true||proof.destinationGrant!==true)return deny("exclusive_ownership_required");
 const seen=new Set(),missing=[];let bytes=0;
 for(const o of spec.objects){
  if(!o||typeof o.digest!=="string"||!o.digest.trim()||!Number.isSafeInteger(o.bytes)||o.bytes<0||seen.has(o.digest))return deny("invalid_object");
  seen.add(o.digest);
  if(!target.verifiedObjects.includes(o.digest)){
   bytes+=o.bytes;if(!Number.isSafeInteger(bytes))return deny("invalid_object");
   missing.push(o.digest);
  }
 }
 return {ok:true,missing,bytes,mode:"cold_restore",ramSessionPreserved:false};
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
 for(const objects of [
  [{digest:"delta1",bytes:-1}], [{digest:"delta1",bytes:NaN}],
  [{digest:"delta1",bytes:"100"}], [{digest:17,bytes:1}],
  [{digest:" ",bytes:1}], [null], Array(1),
  [{digest:"delta1",bytes:1},{digest:"delta1",bytes:2}],
  [{digest:"x",bytes:Number.MAX_SAFE_INTEGER},{digest:"y",bytes:1}]
 ]){
  const bad=restorePlan({...s,objects},t,p);
  check("invalid manifest object "+tests.length,!bad.ok&&bad.reason==="invalid_object");
 }
 check("valid zero-byte object",restorePlan({...s,objects:[{digest:"empty",bytes:0}]},t,p).bytes===0);
 check("safe transfer upper bound",restorePlan({...s,objects:[{digest:"large",bytes:Number.MAX_SAFE_INTEGER}]},t,p).bytes===Number.MAX_SAFE_INTEGER);
 check("cached large object does not count against transfer bound",restorePlan({...s,objects:[{digest:"delta1",bytes:Number.MAX_SAFE_INTEGER},{digest:"x",bytes:1}]},t,p).bytes===1);
 return tests;
}

export {restorePlan,runLayerTests};
