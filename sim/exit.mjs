import {types} from 'node:util';
// Evidence arrays must contain own data elements, not holes or accessors.
// Copy before iteration so caller-provided array methods cannot forge evidence.
function evidenceList(list){
 if(types.isProxy(list)||!Array.isArray(list))return null;
 const result=[];
 for(let i=0;i<list.length;i++){
  const item=Object.getOwnPropertyDescriptor(list,i);
  if(!item||!Object.hasOwn(item,"value"))return null;
  result.push(item.value);
 }
 return result;
}
// Recovery dependencies and renewals must supply own data proof fields.
function proofRecord(x,keys){
 if(!x||typeof x!=="object"||types.isProxy(x)||Array.isArray(x))return null;
 const result={};
 for(const key of keys){
  const field=Object.getOwnPropertyDescriptor(x,key);
  if(!field||!Object.hasOwn(field,"value"))return null;
  result[key]=field.value;
 }
 return result;
}
const named=x=>typeof x==="string"&&x.trim().length>0;
// Operator identity and recovery proofs must be own data, not prototype or getter evidence.
function operatorRecord(x){
 if(!x||typeof x!=="object"||types.isProxy(x)||Array.isArray(x))return null;
 const record={};
 for(const key of ["id","active","organizationManaged","recoveryVerified","factorDomain"]){
  const field=Object.getOwnPropertyDescriptor(x,key);
  if(field&&!Object.hasOwn(field,"value"))return null;
  record[key]=field?.value;
 }
 return named(record.id)?record:null;
}
const eligible=x=>x&&x.active===true&&x.organizationManaged===true&&x.recoveryVerified===true&&named(x.id)&&named(x.factorDomain);

// Snapshot only the fields used by the gate, without reading inherited data or invoking getters.
function componentRecord(x){
 if(!x||typeof x!=="object"||types.isProxy(x)||Array.isArray(x))return null;
 const result=Object.create(null);
 for(const key of ["id","ownerType","nativeAccessVerified","runbookVerified","exportVerified","restoreVerified","exitVerified","escrowVerified","operators","dependencies","renewals","verifiedAt"]){
  const field=Object.getOwnPropertyDescriptor(x,key);
  if(field&&!Object.hasOwn(field,"value"))return null;
  result[key]=field?.value;
 }
 return result;
}

function evaluateExit(component,now){
 component=componentRecord(component);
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
 const rawInventory=evidenceList(component.operators),inventory=rawInventory?.map(operatorRecord)??null;
 // Every declared identity must be unambiguous, including inactive operators.
 const validInventory=inventory!==null&&inventory.every(x=>x!==null&&typeof x==="object"&&!Array.isArray(x)&&named(x.id))&&new Set(inventory.map(x=>x.id)).size===inventory.length;
 check(validInventory,"operator_inventory");
 const operators=validInventory?inventory.filter(eligible):[];
 check(new Set(operators.map(x=>x.id)).size>=2&&new Set(operators.map(x=>x.factorDomain)).size>=2,"independent_operators");
 const dependencies=evidenceList(component.dependencies)?.map(x=>proofRecord(x,["ownerType","recoveryVerified"]))??null;
 const renewals=evidenceList(component.renewals)?.map(x=>proofRecord(x,["organizationManaged","expires"]))??null;
 check(dependencies!==null&&dependencies.every(x=>x&&x.ownerType==="organization"&&x.recoveryVerified===true),"dependency_recovery");
 check(renewals!==null&&renewals.every(x=>x&&x.organizationManaged===true&&Number.isFinite(x.expires)&&x.expires>now),"renewals");
 check(Number.isFinite(component.verifiedAt)&&component.verifiedAt<=now&&now-component.verifiedAt<=90*86400,"verification_freshness");
 return {ready:blockers.length===0,blockers};
}

