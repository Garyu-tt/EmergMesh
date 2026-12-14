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
 const remaining=new Map(), dependents=new Map(components.map(c=>[c.id,[]]));
 let layer=[];
 for(const c of components){
  remaining.set(c.id,c.requires.length);
  if(!c.requires.length)layer.push(c.id);
  for(const d of c.requires){
   if(!ids.has(d))return {ok:false,reason:"missing_dependency"};
   dependents.get(d).push(c.id);
  }
 }
 // Preserve sorted breadth layers, not global lexicographic priority.
 const order=[];
 while(layer.length){
  const next=[];
  for(const id of layer.sort()){
   order.push(id);
   for(const dependent of dependents.get(id)){
    const count=remaining.get(dependent)-1;
    remaining.set(dependent,count);
    if(count===0)next.push(dependent);
   }
  }
  layer=next;
 }
 return order.length===components.length?{ok:true,order}:{ok:false,reason:"dependency_cycle"};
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
 for(const kind of ["transparent","trapping","revoked"]){
  let calls=0;
  const trap=()=>{calls++;throw Error("unexpected proxy trap")};
  const wrap=value=>{
   const p=Proxy.revocable(value,kind==="trapping"?{get:trap,getOwnPropertyDescriptor:trap}: {});
   if(kind==="revoked")p.revoke();
   return p.proxy;
  };
  const cases=[["component",wrap(c)],["operators",{...c,operators:wrap(c.operators)}],
   ["operator",{...c,operators:[...c.operators,wrap(op("d"))]}],
   ["dependencies",{...c,dependencies:wrap(c.dependencies)}],
   ["dependency",{...c,dependencies:[...c.dependencies,wrap(c.dependencies[0])]}],
   ["renewals",{...c,renewals:wrap(c.renewals)}],
   ["renewal",{...c,renewals:[...c.renewals,wrap(c.renewals[0])]}]];
  for(const [label,subject] of cases){
   check(kind+" "+label+" refused",!evaluateExit(subject,20).ready&&calls===0);
   check(kind+" "+label+" handover refused",handoverDecision(subject,r,20).reason==="exit_gate"&&calls===0);
  }
  check(kind+" handover request refused",handoverDecision(c,wrap(r),20).reason==="handover_evidence"&&calls===0);
  const graph=[{id:"host",requires:[]},{id:"vm",requires:["host"]}];
  for(const subject of [wrap(graph),[graph[0],wrap(graph[1])],[graph[0],{id:"vm",requires:wrap(["host"])}]]){
   check(kind+" recovery graph refused",recoveryOrder(subject).reason==="invalid"&&calls===0);
  }
 }
 // A newly released lexically earlier node must wait for the next layer.
 const layered=[{id:"z",requires:[]},{id:"a",requires:["z","z"]},{id:"y",requires:[]},{id:"b",requires:["a","y"]}];
 check("recovery layers remain sorted with repeated edges",JSON.stringify(recoveryOrder(layered))===JSON.stringify({ok:true,order:["y","z","a","b"]}));
 check("recovery layers independent of inventory order",JSON.stringify(recoveryOrder(layered.slice().reverse()))===JSON.stringify(recoveryOrder(layered)));
 check("recovery missing edge precedes cycle",recoveryOrder([{id:"a",requires:["a"]},{id:"b",requires:["absent"]}]).reason==="missing_dependency");
 check("recovery disconnected cycle refused",recoveryOrder([{id:"root",requires:[]},{id:"a",requires:["b"]},{id:"b",requires:["a"]}]).reason==="dependency_cycle");
 const chain=Array.from({length:4096},(_,i)=>({id:String(i),requires:i?[String(i-1)]:[]}));
 const chainResult=recoveryOrder(chain.slice().reverse());
 check("deep recovery graph completes in dependency order",chainResult.ok&&chainResult.order.length===chain.length&&chainResult.order.every((id,i)=>id===String(i)));
 // Exhaust 3-node directed multigraphs with 0, 1 or 2 copies of each edge.
 // Independent oracle: scan prerequisite sets at each layer, never use edge counts.
 const graphIds=["z","a","m"];
 const oracle=graph=>{
  const done=new Set(),order=[];
  while(done.size<graph.length){
   const ready=graph.filter(c=>!done.has(c.id)&&c.requires.every(d=>done.has(d))).map(c=>c.id).sort();
   if(!ready.length)return {ok:false,reason:"dependency_cycle"};
   for(const id of ready){done.add(id);order.push(id)}
  }
  return {ok:true,order};
 };
 for(let mask=0;mask<3**9;mask++){
  let digits=mask;
  const graph=graphIds.map(id=>{
   const requires=[];
   for(const dependency of graphIds){
    const copies=digits%3;digits=Math.floor(digits/3);
    for(let i=0;i<copies;i++)requires.push(dependency);
   }
   return Object.freeze({id,requires:Object.freeze(requires)});
  });
  const expected=JSON.stringify(oracle(graph));
  if(JSON.stringify(recoveryOrder(Object.freeze(graph)))!==expected)throw Error("multigraph forward "+mask);
  if(JSON.stringify(recoveryOrder(Object.freeze(graph.slice().reverse())))!==expected)throw Error("multigraph reversed "+mask);
 }
 check("all 19683 multigraphs match independent layer oracle in both inventory orders",true);
 // Error priority is independent of inventory order, including mixed defects.
 // Use prototype-like identifiers to exercise the Map/Set key contract too.
 for(let mask=0;mask<16;mask++){
  const graph=[{id:"__proto__",requires:[]},{id:"constructor",requires:["__proto__"]}];
  if(mask&1)graph.push({id:"cycle",requires:["cycle"]});
  if(mask&2)graph.push({id:"missing",requires:["absent"]});
  if(mask&4)graph.push({id:"constructor",requires:[]});
  if(mask&8)graph.push({id:"invalid",requires:[null]});
  for(const c of graph){Object.freeze(c.requires);Object.freeze(c)}
  const expected=mask?{ok:false,reason:mask&8?"invalid":mask&4?"duplicate":mask&2?"missing_dependency":"dependency_cycle"}:{ok:true,order:["__proto__","constructor"]};
  for(let offset=0;offset<graph.length;offset++){
   const rotated=graph.slice(offset).concat(graph.slice(0,offset));
   for(const input of [rotated,rotated.slice().reverse()]){
    check("recovery mixed defect priority "+mask+":"+offset,JSON.stringify(recoveryOrder(Object.freeze(input)))===JSON.stringify(expected));
   }
  }
 }
 // Even a late malformed record must outrank all structural graph defects,
 // without executing caller hooks. Exercise every insertion point.
 {
  const base=[{id:"root",requires:[]},{id:"root",requires:[]},
   {id:"missing",requires:["absent"]},{id:"cycle",requires:["cycle"]}];
  let calls=0;
  const trap=()=>{calls++;throw Error("mixed graph evidence hook invoked")};
  const accessor=Object.defineProperty({id:"bad"},"requires",{get:trap});
  const arrayAccessor=Object.defineProperty(["root"],0,{get:trap});
  const revoked=Proxy.revocable({id:"bad",requires:[]},{});revoked.revoke();
  const malformed=[accessor,{id:"bad",requires:arrayAccessor},
   new Proxy({id:"bad",requires:[]},{get:trap,getOwnPropertyDescriptor:trap}),
   {id:"bad",requires:new Proxy(["root"],{get:trap,getOwnPropertyDescriptor:trap})},
   revoked.proxy,{id:"bad",requires:Array(1)},Object.create({id:"bad",requires:[]})];
  for(const bad of malformed){
   for(let i=0;i<=base.length;i++){
    const graph=base.slice();graph.splice(i,0,bad);
    for(const input of [graph,graph.slice().reverse()]){
     check("malformed evidence precedes structural defects",JSON.stringify(recoveryOrder(Object.freeze(input)))===JSON.stringify({ok:false,reason:"invalid"})&&calls===0);
    }
   }
  }
  const hidden=Object.create(null);
  Object.defineProperties(hidden,{id:{value:"root"},requires:{value:Object.freeze([])}});
  check("nonenumerable own graph fields remain valid",JSON.stringify(recoveryOrder([Object.freeze(hidden)]))===JSON.stringify({ok:true,order:["root"]}));
 }
 return tests;
}

export {evaluateExit,handoverDecision,recoveryOrder,runExitTests};
