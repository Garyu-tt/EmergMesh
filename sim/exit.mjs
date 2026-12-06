function evaluateExit(component,now){
 const blockers=[];
 const check=(condition,code)=>{if(!condition)blockers.push(code)};
 if(!component||!Number.isFinite(now))return {ready:false,blockers:["invalid_input"]};
 check(component.ownerType==="organization","organization_ownership");
 check(component.nativeAccessVerified===true,"native_access");
 check(component.runbookVerified===true,"runbook");
 check(component.exportVerified===true,"portable_export");
 check(component.restoreVerified===true,"restore");
 check(component.exitVerified===true,"exit");
 check(component.escrowVerified===true,"recovery_escrow");
 const operators=Array.isArray(component.operators)?component.operators.filter(x=>x.active&&x.organizationManaged&&x.recoveryVerified&&typeof x.id==="string"&&x.id&&typeof x.factorDomain==="string"&&x.factorDomain):[];
 check(new Set(operators.map(x=>x.id)).size>=2&&new Set(operators.map(x=>x.factorDomain)).size>=2,"independent_operators");
 check(Array.isArray(component.dependencies)&&component.dependencies.every(x=>x.ownerType==="organization"&&x.recoveryVerified===true),"dependency_recovery");
 check(Array.isArray(component.renewals)&&component.renewals.every(x=>x.organizationManaged&&Number.isFinite(x.expires)&&x.expires>now),"renewals");
 check(Number.isFinite(component.verifiedAt)&&component.verifiedAt<=now&&now-component.verifiedAt<=90*86400,"verification_freshness");
 return {ready:blockers.length===0,blockers};
}

function handoverDecision(component,request,now){
 const status=evaluateExit(component,now);
 if(!status.ready)return {ok:false,reason:"exit_gate",blockers:status.blockers};
 if(!request||request.authorized!==true||request.successorVerified!==true||request.rotationPlanVerified!==true||request.target!==component.id)return {ok:false,reason:"handover_evidence"};
 const successor=component.operators.find(x=>x.id===request.successor&&x.active&&x.organizationManaged&&x.recoveryVerified);
 if(!successor||request.outgoing===request.successor)return {ok:false,reason:"successor"};
 const after={...component,operators:component.operators.filter(x=>x.id!==request.outgoing)};
 if(!evaluateExit(after,now).ready)return {ok:false,reason:"remaining_recovery_coverage"};
 return {ok:true,action:"eligible_for_reviewed_handover"};
}

function recoveryOrder(components){
 // Snapshot only own data properties; never dispatch methods on supplied arrays.
 const denseCopy=a=>{
  if(!Array.isArray(a))return null;
  const out=[];
  for(let i=0;i<a.length;i++){
   const d=Object.getOwnPropertyDescriptor(a,String(i));
   if(!d||!("value" in d))return null;
   out.push(d.value);
  }
  return out;
 };
 const input=denseCopy(components);
 if(!input)return {ok:false,reason:"invalid"};
 components=[];
 for(const c of input){
  if(!c||typeof c!=="object")return {ok:false,reason:"invalid"};
  const id=Object.getOwnPropertyDescriptor(c,"id"),req=Object.getOwnPropertyDescriptor(c,"requires");
  if(!id||!("value" in id)||typeof id.value!=="string"||!id.value||!req||!("value" in req))return {ok:false,reason:"invalid"};
  const requires=denseCopy(req.value);
  if(!requires||requires.some(d=>typeof d!=="string"||!d))return {ok:false,reason:"invalid"};
  components.push({id:id.value,requires});
 }
 const ids=new Set(components.map(c=>c.id));
 if(ids.size!==components.length)return {ok:false,reason:"duplicate"};
 if(components.some(c=>c.requires.some(d=>!ids.has(d))))return {ok:false,reason:"missing_dependency"};
 const ready=new Set(),order=[];
 while(order.length<components.length){
 const layer=components.filter(c=>!ready.has(c.id)&&c.requires.every(d=>ready.has(d))).map(c=>c.id).sort();
 if(!layer.length)return {ok:false,reason:"dependency_cycle"};
 for(const id of layer){ready.add(id);order.push(id)}
 }
 return {ok:true,order};
}

