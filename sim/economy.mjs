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

// A tenant allowlist is dense ordinary string data, not a substring or caller method.
function tenantAllowed(tenants,tenant){
 if(!Array.isArray(tenants))return false;
 let allowed=false;
 for(let i=0;i<tenants.length;i++){
  const entry=Object.getOwnPropertyDescriptor(tenants,String(i));
  if(!entry||!Object.hasOwn(entry,"value")||typeof entry.value!=="string"||!entry.value)return false;
  if(entry.value===tenant)allowed=true;
 }
 return allowed;
}

function recommendPlacement(work,candidates,policy){
 if(!work||!Array.isArray(candidates)||!policy||!Number.isFinite(policy.maxLatencyMs)||policy.maxLatencyMs<0||typeof work.tenant!=="string"||!work.tenant)return {ok:false,reason:"invalid"};
 const keys=["ram","cpu","disk","gpu"];
 if(!keys.every(k=>Number.isFinite(work.minimum?.[k])&&work.minimum[k]>=0))return {ok:false,reason:"invalid_floor"};
 // A placement identity must identify exactly one candidate, including ineligible ones.
 const ids=new Set(), inventory=[];
 for(let i=0;i<candidates.length;i++){
  const entry=Object.getOwnPropertyDescriptor(candidates,String(i));
  if(!entry||!Object.hasOwn(entry,"value"))return {ok:false,reason:"invalid_candidate_identity"};
  const n=entry.value;
  if(!n||typeof n.id!=="string"||!n.id||ids.has(n.id))return {ok:false,reason:"invalid_candidate_identity"};
  ids.add(n.id);inventory.push(n);
 }
 const eligible=inventory.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&tenantAllowed(n.tenants,work.tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=work.minimum[k]));
 if(work.running===true&&eligible.some(n=>n.id===work.current))return {ok:true,node:work.current,reason:"preserve_healthy_session"};
 const known=eligible.filter(n=>money(n.marginalCents)).sort((a,b)=>a.marginalCents-b.marginalCents||a.latencyMs-b.latencyMs||(a.id<b.id?-1:a.id>b.id?1:0));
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
 check("guaranteed floor before cost",recommendPlacement(w,[n,{...b,free:{...b.free,ram:1}}],p).node==="a");
 check("unknown price not free",recommendPlacement(w,[n,{...b,marginalCents:null}],p).reason==="cost_unknown");
 check("insufficient capacity queues work",recommendPlacement(w,[{...n,ready:false}],p).reason==="no_safe_capacity");
 check("recommendation not execution",recommendPlacement(w,[n],p).requiresExecutionAuthorization);
 let getterCalls=0, methodCalls=0;
 const accessor=["t1"];Object.defineProperty(accessor,0,{get(){getterCalls++;return "t1"}});
 const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:"t1"}));
 const overridden=["t2"];overridden.includes=()=>{methodCalls++;return true};
 for(const [label,tenants] of [["substring","not-t1"],["object",{includes:()=>true}],["null",null],["hole",Array(1)],["inherited",inherited],["accessor",accessor],["override",overridden],["mixed",["t1",42]],["empty entry",["t1",""]]]){
  const bad={...b,tenants};
  check("tenant list refuses "+label,recommendPlacement(w,[bad],p).reason==="no_safe_capacity");
  check("tenant fallback "+label,recommendPlacement(w,[n,bad],p).node==="a");
  check("running session cannot bypass tenant "+label,recommendPlacement({...w,running:true,current:"b"},[n,bad],p).node==="a");
 }
 check("no tenant getter or includes calls",getterCalls===0&&methodCalls===0);
 check("frozen exact tenant list accepted",recommendPlacement(w,[{...b,tenants:Object.freeze(["t2","t1"])}],p).node==="b");
 for(const tenant of [1,true,{},["t1"],""])
  check("invalid workload tenant rejected",recommendPlacement({...w,tenant},[n],p).reason==="invalid");
 for(const bad of [{...b,id:"a"},{...b,id:"a",ready:false},{...b,id:"a",tenants:["t2"]},{...b,id:1},{...b,id:""},{...b,id:{}},null]){
  for(const candidates of [[n,bad],[bad,n]])for(const work of [w,{...w,running:true,current:"a"}]){
   const result=recommendPlacement(work,candidates,p);
   check("ambiguous or malformed placement identity refused",!result.ok&&result.reason==="invalid_candidate_identity");
  }
 }
 check("distinct candidates remain eligible",recommendPlacement(w,[n,b],p).node==="b");
 check("distinct running candidate preserved",recommendPlacement({...w,running:true,current:"a"},[n,b],p).node==="a");
 check("empty inventory still queues",recommendPlacement(w,[],p).reason==="no_safe_capacity");
 // Tie-break by exact UTF-16 code units, independent of input order and locale.
 const tied=["é","e\u0301","a","A","\u0000a","\u{1F600}","z"];
 for(const a of tied)for(const b of tied)if(a!==b){
  const first={...n,id:a},second={...n,id:b},expected=a<b?a:b;
  for(const candidates of [[first,second],[second,first]])
   check("equal cost and latency use exact ordinal identity",recommendPlacement(w,candidates,p).node===expected);
 }
 check("latency still precedes identity",recommendPlacement(w,[{...n,id:"A",latencyMs:21},{...n,id:"z"}],p).node==="z");
 check("cost still precedes identity",recommendPlacement(w,[{...n,id:"A"},{...n,id:"z",marginalCents:199}],p).node==="z");
 // Validate and rank the same dense inventory, without caller array methods.
 let inventoryCalls=0;
 const forged=[{...b,tenants:["t2"]}];
 forged.filter=()=>{inventoryCalls++;return [b]};
 forged[Symbol.iterator]=function*(){inventoryCalls++;yield b};
 check("custom inventory methods cannot introduce eligible nodes",recommendPlacement(w,forged,p).reason==="no_safe_capacity");
 check("custom inventory methods cannot preserve foreign session",recommendPlacement({...w,running:true,current:"b"},forged,p).reason==="no_safe_capacity");
 const hidden=[n,b];Object.defineProperty(hidden,1,{get(){inventoryCalls++;return b}});
 const inheritedInventory=[n];inheritedInventory.length=2;Object.setPrototypeOf(inheritedInventory,Object.assign(Object.create(Array.prototype),{1:b}));
 for(const inventory of [hidden,inheritedInventory,[n,,b]]){
  for(const work of [w,{...w,running:true,current:"a"}])
   check("non-data inventory refused before ranking",recommendPlacement(work,inventory,p).reason==="invalid_candidate_identity");
 }
 check("no caller inventory methods or getter executed",inventoryCalls===0);
 const frozenInventory=Object.freeze([n,b]);
 check("frozen dense inventory still eligible",recommendPlacement(w,frozenInventory,p).node==="b");
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
