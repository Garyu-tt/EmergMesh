function money(v){return Number.isSafeInteger(v)&&v>=0}

function ledger(entries,currency){
 if(!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 // Ledger accepts dense arrays of records with own data fields, never inherited values or accessors.
 const ownData=(obj,key)=>{
  const d=Object.getOwnPropertyDescriptor(obj,key);
  return d&&Object.hasOwn(d,"value")?d.value:undefined;
 };
 for(let i=0;i<entries.length;i++){
 const e=ownData(entries,i);
 if(!e||typeof e!=="object"||Array.isArray(e))return {ok:false,reason:"invalid_or_duplicate"};
 const id=ownData(e,"id"),category=ownData(e,"category"),entryCurrency=ownData(e,"currency"),cents=ownData(e,"cents");
 if(typeof id!=="string"||!id||ids.has(id)||typeof category!=="string"||!category||entryCurrency!==currency)return {ok:false,reason:"invalid_or_duplicate"};
 ids.add(id);if(cents===null){unknown.push(id);continue}
 if(!money(cents)||!Number.isSafeInteger(total+cents))return {ok:false,reason:"invalid_cost"};
 total+=cents;totals[category]=(totals[category]||0)+cents;
 }
 return {ok:true,currency,knownCents:total,complete:unknown.length===0,unknown,totals};
}

function economics(costs,revenue,activeDesks){
 if(!costs||typeof costs!=="object"||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 const fields=["ok","knownCents","complete"].map(k=>Object.getOwnPropertyDescriptor(costs,k));
 if(fields.some(d=>!d||!Object.hasOwn(d,"value")))return {ok:false};
 const [ok,knownCents,complete]=fields.map(d=>d.value);
 if(ok!==true||!money(knownCents)||typeof complete!=="boolean")return {ok:false};
 return {ok:true,knownCostCents:knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-knownCents:null,marginPct:complete&&revenue>0?100*(revenue-knownCents)/revenue:null};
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
 const ids=new Set();
 for(const n of candidates){
  if(!n||typeof n.id!=="string"||!n.id||ids.has(n.id))return {ok:false,reason:"invalid_candidate_identity"};
  ids.add(n.id);
 }
 const eligible=candidates.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&tenantAllowed(n.tenants,work.tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=work.minimum[k]));
 if(work.running===true&&eligible.some(n=>n.id===work.current))return {ok:true,node:work.current,reason:"preserve_healthy_session"};
 const known=eligible.filter(n=>money(n.marginalCents)).sort((a,b)=>a.marginalCents-b.marginalCents||a.latencyMs-b.latencyMs||(a.id<b.id?-1:a.id>b.id?1:0));
 if(!eligible.length)return {ok:false,reason:"no_safe_capacity"};
 if(known.length!==eligible.length)return {ok:false,reason:"cost_unknown",eligible:eligible.map(n=>n.id).sort()};
 return {ok:true,node:known[0].id,reason:"lowest_known_marginal_cost",requiresExecutionAuthorization:true};
}

function runEconomyTests(){
 const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const e=[{id:"1",category:"compute",currency:"USD",cents:10000},{id:"2",category:"sip",currency:"USD",cents:2000}];
 const l=ledger(e,"USD");check("cost ledger includes telephony",l.knownCents===12000&&l.complete);
 check("duplicate invoice blocked",!ledger([...e,e[0]],"USD").ok);
 check("mixed currency blocked",!ledger(e,"EUR").ok);
 // Invoice and category identities are exact nonempty strings; never coerce category keys.
 let coercions=0;
 const coercible={toString(){coercions++;return "compute"}};
 for(const value of [0,1,true,false,{},[],["1"],coercible,Symbol("1"),null,undefined,""]){
  for(const key of ["id","category"]){
   const bad={...e[0],[key]:value};
   for(const cents of [1,null]){
    const result=ledger([e[1],{...bad,cents}],"USD");
    check("malformed ledger identity refused",!result.ok&&result.reason==="invalid_or_duplicate");
   }
  }
 }
 check("category conversion never called",coercions===0);
 const exact=ledger([{...e[0],id:"01",category:"__proto__"},{...e[1],id:"1",category:"__proto__"}],"USD");
 check("distinct string IDs and literal category retained",exact.ok&&exact.knownCents===12000&&Object.getPrototypeOf(exact.totals)===null&&exact.totals.__proto__===12000);
 check("unknown invoice identity stays exact",ledger([{...e[0],id:"01",cents:null}],"USD").unknown[0]==="01");
 // Refuse non-data fields without invoking accessors or a custom iterator.
 let reads=0;
 const getter=()=>{reads++;throw Error("ledger getter invoked")};
 for(const key of ["id","category","currency","cents"]){
  const inherited={...e[0]},own={...e[0]};
  delete own[key];
  check("inherited ledger field refused",!ledger([Object.assign(Object.create(inherited),own)],"USD").ok);
  Object.defineProperty(own,key,{get:getter});
  check("ledger accessor refused",!ledger([own],"USD").ok);
 }
 const sparse=[e[0],,e[1]];
 check("sparse ledger refused",!ledger(sparse,"USD").ok);
 const inheritedSlot=[e[0],,e[1]];
 Object.setPrototypeOf(inheritedSlot,Object.assign(Object.create(Array.prototype),{1:{...e[1],id:"3"}}));
 check("inherited ledger slot refused",!ledger(inheritedSlot,"USD").ok);
 const accessorSlot=[e[0]];Object.defineProperty(accessorSlot,"0",{get:getter});
 check("ledger slot accessor refused",!ledger(accessorSlot,"USD").ok);
 const custom=[e[0],e[1]];Object.defineProperty(custom,Symbol.iterator,{get:getter});
 check("ledger ignores custom iterator",ledger(custom,"USD").knownCents===12000);
 const frozen=Object.freeze(e.map(x=>Object.freeze(Object.assign(Object.create(null),x))));
 check("frozen null-prototype records accepted",ledger(frozen,"USD").knownCents===12000);
 check("no ledger getter ran",reads===0);
 check("invalid ledger does not poison retry",ledger(e,"USD").knownCents===12000);
 check("missing costs not zero",!ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD").complete);
 check("unknown cost hides margin",economics(ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD"),20000,4).marginCents===null);
 check("average cost and margin",economics(l,20000,4).averageCostCents===3000&&economics(l,20000,4).marginCents===8000);
 check("zero desks no division",economics(l,20000,0).averageCostCents===null);
 // Summary accepts only explicit own data from the ledger; never read ordinary getters.
 let summaryReads=0;
 for(const key of ["ok","knownCents","complete"]){
  const getter={...l};Object.defineProperty(getter,key,{get(){summaryReads++;return l[key]}});
  check("summary accessor refused",economics(getter,20000,4).ok===false);
  const inherited=Object.assign(Object.create(l),l);delete inherited[key];
  check("summary inherited field refused",economics(inherited,20000,4).ok===false);
  const missing={...l};delete missing[key];
  check("summary missing field refused",economics(missing,20000,4).ok===false);
 }
 for(const value of [1,"true",{},[],null,undefined]){
  check("summary nonboolean success refused",economics({...l,ok:value},20000,4).ok===false);
  check("summary nonboolean completeness refused",economics({...l,complete:value},20000,4).ok===false);
 }
 check("summary never invokes getters",summaryReads===0);
 const frozenSummary=Object.freeze(Object.assign(Object.create(null),l));
 check("frozenSummary null-prototype summary accepted",economics(frozenSummary,20000,4).marginCents===8000);
 check("explicit incomplete summary hides economics",economics({...l,complete:false},20000,4).marginCents===null);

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
 // Unknown cost is a refusal, not a recommendation; report every eligible ID in ordinal order.
 const unknownNodes=[{...n,id:"é",marginalCents:null},{...n,id:"e\u0301"},{...n,id:"A"}];
 const expectedUnknown={ok:false,reason:"cost_unknown",eligible:["A","e\u0301","é"]};
 for(let i=0;i<3;i++)for(let j=0;j<3;j++)if(i!==j){
  const order=[unknownNodes[i],unknownNodes[j],unknownNodes[3-i-j]];
  check("unknown cost report is ordinal for every permutation",JSON.stringify(recommendPlacement(w,order,p))===JSON.stringify(expectedUnknown));
  check("ineligible unknown price does not enter refusal",JSON.stringify(recommendPlacement(w,[...order,{...n,id:"0",ready:false,marginalCents:null}],p))===JSON.stringify(expectedUnknown));
  check("running session preservation precedes unknown cost",recommendPlacement({...w,running:true,current:"A"},order,p).node==="A");
 }
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
