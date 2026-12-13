function money(v){return Number.isSafeInteger(v)&&v>=0}

function ledger(entries,currency){
 if(!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 for(let i=0;i<entries.length;i++){
 const slot=Object.getOwnPropertyDescriptor(entries,String(i));
 if(!slot||!Object.hasOwn(slot,"value")||!slot.value)return {ok:false,reason:"invalid_or_duplicate"};
 const e=slot.value;
 if(typeof e!=="object"||Array.isArray(e))return {ok:false,reason:"invalid_or_duplicate"};
 const id=Object.getOwnPropertyDescriptor(e,"id"),category=Object.getOwnPropertyDescriptor(e,"category"),entryCurrency=Object.getOwnPropertyDescriptor(e,"currency"),cost=Object.getOwnPropertyDescriptor(e,"cents");
 if(!id||!category||!Object.hasOwn(id,"value")||!Object.hasOwn(category,"value")||typeof id.value!=="string"||!id.value||typeof category.value!=="string"||!category.value||ids.has(id.value)||!entryCurrency||!Object.hasOwn(entryCurrency,"value")||entryCurrency.value!==currency)return {ok:false,reason:"invalid_or_duplicate"};
 if(!cost||!Object.hasOwn(cost,"value"))return {ok:false,reason:"invalid_cost"};
 const cents=cost.value;
 ids.add(id.value);if(cents===null){unknown.push(id.value);continue}
 if(!money(cents)||!Number.isSafeInteger(total+cents))return {ok:false,reason:"invalid_cost"};
 total+=cents;totals[category.value]=(totals[category.value]||0)+cents;
 }
 return {ok:true,currency,knownCents:total,complete:unknown.length===0,unknown,totals};
}

function economics(costs,revenue,activeDesks){
 if(!costs||typeof costs!=="object"||Array.isArray(costs)||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 const fields=["ok","knownCents","complete"].map(k=>Object.getOwnPropertyDescriptor(costs,k));
 if(fields.some(d=>!d||!Object.hasOwn(d,"value")))return {ok:false};
 const [ok,knownCents,complete]=fields.map(d=>d.value);
 if(ok!==true||!money(knownCents)||typeof complete!=="boolean")return {ok:false};
 return {ok:true,knownCostCents:knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-knownCents:null,marginPct:complete&&revenue>0?100*(revenue-knownCents)/revenue:null};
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
 if(!keys.every(k=>Number.isFinite(work.minimum?.[k])&&work.minimum[k]>=0))return {ok:false,reason:"invalid_floor"};
 // A placement identity must identify exactly one candidate, including ineligible ones.
 const ids=new Set();
 for(const n of candidates){
  if(!n||typeof n.id!=="string"||!n.id||ids.has(n.id))return {ok:false,reason:"invalid_candidate_identity"};
  ids.add(n.id);
 }
 const eligible=candidates.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&tenantAllowed(n,tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=work.minimum[k]));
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
 // Only own data array slots constitute ledger evidence.
 check("sparse invoice slot refused",ledger(new Array(1),"USD").reason==="invalid_or_duplicate");
 const inheritedSlot=new Array(1);
 Object.setPrototypeOf(inheritedSlot,Object.assign(Object.create(Array.prototype),{0:e[0]}));
 check("inherited invoice slot refused",ledger(inheritedSlot,"USD").reason==="invalid_or_duplicate");
 let slotReads=0;
 const accessorSlot=[e[0]];
 Object.defineProperty(accessorSlot,"0",{get(){slotReads++;return e[0]}});
 check("accessor invoice slot refused",ledger(accessorSlot,"USD").reason==="invalid_or_duplicate");
 check("invoice slot accessor not invoked",slotReads===0);
 const iteratorOverride=[...e];
 let iteratorCalls=0;
 iteratorOverride[Symbol.iterator]=function*(){iteratorCalls++;yield e[0]};
 check("ledger uses actual dense slots",ledger(iteratorOverride,"USD").knownCents===12000);
 check("custom ledger iterator not invoked",iteratorCalls===0);
 check("frozen dense array accepted",ledger(Object.freeze([...e]),"USD").knownCents===12000);
 check("empty ledger remains complete",ledger([],"USD").complete===true);

 check("mixed currency blocked",!ledger(e,"EUR").ok);
 for(const key of ["id","category"]){
  for(const value of [1,true,{},["compute"],Symbol("value"),""]){
   check("non-string or empty accounting label refused",ledger([{...e[0],[key]:value}],"USD").reason==="invalid_or_duplicate");
  }
  const inherited=Object.assign(Object.create({[key]:e[0][key]}),e[0]);delete inherited[key];
  check("inherited accounting label refused",ledger([inherited],"USD").reason==="invalid_or_duplicate");
  let calls=0;const accessor={...e[0]};
  Object.defineProperty(accessor,key,{get(){calls++;return e[0][key];}});
  check("accessor accounting label refused",ledger([accessor],"USD").reason==="invalid_or_duplicate");
  check("accounting label accessor not invoked",calls===0);
 }
 check("object invoice identities cannot bypass deduplication",ledger([{...e[0],id:{}},{...e[0],id:{}}],"USD").reason==="invalid_or_duplicate");
 check("unknown invoice identity is validated",ledger([{...e[0],id:1,cents:null}],"USD").reason==="invalid_or_duplicate");
 const literalCategory=ledger([{...e[0],category:"__proto__"},{...e[1],category:"__proto__"}],"USD");
 check("literal prototype-like category remains a data key",literalCategory.ok&&literalCategory.totals["__proto__"]===12000&&Object.getPrototypeOf(literalCategory.totals)===null);
 check("unknown cost identity stays a string",ledger([{...e[0],cents:null}],"USD").unknown[0]==="1");
 for(const key of ["currency","cents"]){
  const expected=key==="currency"?"invalid_or_duplicate":"invalid_cost";
  const inherited=Object.assign(Object.create({[key]:e[0][key]}),e[0]);delete inherited[key];
  check("inherited cost evidence refused",ledger([inherited],"USD").reason===expected);
  const missing={...e[0]};delete missing[key];
  check("missing cost evidence refused",ledger([missing],"USD").reason===expected);
  for(const throws of [false,true]){
   let calls=0;const accessor={...e[0]};
   Object.defineProperty(accessor,key,{get(){calls++;if(throws)throw Error("unexpected getter");return calls<=3?e[0][key]:NaN;}});
   check("cost evidence accessor refused",ledger([accessor],"USD").reason===expected);
   check("cost evidence accessor not invoked",calls===0);
  }
 }
 check("zero cost remains known",ledger([{...e[0],cents:0}],"USD").knownCents===0);
 check("null cost remains unknown",ledger([{...e[0],cents:null}],"USD").complete===false);
 check("unsafe total refused",ledger([{...e[0],cents:Number.MAX_SAFE_INTEGER},e[1]],"USD").reason==="invalid_cost");
 // The exact safe-integer boundary must hold for totals and category sums.
 const max=Number.MAX_SAFE_INTEGER;
 for(const sameCategory of [false,true]){
  for(const reverse of [false,true]){
   const exact=[{...e[0],cents:max-1},{...e[1],category:sameCategory?e[0].category:e[1].category,cents:1}];
   if(reverse)exact.reverse();
   const boundary=ledger(exact,"USD");
   check("exact safe total accepted",boundary.ok&&boundary.complete&&boundary.knownCents===max);
   check("category sums remain exact",sameCategory?boundary.totals.compute===max:boundary.totals.compute===max-1&&boundary.totals.sip===1);
   check("one cent above safe total refused",ledger([...exact,{...e[0],id:"overflow",cents:1}],"USD").reason==="invalid_cost");
   const zero=ledger([...exact,{...e[0],id:"zero",cents:0}],"USD");
   check("zero added to safe total accepted",zero.ok&&zero.knownCents===max&&zero.complete);
   const missing=ledger([...exact,{...e[0],id:"unknown",cents:null}],"USD");
   check("unknown at safe total does not overflow",missing.ok&&missing.knownCents===max&&!missing.complete&&missing.unknown[0]==="unknown");
   check("unknown at safe total hides margin",economics(missing,max,2).marginCents===null);
   const exactEconomics=economics(boundary,max,2);
   check("safe total economics exact",exactEconomics.ok&&exactEconomics.marginCents===0&&exactEconomics.averageCostCents===4503599627370496);
  }
 }

 // Unknown invoices occupy their identities even when their cents are absent.
 for(const first of [0,1,null])for(const second of [0,1,null]){
  const entries=[{...e[0],cents:first},{...e[1],id:e[0].id,cents:second}];
  check("duplicate identity refused across cost states and categories",ledger(entries,"USD").reason==="invalid_or_duplicate");
 }
 const mixed=ledger([Object.freeze({...e[0],id:"unknown-a",cents:null}),Object.freeze({...e[0],id:"zero",cents:0}),Object.freeze({...e[1],id:"unknown-b",cents:null}),Object.freeze({...e[1],id:"known",cents:2})],"USD");
 check("unknown IDs retain encounter order",mixed.ok&&mixed.unknown.join(",")==="unknown-a,unknown-b");
 check("unknown costs do not contribute to totals",mixed.knownCents===2&&!mixed.complete&&mixed.totals.compute===0&&mixed.totals.sip===2);
 check("incomplete ledger hides all derived economics",(()=>{const x=economics(mixed,10,1);return x.ok&&x.knownCostCents===2&&x.averageCostCents===null&&x.marginCents===null&&x.marginPct===null})());

 check("missing costs not zero",!ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD").complete);
 check("unknown cost hides margin",economics(ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD"),20000,4).marginCents===null);
 check("average cost and margin",economics(l,20000,4).averageCostCents===3000&&economics(l,20000,4).marginCents===8000);
 check("zero desks no division",economics(l,20000,0).averageCostCents===null);
 // Cost completeness, revenue availability and desk count are independent.
 for(const complete of [false,true])for(const revenue of [null,0,2,5,10])for(const desks of [0,1,2,3]){
  const summary=ledger([{...e[0],cents:5},...(!complete?[{...e[1],cents:null}]:[])],"USD");
  const result=economics(summary,revenue,desks);
  check("economics availability matrix retains known cost",result.ok&&result.knownCostCents===5&&result.costComplete===complete);
  check("economics average needs complete costs and desks",result.averageCostCents===(complete&&desks>0?[null,5,3,2][desks]:null));
  check("economics margin needs complete costs and known revenue",result.marginCents===(complete&&revenue!==null?revenue-5:null));
  const expected=complete&&revenue>0?({2:-150,5:0,10:50})[revenue]:null;
  check("economics percentage requires positive revenue",result.marginPct===expected);
 }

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
 const frozen=Object.freeze(Object.assign(Object.create(null),l));
 check("frozen null-prototype summary accepted",economics(frozen,20000,4).marginCents===8000);
 check("explicit incomplete summary hides economics",economics({...l,complete:false},20000,4).marginCents===null);

 // Invoice and summary evidence must be records, not arrays or callables.
 for(const make of [()=>[],()=>function(){ }]){
  const record=Object.assign(make(),e[0]);
  check("non-record invoice refused",ledger([record],"USD").reason==="invalid_or_duplicate");
  const summary=Object.assign(make(),l);
  check("non-record summary refused",economics(summary,20000,4).ok===false);
 }
 const nullRecord=Object.freeze(Object.assign(Object.create(null),e[0]));
 check("null-prototype frozen invoice accepted",ledger([nullRecord],"USD").knownCents===10000);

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