function handoverDecision(component,request,now){
 component=componentRecord(component);
 const status=evaluateExit(component,now);
 if(!status.ready)return {ok:false,reason:"exit_gate",blockers:status.blockers};
 // Handover assertions must be explicit own data, never inherited or accessor values.
 if(!request||typeof request!=="object"||types.isProxy(request)||Array.isArray(request))return {ok:false,reason:"handover_evidence"};
 const proof={};
 for(const key of ["authorized","successorVerified","rotationPlanVerified","target","outgoing","successor"]){
  const field=Object.getOwnPropertyDescriptor(request,key);
  if(!field||!Object.hasOwn(field,"value"))return {ok:false,reason:"handover_evidence"};
  proof[key]=field.value;
 }
 request=proof;
 if(request.authorized!==true||request.successorVerified!==true||request.rotationPlanVerified!==true||!named(component.id)||request.target!==component.id)return {ok:false,reason:"handover_evidence"};
 const operators=evidenceList(component.operators)?.map(operatorRecord);
 if(!operators||operators.some(x=>!x))return {ok:false,reason:"successor"};
 const successor=operators.find(x=>eligible(x)&&x.id===request.successor);
 if(!successor||!named(request.outgoing)||operators.filter(x=>x?.id===request.outgoing).length!==1||request.outgoing===request.successor)return {ok:false,reason:"successor"};
 const after={...component,operators:operators.filter(x=>!x||x.id!==request.outgoing)};
 if(!evaluateExit(after,now).ready)return {ok:false,reason:"remaining_recovery_coverage"};
 return {ok:true,action:"eligible_for_reviewed_handover"};
}