function runExitTests(){
 const op=(id)=>({id,active:true,organizationManaged:true,recoveryVerified:true,factorDomain:"factor-"+id});
 const c={id:"core",ownerType:"organization",nativeAccessVerified:true,runbookVerified:true,exportVerified:true,restoreVerified:true,exitVerified:true,escrowVerified:true,operators:[op("a"),op("b"),op("c")],dependencies:[{ownerType:"organization",recoveryVerified:true}],renewals:[{organizationManaged:true,expires:1000}],verifiedAt:10};
 const r={authorized:true,successorVerified:true,rotationPlanVerified:true,target:"core",outgoing:"a",successor:"b"};
 const tests=[],check=(name,v)=>{if(!v)throw Error(name);tests.push(name)};
 check("independent organizational recovery",evaluateExit(c,20).ready);
 check("personal ownership blocks readiness",!evaluateExit({...c,ownerType:"personal"},20).ready);
 check("native access required",!evaluateExit({...c,nativeAccessVerified:false},20).ready);
 check("export alone not restore",!evaluateExit({...c,restoreVerified:false},20).ready);
 check("exit proof required",!evaluateExit({...c,exitVerified:false},20).ready);
 check("escrow required",!evaluateExit({...c,escrowVerified:false},20).ready);
 check("shared factor is not independent",!evaluateExit({...c,operators:c.operators.map(x=>({...x,factorDomain:"same"}))},20).ready);
 check("single operator blocked",!evaluateExit({...c,operators:[op("a")]},20).ready);
 check("unrecoverable dependency blocks",!evaluateExit({...c,dependencies:[{ownerType:"organization",recoveryVerified:false}]},20).ready);
 check("expired renewal blocks",!evaluateExit(c,1000).ready);
 check("stale exercise blocks",!evaluateExit({...c,renewals:[]},90*86400+11).ready);
 check("handover without authorization blocked",!handoverDecision(c,{...r,authorized:false},20).ok);
 check("handover preserves remaining independent operators",handoverDecision(c,r,20).ok);
 check("handover cannot remove last redundancy",!handoverDecision({...c,operators:[op("a"),op("b")]},r,20).ok);
 check("handover does not modify state",c.operators.length===3);
 check("bootstrap recovery order",recoveryOrder([{id:"vm",requires:["host","keys"]},{id:"keys",requires:[]},{id:"host",requires:[]}]).order.at(-1)==="vm");
 check("circular recovery blocked",!recoveryOrder([{id:"vault",requires:["vm"]},{id:"vm",requires:["vault"]}]).ok);
 check("missing dependency blocked",!recoveryOrder([{id:"host",requires:["keys"]}]).ok);
 const invalidGraphs=[Array(1),[{id:"host",requires:Array(1)}],[{id:"host",requires:[undefined]}],[{id:"host",requires:[null]}],[{id:"host",requires:[0]}],[{id:"host",requires:[""]}],[{id:"host",requires:[{}]}]];
 for(const [i,graph] of invalidGraphs.entries())check("malformed recovery graph "+i,JSON.stringify(recoveryOrder(graph))===JSON.stringify({ok:false,reason:"invalid"}));
 const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:{id:"host",requires:[]}}));
 check("inherited component not evidence",recoveryOrder(inherited).reason==="invalid");
 const requires=Array(1);Object.setPrototypeOf(requires,Object.assign(Object.create(Array.prototype),{0:"keys"}));
 check("inherited dependency not evidence",recoveryOrder([{id:"host",requires},{id:"keys",requires:[]}]).reason==="invalid");
 check("empty recovery graph",JSON.stringify(recoveryOrder([]))===JSON.stringify({ok:true,order:[]}));
 const graph=Object.freeze([{id:"vm",requires:Object.freeze(["keys","host"])},{id:"keys",requires:Object.freeze([])},{id:"host",requires:Object.freeze([])}].map(Object.freeze));
 check("deterministic nonmutating recovery graph",JSON.stringify(recoveryOrder(graph))===JSON.stringify({ok:true,order:["host","keys","vm"]}));

 // A supplied method or accessor must not manufacture independent recovery.
 let calls=0;
 const poisoned=[{id:"vm",requires:["keys"]},{id:"keys",requires:[]}];
 for(const method of ["map","some","filter"])poisoned[method]=()=>{calls++;throw Error("untrusted method")};
 poisoned[0].requires.every=()=>{calls++;return true};
 poisoned[0].requires.some=()=>{calls++;return false};
 check("recovery graph uses own data not methods",JSON.stringify(recoveryOrder(poisoned))===JSON.stringify({ok:true,order:["keys","vm"]})&&calls===0);
 const cyclic=[{id:"a",requires:["b"]},{id:"b",requires:["a"]}];
 cyclic[0].requires.every=()=>true;
 cyclic[1].requires.every=()=>true;
 check("overridden every cannot hide cycle",recoveryOrder(cyclic).reason==="dependency_cycle");
 const accessor=[{id:"a",requires:[]}];
 Object.defineProperty(accessor,0,{get(){calls++;return {id:"a",requires:[]}}});
 check("component accessor refused without invocation",recoveryOrder(accessor).reason==="invalid"&&calls===0);
 const dep=["b"];Object.defineProperty(dep,0,{get(){calls++;return "b"}});
 check("dependency accessor refused without invocation",recoveryOrder([{id:"a",requires:dep},{id:"b",requires:[]}]).reason==="invalid"&&calls===0);
 const entry={requires:[]};Object.defineProperty(entry,"id",{get(){calls++;return "a"}});
 check("record accessor refused without invocation",recoveryOrder([entry]).reason==="invalid"&&calls===0);
 check("inherited record identity refused",recoveryOrder([Object.assign(Object.create({id:"a"}),{requires:[]})]).reason==="invalid");
 return tests;
}

export {evaluateExit,handoverDecision,recoveryOrder,runExitTests};
