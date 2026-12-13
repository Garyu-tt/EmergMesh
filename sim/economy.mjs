function money(v){return Number.isSafeInteger(v)&&v>=0}

function ledger(entries,currency){
 if(!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 for(const e of entries){
 if(!e||!e.id||ids.has(e.id)||!e.category||e.currency!==currency)return {ok:false,reason:"invalid_or_duplicate"};
 ids.add(e.id);if(e.cents===null){unknown.push(e.id);continue}
 if(!money(e.cents)||!Number.isSafeInteger(total+e.cents))return {ok:false,reason:"invalid_cost"};
 total+=e.cents;totals[e.category]=(totals[e.category]||0)+e.cents;
 }
 return {ok:true,currency,knownCents:total,complete:unknown.length===0,unknown,totals};
}

function economics(costs,revenue,activeDesks){
 if(!costs?.ok||!money(costs.knownCents)||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 const complete=costs.complete===true;
 return {ok:true,knownCostCents:costs.knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(costs.knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-costs.knownCents:null,marginPct:complete&&revenue>0?100*(revenue-costs.knownCents)/revenue:null};
}

// Tenant membership is dense own string evidence, not a sparse or inherited list.
function tenantAllowed(candidate,tenant){
 const evidence=Object.getOwnPropertyDescriptor(candidate,"tenants");
 if(!evidence||!Object.hasOwn(evidence,"value"))return false;
 const tenants=evidence.value;
 if(!Array.isArray(tenants))return false;
 let matched=false;
 for(let i=0;i<tenants.length;i++){
  const slot=Object.getOwnPropertyDescriptor(tenants,i);
  if(!slot||!Object.hasOwn(slot,"value"))return false;
  const value=slot.value;
  if(typeof value!=="string"||!value)return false;
  if(value===tenant)matched=true;
 }
 return matched;
}

function recommendPlacement(work,candidates,policy){
 if(!work||!Array.isArray(candidates)||!policy||!Number.isFinite(policy.maxLatencyMs)||policy.maxLatencyMs<0)return {ok:false,reason:"invalid"};
 const tenantEvidence=Object.getOwnPropertyDescriptor(work,"tenant");
 if(!tenantEvidence||!Object.hasOwn(tenantEvidence,"value")||typeof tenantEvidence.value!=="string"||!tenantEvidence.value)return {ok:false,reason:"invalid"};
 const tenant=tenantEvidence.value;
 const keys=["ram","cpu","disk","gpu"];
 // Snapshot the requested resource floor before evaluating any candidates.
 const floorEvidence=Object.getOwnPropertyDescriptor(work,"minimum");
 if(!floorEvidence||!Object.hasOwn(floorEvidence,"value")||!floorEvidence.value||typeof floorEvidence.value!=="object")return {ok:false,reason:"invalid_floor"};
 const minimum=Object.create(null);
 for(const k of keys){
  const field=Object.getOwnPropertyDescriptor(floorEvidence.value,k);
  if(!field||!Object.hasOwn(field,"value")||!Number.isFinite(field.value)||field.value<0)return {ok:false,reason:"invalid_floor"};
  minimum[k]=field.value;
 }
 // A placement identity must identify exactly one candidate, including ineligible ones.
 const ids=new Set(), inventory=[];
 for(let i=0;i<candidates.length;i++){
  const slot=Object.getOwnPropertyDescriptor(candidates,String(i));
  if(!slot||!Object.hasOwn(slot,"value"))return {ok:false,reason:"invalid_candidate_identity"};
  const n=slot.value;
  if(!n)return {ok:false,reason:"invalid_candidate_identity"};
  const identity=Object.getOwnPropertyDescriptor(n,"id");
  if(!identity||!Object.hasOwn(identity,"value")||typeof identity.value!=="string"||!identity.value||ids.has(identity.value))return {ok:false,reason:"invalid_candidate_identity"};
  const id=identity.value;
  ids.add(id);inventory.push({id,n});
 }
 const eligible=inventory.filter(({n})=>n.ready===true&&n.fresh===true&&n.policyVerified===true&&tenantAllowed(n,tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=minimum[k]));
 if(work.running===true&&eligible.some(n=>n.id===work.current))return {ok:true,node:work.current,reason:"preserve_healthy_session"};
 const known=[];
 for(const candidate of eligible){
  const cost=Object.getOwnPropertyDescriptor(candidate.n,"marginalCents");
  if(cost&&Object.hasOwn(cost,"value")&&money(cost.value))known.push({...candidate,cost:cost.value});
 }
 known.sort((a,b)=>a.cost-b.cost||a.n.latencyMs-b.n.latencyMs||a.id.localeCompare(b.id));
 if(!eligible.length)return {ok:false,reason:"no_safe_capacity"};
 if(known.length!==eligible.length)return {ok:false,reason:"cost_unknown",eligible:eligible.map(n=>n.id)};
 return {ok:true,node:known[0].id,reason:"lowest_known_marginal_cost",requiresExecutionAuthorization:true};
}

function runEconomyTests(){
 const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const e=[{id:"1",category:"compute",currency:"USD",cents:10000},{id:"2",category:"sip",currency:"USD",cents:2000}];
 const l=ledger(e,"USD");check("cost ledger includes telephony",l.knownCents===12000&&l.complete);
 check("duplicate invoice blocked",!ledger([...e,e[0]],"USD").ok);
 check("mixed currency blocked",!ledger(e,"EUR").ok);
 check("missing costs not zero",!ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD").complete);
 check("unknown cost hides margin",economics(ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD"),20000,4).marginCents===null);
 check("average cost and margin",economics(l,20000,4).averageCostCents===3000&&economics(l,20000,4).marginCents===8000);
 check("zero desks no division",economics(l,20000,0).averageCostCents===null);
 const w={tenant:"t1",minimum:{ram:4,cpu:2,disk:10,gpu:0}};
 const n={id:"a",ready:true,fresh:true,policyVerified:true,tenants:["t1"],reserveVerified:true,recoveryVerified:true,compatible:true,latencyMs:20,free:{ram:8,cpu:4,disk:20,gpu:0},marginalCents:200},b={...n,id:"b",marginalCents:100},p={maxLatencyMs:60};
 check("lower cost safe node",recommendPlacement(w,[n,b],p).node==="b");
 check("healthy running session preserved",recommendPlacement({...w,running:true,current:"a"},[n,b],p).node==="a");
 check("latency before cost",recommendPlacement(w,[n,{...b,latencyMs:100}],p).node==="a");
 check("reserve before cost",recommendPlacement(w,[n,{...b,reserveVerified:false}],p).node==="a");
 check("tenant before cost",recommendPlacement(w,[n,{...b,tenants:["t2"]}],p).node==="a");
 for(const tenants of ["t10",{includes:()=>true},null,["t1",null],["t10"]]){
  const bad={...b,tenants};
  check("malformed or unrelated tenant evidence cannot admit candidate",recommendPlacement(w,[n,bad],p).node==="a");
  check("malformed or unrelated tenant evidence cannot preserve session",recommendPlacement({...w,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
 }
 const inheritedTenants=[,"t1"];
 Object.setPrototypeOf(inheritedTenants,Object.assign(Object.create(Array.prototype),{0:"t2"}));
 for(const tenants of [[,"t1"],["t1",,],inheritedTenants]){
  const bad={...b,tenants};
  check("incomplete tenant evidence cannot admit candidate",recommendPlacement(w,[n,bad],p).node==="a");
  check("incomplete tenant evidence cannot preserve session",recommendPlacement({...w,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
 }
 let getterCalls=0;
 for(const index of [0,1]){
  const tenants=["t1","t1"];
  Object.defineProperty(tenants,index,{get(){getterCalls++;return "t1";}});
  const bad={...b,tenants};
  check("accessor tenant evidence cannot admit candidate",recommendPlacement(w,[n,bad],p).node==="a");
  check("accessor tenant evidence cannot preserve session",recommendPlacement({...w,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
 }
 check("tenant evidence getter was never invoked",getterCalls===0);
 const throwingTenants=["t1"];
 Object.defineProperty(throwingTenants,0,{get(){throw Error("tenant getter invoked");}});
 check("throwing tenant accessor refused without invocation",recommendPlacement(w,[{...b,tenants:throwingTenants}],p).reason==="no_safe_capacity");
 let propertyGetterCalls=0;
 const inheritedCandidate=Object.assign(Object.create({tenants:["t1"]}),b);
 delete inheritedCandidate.tenants;
 const accessorCandidate={...b};
 Object.defineProperty(accessorCandidate,"tenants",{get(){propertyGetterCalls++;return ["t1"];}});
 const throwingCandidate={...b};
 Object.defineProperty(throwingCandidate,"tenants",{get(){throw Error("candidate tenant getter invoked");}});
 for(const candidate of [inheritedCandidate,accessorCandidate,throwingCandidate]){
  check("non-own-data candidate tenant evidence cannot admit",recommendPlacement(w,[n,candidate],p).node==="a");
  check("non-own-data candidate tenant evidence cannot preserve",recommendPlacement({...w,running:true,current:"b"},[candidate],p).reason==="no_safe_capacity");
 }
 check("candidate tenant getter never invoked",propertyGetterCalls===0);
 const ownCandidate=Object.assign(Object.create({tenants:["t2"]}),b);
 check("own tenant data takes precedence over inherited data",recommendPlacement(w,[n,ownCandidate],p).node==="b");
 let workloadGetterCalls=0;
 const inheritedWork=Object.assign(Object.create({tenant:"t1"}),w);
 delete inheritedWork.tenant;
 const accessorWork={...w};
 Object.defineProperty(accessorWork,"tenant",{get(){workloadGetterCalls++;return "t1";}});
 const throwingWork={...w};
 Object.defineProperty(throwingWork,"tenant",{get(){throw Error("workload tenant getter invoked");}});
 for(const invalidWork of [inheritedWork,accessorWork,throwingWork]){
  for(const running of [false,true]){
   invalidWork.running=running;invalidWork.current="b";
   check("non-own-data workload tenant refused",recommendPlacement(invalidWork,[n,b],p).reason==="invalid");
  }
 }
 check("workload tenant getter never invoked",workloadGetterCalls===0);
 const ownWork=Object.assign(Object.create({tenant:"t2"}),w);
 check("own workload tenant overrides inherited data",recommendPlacement(ownWork,[n,b],p).node==="b");
 check("non-string workload tenant refused",recommendPlacement({...w,tenant:1},[{...n,tenants:[1]}],p).reason==="invalid");
 check("exact tenant list remains eligible",recommendPlacement(w,[{...b,tenants:["t10","t1"]}],p).node==="b");
 check("guaranteed floor before cost",recommendPlacement(w,[n,{...b,free:{...b.free,ram:1}}],p).node==="a");
 check("unknown price not free",recommendPlacement(w,[n,{...b,marginalCents:null}],p).reason==="cost_unknown");
 check("insufficient capacity queues work",recommendPlacement(w,[{...n,ready:false}],p).reason==="no_safe_capacity");
 check("recommendation not execution",recommendPlacement(w,[n],p).requiresExecutionAuthorization);
 for(const bad of [{...b,id:"a"},{...b,id:"a",ready:false},{...b,id:"a",tenants:["t2"]},{...b,id:1},{...b,id:""},{...b,id:{}},null]){
  for(const candidates of [[n,bad],[bad,n]])for(const work of [w,{...w,running:true,current:"a"}]){
   const result=recommendPlacement(work,candidates,p);
   check("ambiguous or malformed placement identity refused",!result.ok&&result.reason==="invalid_candidate_identity");
  }
 }
 check("distinct candidates remain eligible",recommendPlacement(w,[n,b],p).node==="b");
 check("distinct running candidate preserved",recommendPlacement({...w,running:true,current:"a"},[n,b],p).node==="a");
 // Candidate admission and selection must use the same dense own-slot inventory.
 const sparseInventory=[n,,b];
 const inheritedInventory=[n,,b];
 Object.setPrototypeOf(inheritedInventory,Object.assign(Object.create(Array.prototype),{1:{...b,id:"c"}}));
 let inventoryReads=0;
 const accessorInventory=[n,b];
 Object.defineProperty(accessorInventory,1,{get(){inventoryReads++;return b;}});
 for(const invalid of [sparseInventory,inheritedInventory,accessorInventory]){
  for(const work of [w,{...w,running:true,current:"a"}]){
   check("malformed candidate inventory refused",recommendPlacement(work,invalid,p).reason==="invalid_candidate_identity");
  }
 }
 check("candidate array getter not invoked",inventoryReads===0);
 const overriddenInventory=[n,b];
 let inventoryHooks=0;
 overriddenInventory[Symbol.iterator]=function*(){inventoryHooks++;yield n;};
 overriddenInventory.filter=()=>{inventoryHooks++;return [n];};
 check("selection uses actual inventory slots",recommendPlacement(w,overriddenInventory,p).node==="b");
 check("inventory hooks not invoked",inventoryHooks===0);
 check("frozen candidate inventory works",recommendPlacement(w,Object.freeze([n,b]),p).node==="b");

 // A candidate ID is own immutable-at-admission evidence, not a getter.
 let idReads=0;
 const inheritedId=Object.assign(Object.create({id:"b"}),b);
 delete inheritedId.id;
 const accessorId={...b};
 Object.defineProperty(accessorId,"id",{get(){idReads++;return "b";}});
 const throwingId={...b};
 Object.defineProperty(throwingId,"id",{get(){throw Error("candidate ID getter invoked");}});
 for(const bad of [inheritedId,accessorId,throwingId]){
  for(const work of [w,{...w,running:true,current:"b"}]){
   check("non-own-data candidate identity refused",recommendPlacement(work,[n,bad],p).reason==="invalid_candidate_identity");
  }
 }
 check("candidate ID getter never invoked",idReads===0);
 const ownId=Object.assign(Object.create({id:"a"}),b);
 check("own ID overrides inherited ID",recommendPlacement(w,[n,ownId],p).node==="b");
 const changingId={...b};
 Object.defineProperty(changingId,"ready",{get(){changingId.id="a";return true;}});
 check("selection returns admitted ID snapshot",recommendPlacement(w,[n,changingId],p).node==="b");
 let costReads=0;
 const inheritedCost=Object.assign(Object.create({marginalCents:100}),b);
 delete inheritedCost.marginalCents;
 const accessorCost={...b};
 Object.defineProperty(accessorCost,"marginalCents",{get(){costReads++;return 100;}});
 const throwingCost={...b};
 Object.defineProperty(throwingCost,"marginalCents",{get(){throw Error("cost getter invoked");}});
 for(const candidate of [inheritedCost,accessorCost,throwingCost]){
  const result=recommendPlacement(w,[n,candidate],p);
  check("non-own-data marginal cost remains unknown",result.reason==="cost_unknown"&&result.eligible.join(",")==="a,b");
  check("healthy session preserved despite unknown price",recommendPlacement({...w,running:true,current:"b"},[n,candidate],p).node==="b");
 }
 check("cost getter never invoked",costReads===0);
 const ownCost=Object.assign(Object.create({marginalCents:999}),b);
 check("own marginal cost takes precedence",recommendPlacement(w,[n,ownCost],p).node==="b");
 check("zero marginal cost is known",recommendPlacement(w,[n,{...b,marginalCents:0}],p).node==="b");
 let floorReads=0;
 const inheritedFloor=Object.assign(Object.create({minimum:w.minimum}),w);
 delete inheritedFloor.minimum;
 const accessorFloor={...w};
 Object.defineProperty(accessorFloor,"minimum",{get(){floorReads++;return w.minimum;}});
 const throwingFloor={...w};
 Object.defineProperty(throwingFloor,"minimum",{get(){throw Error("floor getter invoked");}});
 for(const invalid of [inheritedFloor,accessorFloor,throwingFloor]){
  check("non-own workload floor refused",recommendPlacement(invalid,[n,b],p).reason==="invalid_floor");
 }
 for(const key of ["ram","cpu","disk","gpu"]){
  const inherited=Object.assign(Object.create({[key]:w.minimum[key]}),w.minimum);
  delete inherited[key];
  const accessor={...w.minimum};
  Object.defineProperty(accessor,key,{get(){floorReads++;return w.minimum[key];}});
  const throwing={...w.minimum};
  Object.defineProperty(throwing,key,{get(){throw Error("floor field getter invoked");}});
  for(const minimum of [inherited,accessor,throwing]){
   check("non-own floor field refused",recommendPlacement({...w,minimum,running:true,current:"b"},[n,b],p).reason==="invalid_floor");
  }
 }
 check("floor getters never invoked",floorReads===0);
 check("frozen own floor accepted",recommendPlacement({...w,minimum:Object.freeze({...w.minimum})},[n,b],p).node==="b");
 const mutableWork={...w,minimum:{...w.minimum}};
 const mutator={...b,free:{...b.free,ram:1}};
 Object.defineProperty(mutator,"ready",{get(){mutableWork.minimum.ram=0;return true;}});
 check("candidate cannot lower captured floor",recommendPlacement(mutableWork,[n,mutator],p).node==="a");
 check("empty inventory still queues",recommendPlacement(w,[],p).reason==="no_safe_capacity");
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
