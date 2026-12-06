// Synthetic evidence is exact: truthy strings are not verified facts.
const record=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const nonempty=x=>typeof x==="string"&&x.length>0;
function denseRecords(values,predicate=record){
 if(!Array.isArray(values))return false;
 for(let i=0;i<values.length;i++)if(!Object.hasOwn(values,i)||!predicate(values[i]))return false;
 return true;
}
const verifiedOperator=x=>record(x)&&x.active===true&&x.organizationManaged===true&&x.recoveryVerified===true&&nonempty(x.id)&&nonempty(x.factorDomain);
function operatorInventory(values){
 return denseRecords(values,x=>record(x)&&nonempty(x.id))&&new Set(values.map(x=>x.id)).size===values.length;
}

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
 const operators=operatorInventory(component.operators)?component.operators.filter(verifiedOperator):[];
 check(new Set(operators.map(x=>x.id)).size>=2&&new Set(operators.map(x=>x.factorDomain)).size>=2,"independent_operators");
 check(denseRecords(component.dependencies,x=>record(x)&&x.ownerType==="organization"&&x.recoveryVerified===true),"dependency_recovery");
 check(denseRecords(component.renewals,x=>record(x)&&x.organizationManaged===true&&Number.isFinite(x.expires)&&x.expires>now),"renewals");
 check(Number.isFinite(component.verifiedAt)&&component.verifiedAt<=now&&now-component.verifiedAt<=90*86400,"verification_freshness");
 return {ready:blockers.length===0,blockers};
}

function handoverDecision(component,request,now){
 const status=evaluateExit(component,now);
 if(!status.ready)return {ok:false,reason:"exit_gate",blockers:status.blockers};
 if(!request||request.authorized!==true||request.successorVerified!==true||request.rotationPlanVerified!==true||request.target!==component.id)return {ok:false,reason:"handover_evidence"};
 const successor=component.operators.find(x=>x.id===request.successor&&verifiedOperator(x));
 if(!successor||!nonempty(request.outgoing)||!component.operators.some(x=>x.id===request.outgoing)||request.outgoing===request.successor)return {ok:false,reason:"successor"};
 const after={...component,operators:component.operators.filter(x=>x.id!==request.outgoing)};
 if(!evaluateExit(after,now).ready)return {ok:false,reason:"remaining_recovery_coverage"};
 return {ok:true,action:"eligible_for_reviewed_handover"};
}

function recoveryOrder(components){
 if(!denseRecords(components,c=>record(c)&&nonempty(c.id)&&denseRecords(c.requires,nonempty)))return {ok:false,reason:"invalid"};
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
 // All evidence below is synthetic. Invalid records cannot count toward recovery.
 for(const key of ["active","organizationManaged","recoveryVerified"]){
  for(const value of ["false",1]){
   const bad={...c,operators:[op("a"),{...op("b"),[key]:value}]};
   check("operator requires exact "+key+" "+typeof value,!evaluateExit(bad,20).ready);
  }
 }
 check("duplicate operator identities refuse ambiguity",!evaluateExit({...c,operators:[op("a"),op("b"),{...op("a"),factorDomain:"other"}]},20).ready);
 check("sparse operator inventory refuses readiness",!evaluateExit({...c,operators:[op("a"),,op("b")]},20).ready);
 check("null operator refuses readiness",!evaluateExit({...c,operators:[op("a"),null,op("b")]},20).ready);
 check("sparse dependency evidence refuses readiness",!evaluateExit({...c,dependencies:Array(1)},20).ready);
 check("null dependency refuses readiness",!evaluateExit({...c,dependencies:[null]},20).ready);
 check("sparse renewal evidence refuses readiness",!evaluateExit({...c,renewals:Array(1)},20).ready);
 check("null renewal refuses readiness",!evaluateExit({...c,renewals:[null]},20).ready);
 check("truthy renewal proof is not verified",!evaluateExit({...c,renewals:[{organizationManaged:"false",expires:1000}]},20).ready);
 check("unknown outgoing operator refused",!handoverDecision(c,{...r,outgoing:"absent"},20).ok);
 check("empty outgoing operator refused",!handoverDecision(c,{...r,outgoing:""},20).ok);
 check("unverified successor refused even with other qualified operators",!handoverDecision({...c,operators:[...c.operators,{...op("d"),recoveryVerified:"false"}]},{...r,successor:"d"},20).ok);
 check("sparse component list refused",!recoveryOrder(Array(1)).ok);
 check("sparse dependency list refused",!recoveryOrder([{id:"host",requires:Array(1)}]).ok);
 check("non-string dependency refused",!recoveryOrder([{id:"host",requires:[1]}]).ok);
 check("no mutation of input evidence",JSON.stringify(c.operators)===JSON.stringify([op("a"),op("b"),op("c")]));
 return tests;
}

export {evaluateExit,handoverDecision,recoveryOrder,runExitTests};