function recoveryOrder(components){
 const inventory=evidenceList(components);
 if(!inventory)return {ok:false,reason:"invalid"};
 components=[];
 for(const entry of inventory){
  const c=proofRecord(entry,["id","requires"]);
  if(!c||!named(c.id))return {ok:false,reason:"invalid"};
  const requires=evidenceList(c.requires);
  if(!requires||requires.some(d=>!named(d)))return {ok:false,reason:"invalid"};
  components.push({id:c.id,requires});
 }
 const ids=new Set(components.map(c=>c.id));
 if(ids.size!==components.length)return {ok:false,reason:"duplicate"};
 if(components.some(c=>c.requires.some(d=>!ids.has(d))))return {ok:false,reason:"missing_dependency"};
 // Kahn traversal in sorted waves preserves the original layer order.
 // Duplicate dependencies represent one prerequisite, not extra work.
 const remaining=new Map(),dependents=new Map();
 for(const id of ids)dependents.set(id,[]);
 let layer=[];
 for(const c of components){
  const unique=new Set(c.requires);
  remaining.set(c.id,unique.size);
  if(!unique.size)layer.push(c.id);
  for(const d of unique)dependents.get(d).push(c.id);
 }
 const order=[];
 while(layer.length){
  layer.sort();
  const next=[];
  for(const id of layer){
   order.push(id);
   for(const dependent of dependents.get(id)){
    const count=remaining.get(dependent)-1;
    remaining.set(dependent,count);
    if(count===0)next.push(dependent);
   }
  }
  layer=next;
 }
 if(order.length!==components.length)return {ok:false,reason:"dependency_cycle"};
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
 for(const key of ["active","organizationManaged","recoveryVerified"]){
  check("nonboolean operator evidence "+key,!evaluateExit({...c,operators:[op("a"),{...op("b"),[key]:"true"}]},20).ready);
 }
 check("blank factor domain refused",!evaluateExit({...c,operators:[op("a"),{...op("b"),factorDomain:" "}]},20).ready);
 check("null operator not counted",!evaluateExit({...c,operators:[op("a"),null]},20).ready);
 check("sparse operators refused",!evaluateExit({...c,operators:[op("a"),,op("b")]},20).ready);
 check("sparse dependency refused",!evaluateExit({...c,dependencies:Array(1)},20).ready);
 check("null dependency refused",!evaluateExit({...c,dependencies:[null]},20).ready);
 check("sparse renewal refused",!evaluateExit({...c,renewals:Array(1)},20).ready);
 check("null renewal refused",!evaluateExit({...c,renewals:[null]},20).ready);
 check("nonboolean renewal refused",!evaluateExit({...c,renewals:[{organizationManaged:1,expires:1000}]},20).ready);
 check("unknown outgoing operator refused",!handoverDecision(c,{...r,outgoing:"missing"},20).ok);
 check("sparse recovery inventory refused",!recoveryOrder([{id:"host",requires:[]},,]).ok);
 check("sparse recovery dependencies refused",!recoveryOrder([{id:"host",requires:Array(1)}]).ok);
 check("blank recovery id refused",!recoveryOrder([{id:" ",requires:[]}]).ok);
 check("blank dependency id refused",!recoveryOrder([{id:"host",requires:[" "]}]).ok);
 const duplicate={...c,operators:[...c.operators,{...op("a"),factorDomain:"separate"}]};
 const blank={...c,operators:[...c.operators,op(" ")]};
 for(const [name,component,request,ok] of [
  ["known unique outgoing",c,r,true],
  ["duplicate outgoing",duplicate,r,false],
  ["blank outgoing",blank,{...r,outgoing:" "},false],
  ["unknown outgoing",c,{...r,outgoing:"missing"},false],
  ["malformed outgoing",c,{...r,outgoing:7},false]
 ]){
  const before=JSON.stringify([component,request]);
  const decision=handoverDecision(component,request,20);
  check("outgoing identity: "+name,decision.ok===ok&&JSON.stringify([component,request])===before);
 }
 for(const key of ["operators","dependencies","renewals"]){
  const list=c[key].slice();let reads=0;
  Object.defineProperty(list,0,{get(){reads++;throw Error("unexpected read")}});
  check("accessor evidence refused "+key,!evaluateExit({...c,[key]:list},20).ready&&reads===0);
 }
 for(const key of ["dependencies","renewals"]){
  const list=[null];list.every=()=>true;
  check("forged every refused "+key,!evaluateExit({...c,[key]:list},20).ready);
 }
 const forged=[op("a")];forged.filter=()=>[op("a"),op("b")];
 check("forged operator filter refused",!evaluateExit({...c,operators:forged},20).ready);
 const honest=c.operators.slice();honest.find=()=>op("missing");honest.filter=()=>[op("a"),op("b"),op("c")];
 check("forged successor refused",!handoverDecision({...c,operators:honest},{...r,successor:"missing"},20).ok);
 check("valid handover ignores custom methods",handoverDecision({...c,operators:honest},r,20).ok);
 const requires=["missing"];requires.some=()=>false;requires.every=()=>true;
 check("forged dependency methods refused",recoveryOrder([{id:"host",requires}]).reason==="missing_dependency");
 let reads=0;const hidden=["host"];Object.defineProperty(hidden,0,{get(){reads++;throw Error("unexpected read")}});
 check("dependency accessor refused",recoveryOrder([{id:"host",requires:hidden}]).reason==="invalid"&&reads===0);
 const inventory=[{id:"host",requires:[]}];Object.defineProperty(inventory,0,{get(){reads++;throw Error("unexpected read")}});
 check("inventory accessor refused",recoveryOrder(inventory).reason==="invalid"&&reads===0);
 for(const [name,operators] of [
  ["duplicate active identity",[...c.operators,{...op("c"),factorDomain:"other"}]],
  ["duplicate inactive identity",[...c.operators,{...op("c"),active:false}]],
  ["unidentified operator",[...c.operators,{...op("d"),id:" "}]],
  ["null additional operator",[...c.operators,null]],
  ["array operator",[...c.operators,Object.assign([],{id:"d"})]]
 ]){
  const subject={...c,operators},before=JSON.stringify(subject);
  const status=evaluateExit(subject,20);
  check("ambiguous inventory: "+name,!status.ready&&status.blockers.includes("operator_inventory")&&JSON.stringify(subject)===before);
  check("handover rejects ambiguous inventory: "+name,handoverDecision(subject,r,20).reason==="exit_gate"&&JSON.stringify(subject)===before);
 }
 const inactive={...c,operators:[...c.operators,{...op("d"),active:false}]};
 check("unique inactive inventory accepted",evaluateExit(inactive,20).ready&&handoverDecision(inactive,r,20).ok);
 for(const key of ["id","active","organizationManaged","recoveryVerified","factorDomain"]){
  const original=op("b"), inherited=Object.create({[key]:original[key]});
  for(const k of Object.keys(original))if(k!==key)inherited[k]=original[k];
  check("inherited operator proof refused: "+key,!evaluateExit({...c,operators:[op("a"),inherited]},20).ready);
  let reads=0;const accessor=op("b");
  Object.defineProperty(accessor,key,{get(){reads++;throw Error("operator getter invoked")}});
  const subject={...c,operators:[op("a"),accessor,op("c")]};
  check("operator accessor rejected: "+key,!evaluateExit(subject,20).ready&&reads===0);
  check("handover operator accessor rejected: "+key,!handoverDecision(subject,r,20).ok&&reads===0);
 }
 const frozen={...c,operators:c.operators.map(x=>Object.freeze({...x}))};
 check("frozen data records remain usable",evaluateExit(frozen,20).ready&&handoverDecision(frozen,r,20).ok);
 for(const key of Object.keys(r)){
  const inherited=Object.assign(Object.create({[key]:r[key]}),r);
  delete inherited[key];
  check("inherited handover field refused: "+key,handoverDecision(c,inherited,20).reason==="handover_evidence");
  let reads=0;
  const accessor={...r};
  Object.defineProperty(accessor,key,{get(){reads++;throw Error("handover getter invoked")}});
  check("accessor handover field refused: "+key,handoverDecision(c,accessor,20).reason==="handover_evidence"&&reads===0);
  const missing={...r};delete missing[key];
  check("missing handover field refused: "+key,handoverDecision(c,missing,20).reason==="handover_evidence");
 }
 check("frozen handover request accepted",handoverDecision(c,Object.freeze({...r}),20).ok);
 check("null-prototype handover request accepted",handoverDecision(c,Object.assign(Object.create(null),r),20).ok);
 check("array handover request refused",handoverDecision(c,Object.assign([],r),20).reason==="handover_evidence");
 for(const key of Object.keys(c)){
  const inherited=Object.assign(Object.create({[key]:c[key]}),c);
  delete inherited[key];
  if(key!=="id")check("inherited component field refused: "+key,!evaluateExit(inherited,20).ready);
  check("inherited component field blocks handover: "+key,!handoverDecision(inherited,r,20).ok);
  let reads=0;const accessor={...c};
  Object.defineProperty(accessor,key,{get(){reads++;throw Error("component getter invoked")}});
  check("component accessor refused: "+key,!evaluateExit(accessor,20).ready&&reads===0);
  check("handover component accessor refused: "+key,!handoverDecision(accessor,r,20).ok&&reads===0);
 }
 const metadata={...c};let metadataReads=0;
 Object.defineProperty(metadata,"metadata",{enumerable:true,get(){metadataReads++;throw Error("unrelated getter invoked")}});
 check("handover ignores unrelated metadata",handoverDecision(metadata,r,20).ok&&metadataReads===0);
 const hiddenComponent=Object.create(null);
 for(const key of Object.keys(c))Object.defineProperty(hiddenComponent,key,{value:c[key]});
 Object.freeze(hiddenComponent);
 check("frozen nonenumerable component evidence accepted",evaluateExit(hiddenComponent,20).ready&&handoverDecision(hiddenComponent,r,20).ok);
 check("unnamed component cannot authorize handover",!handoverDecision({...c,id:undefined},{...r,target:undefined},20).ok);
 // Own-data proof contract applies to every dependency and renewal, including late records.
 for(const [list,keys,blocker] of [["dependencies",["ownerType","recoveryVerified"],"dependency_recovery"],["renewals",["organizationManaged","expires"],"renewals"]]){
  const original=c[list][0];
  for(const key of keys){
   const inherited=Object.create({[key]:original[key]});
   for(const k of Object.keys(original))if(k!==key)inherited[k]=original[k];
   for(const position of [0,1]){
    let calls=0;
    const getter={...original};
    Object.defineProperty(getter,key,{get(){calls++;throw Error("proof getter invoked")}});
    for(const [kind,bad] of [["inherited",inherited],["accessor",getter],["array",Object.assign([],{...original})]]){
     const items=[{...original},{...original}];items[position]=bad;
     const subject={...c,[list]:items};
     const status=evaluateExit(subject,20);
     check(list+" "+key+" "+position+" "+kind,!status.ready&&status.blockers.includes(blocker)&&calls===0);
     check("handover "+list+" "+key+" "+position+" "+kind,handoverDecision(subject,r,20).reason==="exit_gate"&&calls===0);
    }
   }
  }
  const own=Object.freeze(Object.assign(Object.create(null),original));
  const subject={...c,[list]:[own]};
  check("own frozen "+list,evaluateExit(subject,20).ready&&handoverDecision(subject,r,20).ok);
 }
 for(const key of ["id","requires"]){
  const valid={id:"host",requires:[]};
  const inherited=Object.create({[key]:valid[key]});
  for(const k of Object.keys(valid))if(k!==key)inherited[k]=valid[k];
  check("inherited recovery graph field refused: "+key,recoveryOrder([inherited]).reason==="invalid");
  let reads=0;const accessor={...valid};
  Object.defineProperty(accessor,key,{get(){reads++;throw Error("graph getter invoked")}});
  check("accessor recovery graph field refused: "+key,recoveryOrder([accessor]).reason==="invalid"&&reads===0);
  const missing={...valid};delete missing[key];
  check("missing recovery graph field refused: "+key,recoveryOrder([missing]).reason==="invalid");
 }
 const frozenGraph=Object.freeze([Object.freeze({id:"vm",requires:Object.freeze(["host"])}),Object.freeze(Object.assign(Object.create(null),{id:"host",requires:Object.freeze([])}))]);
 check("frozen and null-prototype own graph records accepted",JSON.stringify(recoveryOrder(frozenGraph))===JSON.stringify({ok:true,order:["host","vm"]}));
 check("array masquerading as graph record rejected",recoveryOrder([Object.assign([],{id:"host",requires:[]})]).reason==="invalid");
 // Reject live, transparent and revoked proxies before any reflection or access.
 const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 const baseline=JSON.stringify([c,r]);
 for(const kind of ["transparent","trapping","revoked"]){
  let calls=0;
  const trap=()=>{calls++;throw Error("unexpected proxy trap")};
  const handler=Object.fromEntries(["get","set","has","ownKeys","getOwnPropertyDescriptor","defineProperty","deleteProperty","getPrototypeOf","setPrototypeOf","isExtensible","preventExtensions"].map(key=>[key,trap]));
  const wrap=value=>{
   const p=Proxy.revocable(value,kind==="trapping"?handler:{});
   if(kind==="revoked")p.revoke();
   return p.proxy;
  };
  const inventoryBlockers=["operator_inventory","independent_operators"];
  const cases=[["component",wrap(c),["invalid_input"]],["operators",{...c,operators:wrap(c.operators)},inventoryBlockers],
   ["operator",{...c,operators:[...c.operators,wrap(op("d"))]},inventoryBlockers],
   ["dependencies",{...c,dependencies:wrap(c.dependencies)},["dependency_recovery"]],
   ["dependency",{...c,dependencies:[...c.dependencies,wrap(c.dependencies[0])]},["dependency_recovery"]],
   ["renewals",{...c,renewals:wrap(c.renewals)},["renewals"]],
   ["renewal",{...c,renewals:[...c.renewals,wrap(c.renewals[0])]},["renewals"]]];
  const clean=()=>same(evaluateExit(c,20),{ready:true,blockers:[]})&&same(handoverDecision(c,r,20),{ok:true,action:"eligible_for_reviewed_handover"})&&JSON.stringify([c,r])===baseline&&calls===0;
  for(const [label,subject,blockers] of cases){
   check(kind+" "+label+" refused",same(evaluateExit(subject,20),{ready:false,blockers})&&calls===0);
   check(kind+" "+label+" handover refused",same(handoverDecision(subject,r,20),{ok:false,reason:"exit_gate",blockers})&&calls===0);
   check(kind+" "+label+" clean retry",clean());
  }
  check(kind+" handover request refused",same(handoverDecision(c,wrap(r),20),{ok:false,reason:"handover_evidence"})&&calls===0);
  check(kind+" handover request clean retry",clean());
  const graph=[{id:"host",requires:[]},{id:"vm",requires:["host"]}];
  const graphBaseline=JSON.stringify(graph);
  for(const subject of [wrap(graph),[graph[0],wrap(graph[1])],[graph[0],{id:"vm",requires:wrap(["host"])}]]){
   check(kind+" recovery graph refused",same(recoveryOrder(subject),{ok:false,reason:"invalid"})&&calls===0);
   check(kind+" recovery graph clean retry",same(recoveryOrder(graph),{ok:true,order:["host","vm"]})&&JSON.stringify(graph)===graphBaseline&&calls===0);
  }
 }
 const waves=[{id:"z",requires:[]},{id:"b",requires:["a","a"]},{id:"a",requires:[]},{id:"aa",requires:["b"]},{id:"m",requires:["z"]}];
 const expectedWaves=["a","z","b","m","aa"];
 for(const graph of [waves,waves.slice().reverse(),[waves[3],waves[1],waves[4],waves[0],waves[2]]]){
  const frozen=Object.freeze(graph.map(x=>Object.freeze({id:x.id,requires:Object.freeze(x.requires.slice())})));
  check("layered recovery order with duplicate edges",JSON.stringify(recoveryOrder(frozen))===JSON.stringify({ok:true,order:expectedWaves}));
 }
 check("empty recovery graph remains valid",JSON.stringify(recoveryOrder([]))===JSON.stringify({ok:true,order:[]}));
 check("self cycle remains blocked",recoveryOrder([{id:"self",requires:["self"]}]).reason==="dependency_cycle");
 check("cycle after an acyclic wave returns no partial order",JSON.stringify(recoveryOrder([{id:"a",requires:[]},{id:"b",requires:["a","c"]},{id:"c",requires:["b"]}]))===JSON.stringify({ok:false,reason:"dependency_cycle"}));
 const chain=Array.from({length:2048},(_,i)=>({id:String(i),requires:i?[String(i-1)]:[]}));
 check("long recovery chain stays ordered",JSON.stringify(recoveryOrder(chain.slice().reverse()))===JSON.stringify({ok:true,order:chain.map(x=>x.id)}));
 const specialGraph=[{id:"__proto__",requires:[]},{id:"constructor",requires:["__proto__","__proto__"]},{id:"toString",requires:["constructor"]}];
 check("opaque dependency identities",same(recoveryOrder(specialGraph),{ok:true,order:["__proto__","constructor","toString"]}));
 check("missing dependency precedes cycle",same(recoveryOrder([{id:"a",requires:["a"]},{id:"b",requires:["absent"]}]),{ok:false,reason:"missing_dependency"}));
 check("duplicate identity precedes missing dependency",same(recoveryOrder([{id:"a",requires:[]},{id:"a",requires:["absent"]}]),{ok:false,reason:"duplicate"}));
 // Exhaustive four-node directed graphs, including self edges.
 // A separate wave-scanning reference pins the original ordering contract.
 const names=["z","a","aa","m"];
 for(let mask=0;mask<65536;mask++){
  const graph=names.map((id,i)=>({id,requires:names.filter((_,j)=>mask&(1<<(i*4+j)))}));
  const pending=new Set(names),done=new Set(),order=[];
  while(pending.size){
   const wave=[...pending].filter(id=>graph.find(x=>x.id===id).requires.every(d=>done.has(d))).sort();
   if(!wave.length)break;
   for(const id of wave){pending.delete(id);done.add(id);order.push(id);}
  }
  const expected=pending.size?{ok:false,reason:"dependency_cycle"}:{ok:true,order};
  const input=Object.freeze(graph.slice().reverse().map(x=>Object.freeze({id:x.id,requires:Object.freeze(x.requires.slice().reverse())})));
  check("exhaustive recovery graph "+mask,JSON.stringify(recoveryOrder(input))===JSON.stringify(expected));
 }
 return tests;
}

export {evaluateExit,handoverDecision,recoveryOrder,runExitTests};
