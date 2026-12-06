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
 if(!Array.isArray(components)||components.some(c=>!c||typeof c.id!=="string"||!c.id||!Array.isArray(c.requires)))return {ok:false,reason:"invalid"};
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
 // Recovery order must depend only on the graph, not collection order.
 const permute=items=>items.length===0?[[]]:items.flatMap((item,i)=>permute(items.filter((_,j)=>i!==j)).map(rest=>[item,...rest]));
 const layers=[{id:"Z",requires:[]},{id:"a",requires:[]},{id:"keys",requires:["Z","a"]},{id:"host",requires:["a"]},{id:"vm",requires:["keys","host"]}];
 const expected=["Z","a","host","keys","vm"];
 for(const [i,arr] of permute(layers).entries()){
  for(const reverse of [false,true]){
   const graph=Object.freeze(arr.map(c=>Object.freeze({...c,requires:Object.freeze(reverse?[...c.requires].reverse():[...c.requires])})));
   const actual=recoveryOrder(graph);
   check("recovery graph permutation "+i+"/"+reverse,actual.ok&&JSON.stringify(actual.order)===JSON.stringify(expected));
  }
 }
 const cycle=[...layers,{id:"vault",requires:["backup"]},{id:"backup",requires:["vault"]}];
 const blocked=recoveryOrder(cycle);
 check("disconnected cycle blocks the entire plan",blocked.ok===false&&blocked.reason==="dependency_cycle"&&!Object.hasOwn(blocked,"order"));
 const missing=recoveryOrder([...layers,{id:"vault",requires:["absent"]}]);
 check("disconnected missing dependency blocks entire plan",missing.ok===false&&missing.reason==="missing_dependency"&&!Object.hasOwn(missing,"order"));
 return tests;
}

export {evaluateExit,handoverDecision,recoveryOrder,runExitTests};
