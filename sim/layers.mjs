import {types} from 'node:util';
import {runInNewContext} from 'node:vm';
function restorePlan(spec, target, proof){
 const deny=reason=>({ok:false,reason});
 const ownRecord=(record,keys)=>{
  if(!record||typeof record!=="object"||types.isProxy(record))return null;
  const snapshot=Object.create(null);
  for(const key of keys){
   const d=Object.getOwnPropertyDescriptor(record,key);
   snapshot[key]=d&&Object.hasOwn(d,"value")?d.value:undefined;
  }
  return snapshot;
 };
 spec=ownRecord(spec,["workspace","tenant","generation","ownerEpoch","baseDigest","objects"]);
 target=ownRecord(target,["tenant","baseDigests","verifiedObjects"]);
 proof=ownRecord(proof,["manifestVerified","consistentCheckpoint","generation","keysAvailable","machineStateVerified","ownerEpoch","sourceFenced","destinationGrant"]);
 const identity=x=>typeof x==="string"&&x.trim().length>0;
 const inventory=x=>{
  if(types.isProxy(x)||!Array.isArray(x))return null;
  const values=[];
  for(let i=0;i<x.length;i++){
   const d=Object.getOwnPropertyDescriptor(x,String(i));
   if(!d||!Object.hasOwn(d,"value")||!identity(d.value))return null;
   values.push(d.value);
  }
  return values;
 };
 if(!spec||!target||!proof||!Number.isSafeInteger(spec.generation)||spec.generation<1||!identity(spec.workspace)||!identity(spec.tenant)||!identity(spec.baseDigest)||!Number.isSafeInteger(spec.ownerEpoch)||spec.ownerEpoch<1||types.isProxy(spec.objects)||!Array.isArray(spec.objects)||!spec.objects.length)return deny("invalid_manifest");
 const bases=inventory(target.baseDigests),cached=inventory(target.verifiedObjects);
 if(!identity(target.tenant)||!bases||!cached)return deny("invalid_target");
 if(spec.tenant!==target.tenant)return deny("tenant_mismatch");
 if(proof.manifestVerified!==true||proof.consistentCheckpoint!==true||proof.generation!==spec.generation)return deny("unverified_checkpoint");
 if(!bases.includes(spec.baseDigest))return deny("exact_base_required");
 if(proof.keysAvailable!==true||proof.machineStateVerified!==true)return deny("identity_or_keys_unavailable");
 if(proof.ownerEpoch!==spec.ownerEpoch||proof.sourceFenced!==true||proof.destinationGrant!==true)return deny("exclusive_ownership_required");
 const cachedDigests=new Set(cached),seen=new Set(),missing=[];let bytes=0;
 for(let i=0;i<spec.objects.length;i++){
  const entry=Object.getOwnPropertyDescriptor(spec.objects,String(i));
  if(!entry||!Object.hasOwn(entry,"value")||!entry.value||typeof entry.value!=="object"||types.isProxy(entry.value))return deny("invalid_object");
  const digest=Object.getOwnPropertyDescriptor(entry.value,"digest"),size=Object.getOwnPropertyDescriptor(entry.value,"bytes");
  if(!digest||!size||!Object.hasOwn(digest,"value")||!Object.hasOwn(size,"value"))return deny("invalid_object");
  const o={digest:digest.value,bytes:size.value};
  if(typeof o.digest!=="string"||!o.digest.trim()||!Number.isSafeInteger(o.bytes)||o.bytes<0||seen.has(o.digest))return deny("invalid_object");
  seen.add(o.digest);
  if(!cachedDigests.has(o.digest)){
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
 for(const bad of [null,undefined,"prefix-base-A",{},Array(1),[null],[" "]]){
  check("invalid base inventory "+tests.length,restorePlan(s,{...t,baseDigests:bad},p).reason==="invalid_target");
  check("invalid cached inventory "+tests.length,restorePlan(s,{...t,verifiedObjects:bad},p).reason==="invalid_target");
 }
 for(const bad of [undefined,null,"",0,-1,1.5,NaN,Number.MAX_SAFE_INTEGER+1])
  check("invalid owner epoch "+tests.length,restorePlan({...s,ownerEpoch:bad},t,{...p,ownerEpoch:bad}).reason==="invalid_manifest");
 check("missing tenant cannot match",restorePlan({...s,tenant:undefined},{...t,tenant:undefined},p).reason==="invalid_manifest");
 check("valid empty cache",restorePlan(s,{...t,verifiedObjects:[]},p).bytes===125);
 check("base substring does not match",restorePlan(s,{...t,baseDigests:["prefix-base-A"]},p).reason==="exact_base_required");
 const spoof=["prefix-base-A"];spoof.includes=()=>true;
 check("caller includes override cannot claim base",restorePlan(s,{...t,baseDigests:spoof},p).reason==="exact_base_required");
 const cachedSpoof=["delta1"];cachedSpoof.includes=()=>true;
 check("caller includes override cannot claim cached objects",restorePlan(s,{...t,verifiedObjects:cachedSpoof},p).bytes===25);
 const getter=[];Object.defineProperty(getter,"0",{get(){throw Error("unexpected getter")}});
 check("inventory accessor rejected",restorePlan(s,{...t,baseDigests:getter},p).reason==="invalid_target");
 let getterCalls=0;
 const poison=()=>{getterCalls++;return "delta1"};
 const indexGetter=[];Object.defineProperty(indexGetter,"0",{get:poison});
 const digestGetter={bytes:1};Object.defineProperty(digestGetter,"digest",{get:poison});
 const bytesGetter={digest:"delta1"};Object.defineProperty(bytesGetter,"bytes",{get:poison});
 const inherited=Object.create({digest:"delta1",bytes:1});
 for(const objects of [indexGetter,[digestGetter],[bytesGetter],[inherited]]){
  check("non-data manifest entry "+tests.length,restorePlan({...s,objects},t,p).reason==="invalid_object");
 }
 check("manifest getters not invoked",getterCalls===0);
 const overridden=[{digest:"uncached",bytes:7}];
 overridden[Symbol.iterator]=function*(){yield {digest:"delta1",bytes:0}};
 check("manifest iterator cannot hide missing object",restorePlan({...s,objects:overridden},t,p).bytes===7);
 // Every cache subset must yield exactly the remaining manifest objects, in order.
 const before=JSON.stringify([s,t,p]);
 for(let mask=0;mask<8;mask++){
  const cached=s.objects.filter((_,i)=>mask&(1<<i)).map(o=>o.digest);
  const remaining=s.objects.filter((_,i)=>!(mask&(1<<i)));
  const result=restorePlan(s,{...t,verifiedObjects:cached.reverse()},p);
  check("cache subset "+mask,result.ok&&JSON.stringify(result.missing)===JSON.stringify(remaining.map(o=>o.digest))&&result.bytes===remaining.reduce((n,o)=>n+o.bytes,0)&&result.mode==="cold_restore"&&result.ramSessionPreserved===false);
 }
 check("restore planning leaves inputs unchanged",JSON.stringify([s,t,p])===before);
 check("safe split transfer limit",restorePlan({...s,objects:[{digest:"x",bytes:Number.MAX_SAFE_INTEGER-1},{digest:"y",bytes:1}]},t,p).bytes===Number.MAX_SAFE_INTEGER);
 // Each authoritative field must be an own data property, not inherited or executable.
 for(const [position,record] of [s,t,p].entries()){
  for(const key of Object.keys(record)){
   const inherited=Object.assign(Object.create({[key]:record[key]}),record);
   delete inherited[key];
   const accessor={...record};let calls=0;
   Object.defineProperty(accessor,key,{get(){calls++;return record[key]}});
   for(const [kind,bad] of [["inherited",inherited],["accessor",accessor]]){
    const args=[s,t,p];args[position]=bad;
    check("reject "+kind+" record "+position+" "+key,!restorePlan(...args).ok&&calls===0);
   }
  }
 }
 // A large manifest and repeated cached digests preserve exact membership and ordering.
 const largeObjects=Array.from({length:512},(_,i)=>({digest:"object-"+i,bytes:i}));
 const largeSpec={...s,objects:largeObjects};
 const largeCache=largeObjects.filter((_,i)=>i%3===0).map(o=>o.digest).reverse();
 largeCache.push(...largeCache.slice(0,20),"object-01");
 const largeTarget={...t,baseDigests:["base-B","base-A","base-A"],verifiedObjects:largeCache};
 const largeBefore=JSON.stringify([largeSpec,largeTarget,p]);
 const absent=largeObjects.filter((_,i)=>i%3!==0);
 const planned=restorePlan(largeSpec,largeTarget,p);
 check("indexed cache preserves manifest order",planned.ok&&JSON.stringify(planned.missing)===JSON.stringify(absent.map(o=>o.digest)));
 check("indexed cache counts exact missing bytes",planned.bytes===absent.reduce((n,o)=>n+o.bytes,0));
 check("indexed cache does not mutate input",JSON.stringify([largeSpec,largeTarget,p])===largeBefore);
 check("cached invalid object still refused",restorePlan({...largeSpec,objects:[{digest:"object-0",bytes:-1}]},largeTarget,p).reason==="invalid_object");
 // Digests are opaque exact strings, including special property names.
 const exactObjects=["__proto__","constructor","toString","01","1","ABC","abc","é","e\u0301"," padded","padded"].map((digest,i)=>({digest,bytes:i+1}));
 const exactSpec={...s,objects:exactObjects};
 const exactCache=["__proto__","toString","01","ABC","é"," padded"];
 const exactTarget={...t,verifiedObjects:exactCache};
 const exactBefore=JSON.stringify([exactSpec,exactTarget,p]);
 const exactResult=restorePlan(exactSpec,exactTarget,p);
 const exactMissing=exactObjects.filter(o=>!exactCache.includes(o.digest));
 check("opaque digest membership is exact",exactResult.ok&&JSON.stringify(exactResult.missing)===JSON.stringify(exactMissing.map(o=>o.digest))&&exactResult.bytes===exactMissing.reduce((n,o)=>n+o.bytes,0));
 check("unknown prototype key is not implicitly cached",restorePlan({...s,objects:[{digest:"__proto__",bytes:7}]},{...t,verifiedObjects:[]},p).bytes===7);
 check("duplicate cached manifest digest refused",restorePlan({...s,objects:[{digest:"__proto__",bytes:7},{digest:"__proto__",bytes:0}]},exactTarget,p).reason==="invalid_object");
 check("opaque digest inputs unchanged",JSON.stringify([exactSpec,exactTarget,p])===exactBefore);
 // Refuse proxies before any property/descriptor/Array.isArray access, including revoked proxies.
 let traps=0;
 const trap=()=>{traps++;throw Error("proxy trap executed")};
 const wrap=(value,revoked)=>{const r=Proxy.revocable(value,{get:trap,getOwnPropertyDescriptor:trap});if(revoked)r.revoke();return r.proxy};
 for(const revoked of [false,true]){
  const cases=[
   [wrap(s,revoked),t,p],[s,wrap(t,revoked),p],[s,t,wrap(p,revoked)],
   [{...s,objects:wrap(s.objects,revoked)},t,p],
   [s,{...t,baseDigests:wrap(t.baseDigests,revoked)},p],
   [s,{...t,verifiedObjects:wrap(t.verifiedObjects,revoked)},p],
   [{...s,objects:[wrap(s.objects[0],revoked)]},t,p]
  ];
  for(const args of cases)check("proxy rejected before traps "+tests.length,!restorePlan(...args).ok&&traps===0);
 }
 check("plain restore still succeeds after proxy refusal",restorePlan(s,t,p).bytes===25);
 // Late malformed values must not return partial plans or coerce object values.
 const stableBefore=JSON.stringify([s,t,p]);
 for(const revoked of [false,true])for(const callable of [false,true]){
  const bad=wrap(callable?()=>"delta2":{digest:"delta2",bytes:20},revoked);
  const cases=[
   [{...s,objects:[...s.objects,bad]},t,p,"invalid_object"],
   [{...s,objects:[...s.objects,{digest:bad,bytes:1}]},t,p,"invalid_object"],
   [{...s,objects:[...s.objects,{digest:"new",bytes:bad}]},t,p,"invalid_object"],
   [s,{...t,verifiedObjects:[...t.verifiedObjects,bad]},p,"invalid_target"],
   [s,{...t,baseDigests:[...t.baseDigests,bad]},p,"invalid_target"],
   [{...s,workspace:bad},t,p,"invalid_manifest"],
   [s,t,{...p,generation:bad},"unverified_checkpoint"],
   [s,t,{...p,sourceFenced:bad},"exclusive_ownership_required"]
  ];
  for(const [spec,target,proof,reason] of cases){
   const result=restorePlan(spec,target,proof);
   check("late proxy refusal "+tests.length,result.ok===false&&result.reason===reason&&Object.keys(result).length===2&&traps===0);
  }
 }
 check("proxy refusals leave valid evidence unchanged",JSON.stringify([s,t,p])===stableBefore);
 const retry=restorePlan(s,t,p);
 check("clean retry after late refusals",retry.ok&&retry.bytes===25&&JSON.stringify(retry.missing)===JSON.stringify(["delta2","machine-state"]));
 // Even a transparent proxy must not be accepted as authoritative evidence.
 let forwarded=0;
 const forward=value=>new Proxy(value,{get(...args){forwarded++;return Reflect.get(...args)},getOwnPropertyDescriptor(...args){forwarded++;return Reflect.getOwnPropertyDescriptor(...args)}});
 for(const proxy of [value=>new Proxy(value,{}),forward]){
  const cases=[
   [proxy(s),t,p,"invalid_manifest"],[s,proxy(t),p,"invalid_manifest"],[s,t,proxy(p),"invalid_manifest"],
   [{...s,objects:proxy(s.objects)},t,p,"invalid_manifest"],
   [s,{...t,baseDigests:proxy(t.baseDigests)},p,"invalid_target"],
   [s,{...t,verifiedObjects:proxy(t.verifiedObjects)},p,"invalid_target"],
   [{...s,objects:[...s.objects,proxy({digest:"new",bytes:1})]},t,p,"invalid_object"]
  ];
  for(const [spec,target,proof,reason] of cases){
   const result=restorePlan(spec,target,proof);
   check("transparent proxy refusal "+tests.length,result.ok===false&&result.reason===reason&&Object.keys(result).length===2&&forwarded===0);
  }
 }
 check("plain restore after transparent proxy refusals",restorePlan(s,t,p).bytes===25);
 // Ordinary frozen, non-enumerable own data are valid; inherited or executable
 // late entries must never produce even a partial transfer plan.
 const ownFrozen=record=>Object.freeze(Object.defineProperties(Object.create(null),Object.fromEntries(Object.entries(record).map(([key,value])=>[key,{value}]))));
 const frozenArray=values=>Object.freeze(values.slice());
 const frozenSpec=ownFrozen({...s,objects:frozenArray(s.objects.map(ownFrozen))});
 const frozenTarget=ownFrozen({...t,baseDigests:frozenArray(t.baseDigests),verifiedObjects:frozenArray(t.verifiedObjects)});
 const frozenProof=ownFrozen(p);
 const frozenPlan=restorePlan(frozenSpec,frozenTarget,frozenProof);
 check("frozen non-enumerable records restore",frozenPlan.ok&&frozenPlan.bytes===25&&JSON.stringify(frozenPlan.missing)===JSON.stringify(["delta2","machine-state"])&&frozenPlan.mode==="cold_restore"&&frozenPlan.ramSessionPreserved===false);
 let lateCalls=0;
 for(const kind of ["hole","inherited","inheritedGetter","accessor"]){
  const late=(values,value)=>{
   const a=values.slice(),index=a.length;a.length++;
   const getter=()=>{lateCalls++;return value};
   if(kind==="inherited"||kind==="inheritedGetter"){
    const proto=Object.create(Array.prototype);
    Object.defineProperty(proto,index,kind==="inherited"?{value}:{get:getter});
    Object.setPrototypeOf(a,proto);
   }else if(kind==="accessor")Object.defineProperty(a,index,{get:getter});
   return a;
  };
  const cases=[
   [{...s,objects:late(s.objects,{digest:"new",bytes:1})},t,p,"invalid_object"],
   [s,{...t,baseDigests:late(t.baseDigests,"base-B")},p,"invalid_target"],
   [s,{...t,verifiedObjects:late(t.verifiedObjects,"delta2")},p,"invalid_target"]
  ];
  for(const [spec,target,proof,reason] of cases){
   const result=restorePlan(spec,target,proof);
   check("late array "+kind+" "+tests.length,result.ok===false&&result.reason===reason&&Object.keys(result).length===2&&lateCalls===0);
  }
 }
 const cleanFrozenRetry=restorePlan(frozenSpec,frozenTarget,frozenProof);
 check("frozen clean retry after late descriptor denial",JSON.stringify(cleanFrozenRetry)===JSON.stringify(frozenPlan));

 // Cross-realm ordinary data are valid; foreign proxies and accessors are not.
 const foreign=runInNewContext(`(()=>{let calls=0;return {decode:text=>JSON.parse(text),wrap:value=>new Proxy(value,{get(){calls++;throw Error('foreign get')},getOwnPropertyDescriptor(){calls++;throw Error('foreign descriptor')}}),accessor:value=>Object.defineProperty({},'digest',{get(){calls++;return value}}),calls:()=>calls}})()`);
 const foreignArgs=foreign.decode(JSON.stringify([s,t,p]));
 const expected=restorePlan(s,t,p);
 check("foreign ordinary restore evidence",JSON.stringify(restorePlan(...foreignArgs))===JSON.stringify(expected));
 const [fs,ft,fp]=foreignArgs;
 for(const [a,b,c,reason] of [[foreign.wrap(fs),ft,fp,"invalid_manifest"],[fs,foreign.wrap(ft),fp,"invalid_manifest"],[fs,ft,foreign.wrap(fp),"invalid_manifest"],[{...fs,objects:foreign.wrap(fs.objects)},ft,fp,"invalid_manifest"],[fs,{...ft,baseDigests:foreign.wrap(ft.baseDigests)},fp,"invalid_target"],[fs,{...ft,verifiedObjects:foreign.wrap(ft.verifiedObjects)},fp,"invalid_target"],[{...fs,objects:[...fs.objects,foreign.wrap({digest:"new",bytes:1})]},ft,fp,"invalid_object"],[{...fs,objects:[...fs.objects,foreign.accessor("new")]},ft,fp,"invalid_object"]]){
  const result=restorePlan(a,b,c);
  check("foreign executable evidence "+tests.length,result.ok===false&&result.reason===reason&&Object.keys(result).length===2&&foreign.calls()===0);
 }
 check("foreign clean retry",JSON.stringify(restorePlan(...foreignArgs))===JSON.stringify(expected));
 // Transfer arithmetic must remain exact for all cache subsets, even at the safe-integer limit.
 const edgeSizes=[0,1,2,Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER];
 for(const first of edgeSizes)for(const second of edgeSizes)for(const third of edgeSizes){
  const objects=[{digest:"alpha",bytes:first},{digest:"beta",bytes:second},{digest:"gamma",bytes:third}];
  for(let mask=0;mask<8;mask++){
   const verifiedObjects=objects.filter((_,i)=>mask&(1<<i)).map(o=>o.digest).reverse();
   const missing=objects.filter((_,i)=>!(mask&(1<<i)));
   const exact=missing.reduce((total,o)=>total+BigInt(o.bytes),0n);
   const spec={...s,objects},target={...t,verifiedObjects};
   const before=JSON.stringify([spec,target,p]);
   const result=restorePlan(spec,target,p);
   const expected=exact>BigInt(Number.MAX_SAFE_INTEGER)
    ?{ok:false,reason:"invalid_object"}
    :{ok:true,missing:missing.map(o=>o.digest),bytes:Number(exact),mode:"cold_restore",ramSessionPreserved:false};
   check("exact missing transfer "+first+"/"+second+"/"+third+"/"+mask,
    JSON.stringify(result)===JSON.stringify(expected)&&JSON.stringify([spec,target,p])===before);
  }
 }
 return tests;
}

export {restorePlan,runLayerTests};
