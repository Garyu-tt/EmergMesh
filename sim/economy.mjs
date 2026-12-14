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

// A placement evidence record is not a list or callable.
function placementRecord(value){return value!==null&&typeof value==="object"&&!Array.isArray(value)}

// Read each resource dimension once from own data, without invoking accessors.
function resourceEvidence(record,field,keys){
 const d=Object.getOwnPropertyDescriptor(record,field);
 if(!d||!Object.hasOwn(d,"value")||!placementRecord(d.value))return null;
 const values=[];
 for(const k of keys){
  const v=Object.getOwnPropertyDescriptor(d.value,k);
  if(!v||!Object.hasOwn(v,"value")||!Number.isFinite(v.value)||v.value<0)return null;
  values.push(v.value);
 }
 return values;
}

function recommendPlacement(work,candidates,policy){
 if(!placementRecord(work)||!Array.isArray(candidates)||!placementRecord(policy))return {ok:false,reason:"invalid"};
 const latencyLimit=Object.getOwnPropertyDescriptor(policy,"maxLatencyMs");
 if(!latencyLimit||!Object.hasOwn(latencyLimit,"value")||!Number.isFinite(latencyLimit.value)||latencyLimit.value<0)return {ok:false,reason:"invalid"};
 const maxLatencyMs=latencyLimit.value;
 const tenantEvidence=Object.getOwnPropertyDescriptor(work,"tenant");
 if(!tenantEvidence||!Object.hasOwn(tenantEvidence,"value")||typeof tenantEvidence.value!=="string"||!tenantEvidence.value)return {ok:false,reason:"invalid"};
 const tenant=tenantEvidence.value;
 const keys=["ram","cpu","disk","gpu"];
 const minimum=resourceEvidence(work,"minimum",keys);
 if(!minimum)return {ok:false,reason:"invalid_floor"};
 // A placement identity must identify exactly one candidate, including ineligible ones.
 const ids=new Set(), inventory=[];
 for(let i=0;i<candidates.length;i++){
  const slot=Object.getOwnPropertyDescriptor(candidates,String(i));
  if(!slot||!Object.hasOwn(slot,"value"))return {ok:false,reason:"invalid_candidate_identity"};
  const n=slot.value;
  if(!placementRecord(n))return {ok:false,reason:"invalid_candidate_identity"};
  const identity=Object.getOwnPropertyDescriptor(n,"id");
  if(!identity||!Object.hasOwn(identity,"value")||typeof identity.value!=="string"||!identity.value||ids.has(identity.value))return {ok:false,reason:"invalid_candidate_identity"};
  const id=identity.value;
  ids.add(id);inventory.push({id,n});
 }
 const eligible=[];
 for(const candidate of inventory){
  const {n}=candidate;
  const latency=Object.getOwnPropertyDescriptor(n,"latencyMs");
  if(!latency||!Object.hasOwn(latency,"value")||!Number.isFinite(latency.value)||latency.value<0||latency.value>maxLatencyMs)continue;
  if(["ready","fresh","policyVerified","reserveVerified","recoveryVerified","compatible"].every(key=>{const d=Object.getOwnPropertyDescriptor(n,key);return d&&Object.hasOwn(d,"value")&&d.value===true})&&tenantAllowed(n,tenant) ){
   const free=resourceEvidence(n,"free",keys);
   if(free&&free.every((value,i)=>value>=minimum[i]))eligible.push({...candidate,latency:latency.value});
  }
 }
 // Running-session evidence is optional for a new workload, but never inferred from prototypes.
 const running=Object.getOwnPropertyDescriptor(work,"running");
 if((!running&&"running" in Object(work))||(running&&(!Object.hasOwn(running,"value")||typeof running.value!=="boolean")))return {ok:false,reason:"invalid_session"};
 let currentId;
 if(running?.value===true){
  const current=Object.getOwnPropertyDescriptor(work,"current");
  if(!current||!Object.hasOwn(current,"value")||typeof current.value!=="string"||!current.value)return {ok:false,reason:"invalid_session"};
  currentId=current.value;
 }
 if(currentId!==undefined&&eligible.some(n=>n.id===currentId))return {ok:true,node:currentId,reason:"preserve_healthy_session"};
 const known=[];
 for(const candidate of eligible){
  const cost=Object.getOwnPropertyDescriptor(candidate.n,"marginalCents");
  if(cost&&Object.hasOwn(cost,"value")&&money(cost.value))known.push({...candidate,cost:cost.value});
 }
 known.sort((a,b)=>a.cost-b.cost||a.latency-b.latency||(a.id<b.id?-1:a.id>b.id?1:0));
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
 // Currency codes use exactly three ASCII uppercase letters. No normalization or coercion.
 for(const invalid of [undefined,null,false,123,{},["USD"],new String("USD"),Symbol("USD"),"","US","USDD","usd","UsD","USD "," USD","USD\n","USD\r","USD\u2028","U\u0000D","US\u212A","\uFF35SD"]){
  check("malformed ledger currency refused even when empty",ledger([],invalid).reason==="invalid");
  check("malformed ledger currency refused even with matching invoice",ledger([{...e[0],currency:invalid}],invalid).reason==="invalid");
  for(const cents of [null,0,1]){
   check("malformed invoice currency refused",ledger([{...e[0],currency:invalid,cents}],"USD").reason==="invalid_or_duplicate");
  }
 }
 for(const currency of ["AAA","USD","EUR","ZZZ"]){
  const invoice={...e[0],currency,cents:0};
  const exact=ledger([invoice],currency);
  check("exact ASCII currency preserved",exact.ok&&exact.currency===currency&&exact.complete&&exact.knownCents===0);
  check("unknown cost does not relax exact currency equality",ledger([{...invoice,cents:null}],currency==="USD"?"EUR":"USD").reason==="invalid_or_duplicate");
 }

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
 check("missing costs not zero",!ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD").complete);
 check("unknown cost hides margin",economics(ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD"),20000,4).marginCents===null);
 check("average cost and margin",economics(l,20000,4).averageCostCents===3000&&economics(l,20000,4).marginCents===8000);
 check("zero desks no division",economics(l,20000,0).averageCostCents===null);
 // Economics numeric evidence must be exact nonnegative safe integers, not coercible values.
 const malformedNumbers=[undefined,false,true,"0","1",NaN,Infinity,-Infinity,-1,0.5,Number.MAX_SAFE_INTEGER+1,0n,{},[],Symbol("numeric evidence")];
 for(const value of malformedNumbers){
  check("malformed revenue refused",JSON.stringify(economics(l,value,4))==='{"ok":false}');
  check("malformed desk count refused",JSON.stringify(economics(l,20000,value))==='{"ok":false}');
  check("malformed cost total refused",JSON.stringify(economics({...l,knownCents:value},20000,4))==='{"ok":false}');
 }
 check("null desk count is not zero",economics(l,20000,null).ok===false);
 check("null summary cost is not unknown revenue",economics({...l,knownCents:null},20000,4).ok===false);
 const noRevenue=economics(l,null,4);
 check("unknown revenue retains known per-desk costs",noRevenue.ok&&noRevenue.averageCostCents===3000&&noRevenue.marginCents===null&&noRevenue.marginPct===null);
 const noDesks=economics(l,20000,0);
 check("no desks retains known margin",noDesks.ok&&noDesks.averageCostCents===null&&noDesks.marginCents===8000&&noDesks.marginPct===40);
 const zeroRevenue=economics(l,0,4);
 check("zero revenue retains signed loss but no percentage",zeroRevenue.ok&&zeroRevenue.marginCents===-12000&&zeroRevenue.marginPct===null);

 // Compare integer-cent results against exact BigInt arithmetic, including near multiples.
 const maxCents=Number.MAX_SAFE_INTEGER;
 for(const desks of [1,2,3,7,31,1024,65537,2**32,2**52,maxCents]){
  const multiple=Number((BigInt(maxCents)/BigInt(desks))*BigInt(desks));
  const costs=new Set([0,1,maxCents,multiple-1,multiple,multiple+1].filter(money));
  for(const cents of costs){
   const summary={ok:true,knownCents:cents,complete:true};
   const expected=Number((BigInt(cents)+BigInt(desks)-1n)/BigInt(desks));
   // Exercise break-even and adjacent signed margins, plus interior revenue denominators.
   const revenues=new Set([null,0,1,maxCents,cents-1,cents,cents+1,Math.floor(maxCents/2),7,31].filter(v=>v===null||money(v)));
   for(const revenue of revenues){
    const result=economics(summary,revenue,desks);
    check("exact rounded average cents",result.ok&&result.averageCostCents===expected);
    check("exact signed margin cents",result.marginCents===(revenue===null?null:Number(BigInt(revenue)-BigInt(cents))));
    // Integrate the independent signed rational oracle from #663.
    const pct=revenue===null||revenue===0?null:Number(BigInt(revenue)-BigInt(cents))/revenue*100;
    const pctMatches=pct===null?result.marginPct===null:
     Number.isFinite(result.marginPct)&&(pct===0?result.marginPct===0:
     Math.abs(result.marginPct-pct)<=2*Number.EPSILON*Math.abs(pct));
    check("exact signed margin percentage",pctMatches);
   }
   const partial=economics({...summary,complete:false},maxCents,desks);
   check("incomplete costs retain known cents but hide estimates",partial.ok&&partial.knownCostCents===cents&&partial.averageCostCents===null&&partial.marginCents===null&&partial.marginPct===null);
  }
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

 // Unknown invoices occupy their identities even when their cents are absent.
 for(const first of [0,1,null])for(const second of [0,1,null]){
  const entries=[{...e[0],cents:first},{...e[1],id:e[0].id,cents:second}];
  check("duplicate identity refused across cost states and categories",ledger(entries,"USD").reason==="invalid_or_duplicate");
 }
 const mixed=ledger([Object.freeze({...e[0],id:"unknown-a",cents:null}),Object.freeze({...e[0],id:"zero",cents:0}),Object.freeze({...e[1],id:"unknown-b",cents:null}),Object.freeze({...e[1],id:"known",cents:2})],"USD");
 check("unknown IDs retain encounter order",mixed.ok&&mixed.unknown.join(",")==="unknown-a,unknown-b");
 check("unknown costs do not contribute to totals",mixed.knownCents===2&&!mixed.complete&&mixed.totals.compute===0&&mixed.totals.sip===2);
 check("incomplete ledger hides all derived economics",(()=>{const x=economics(mixed,10,1);return x.ok&&x.knownCostCents===2&&x.averageCostCents===null&&x.marginCents===null&&x.marginPct===null})());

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
 Object.defineProperty(changingId,"free",{get(){changingId.id="a";return b.free;}});
 check("resource accessor cannot mutate admitted identity",recommendPlacement(w,[n,changingId],p).node==="a"&&changingId.id==="b");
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

 // Compare integer-cent prices without admitting fractional, non-finite or unsafe values.
 const maxPrice=Number.MAX_SAFE_INTEGER;
 for(const price of [undefined,null,false,true,"0",0.5,-1,NaN,Infinity,-Infinity,maxPrice+1,0n,{},Symbol("price")]){
  const badPrice={...b,marginalCents:price};
  for(const order of [[n,badPrice],[badPrice,n]]){
   const refused=recommendPlacement(w,order,p);
   check("malformed price prevents a new recommendation",!refused.ok&&refused.reason==="cost_unknown"&&refused.eligible.join(",")==="a,b");
   const kept=recommendPlacement({...w,running:true,current:"b"},order,p);
   check("healthy session is not displaced by malformed price",kept.ok&&kept.node==="b"&&kept.reason==="preserve_healthy_session"&&!Object.hasOwn(kept,"requiresExecutionAuthorization"));
  }
  check("ineligible malformed price does not block known placement",recommendPlacement(w,[n,{...badPrice,ready:false}],p).node==="a");
 }
 for(const order of [[{...n,marginalCents:maxPrice},{...b,marginalCents:maxPrice-1}],[{...b,marginalCents:maxPrice-1},{...n,marginalCents:maxPrice}]]){
  const chosen=recommendPlacement(w,order,p);
  check("adjacent maximum safe prices remain distinct",chosen.ok&&chosen.node==="b"&&chosen.requiresExecutionAuthorization===true);
 }
 check("empty inventory still queues",recommendPlacement(w,[],p).reason==="no_safe_capacity");
 // Exact safe-integer boundary: split the largest accepted total at every
 // power of two, then distinguish arithmetic overflow from unknown evidence.
 const limit=Number.MAX_SAFE_INTEGER;
 for(let bit=0;bit<=52;bit++){
  const first=2**bit,second=Number(BigInt(limit)-BigInt(first));
  const a={id:"boundary-a",category:"compute",currency:"USD",cents:first};
  const b={id:"boundary-b",category:"sip",currency:"USD",cents:second};
  const exact=ledger([a,b],"USD");
  check("exact cost boundary "+bit,exact.ok&&exact.complete&&exact.knownCents===limit&&exact.totals.compute===first&&exact.totals.sip===second);
  const overflow=ledger([a,b,{id:"boundary-c",category:"compute",currency:"USD",cents:1}],"USD");
  check("cost overflow rejected "+bit,!overflow.ok&&overflow.reason==="invalid_cost");
  const same=ledger([a,{...b,category:"compute"}],"USD");
  check("exact same-category total "+bit,same.ok&&same.totals.compute===limit);
  const partial=ledger([a,b,{id:"boundary-c",category:"compute",currency:"USD",cents:null}],"USD");
  const summary=economics(partial,limit,1);
  check("unknown cost stays unknown "+bit,partial.ok&&!partial.complete&&partial.knownCents===limit&&partial.unknown.length===1&&partial.unknown[0]==="boundary-c"&&summary.ok&&summary.averageCostCents===null&&summary.marginCents===null&&summary.marginPct===null);
 }

 // Latency evidence must be own numeric data; sorting uses the admitted value.
 for(const kind of ["inherited","missing","accessor","throwing"]){
  let calls=0;const bad={...b};delete bad.latencyMs;
  if(kind==="inherited")Object.setPrototypeOf(bad,{latencyMs:10});
  if(kind==="accessor"||kind==="throwing")Object.defineProperty(bad,"latencyMs",{get(){calls++;if(kind==="throwing")throw Error("latency getter invoked");return 10;}});
  check("invalid candidate latency cannot admit",recommendPlacement(w,[n,bad],p).node==="a");
  check("invalid candidate latency cannot preserve",recommendPlacement({...w,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
  check("candidate latency getter not called",calls===0);
  const policy={};if(kind==="inherited")Object.setPrototypeOf(policy,{maxLatencyMs:60});
  if(kind==="accessor"||kind==="throwing")Object.defineProperty(policy,"maxLatencyMs",{get(){calls++;if(kind==="throwing")throw Error("policy getter invoked");return 60;}});
  check("invalid latency policy refused",recommendPlacement(w,[n,b],policy).reason==="invalid");
  check("policy getter not called",calls===0);
 }
 check("equal cost uses lower admitted latency",recommendPlacement(w,[n,{...b,marginalCents:200,latencyMs:10}],p).node==="b");
 check("zero latency and limit accepted",recommendPlacement(w,[{...b,latencyMs:0}],{maxLatencyMs:0}).node==="b");
 check("latency at inclusive limit accepted",recommendPlacement(w,[{...b,latencyMs:60}],p).node==="b");

 // Reject non-finite, negative and coercible latency evidence in both session modes.
 for(const value of [undefined,null,false,true,"0",-1,NaN,Infinity,-Infinity,0n,{},Symbol("latency")]){
  const bad={...b,latencyMs:value};
  for(const running of [false,true]){
   const request={...w,running,current:"b"};
   const limit=recommendPlacement(request,[n,b],{maxLatencyMs:value});
   check("invalid numeric latency limit refused",!limit.ok&&limit.reason==="invalid");
   const alternate=recommendPlacement(request,[n,bad],p);
   check("invalid numeric latency cannot admit or preserve",alternate.ok&&alternate.node==="a"&&alternate.requiresExecutionAuthorization===true);
   const alone=recommendPlacement(request,[bad],p);
   check("invalid numeric latency alone queues",!alone.ok&&alone.reason==="no_safe_capacity");
  }
 }
 // Inclusive fractional and representable-neighbor bounds; zero and subnormal are valid.
 for(const [limit,above] of [[0,Number.MIN_VALUE],[0.5,0.5+Number.EPSILON/2],[60,60+2**-47]]){
  for(const running of [false,true]){
   const request={...w,running,current:"b"};
   const exact=recommendPlacement(request,[{...b,latencyMs:limit}],{maxLatencyMs:limit});
   check("exact latency boundary admitted",exact.ok&&exact.node==="b"&&exact.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost"));
   const tooSlow=recommendPlacement(request,[{...b,latencyMs:above}],{maxLatencyMs:limit});
   check("next representable latency above bound refused",!tooSlow.ok&&tooSlow.reason==="no_safe_capacity");
  }
 }

 // Readiness and verification flags must be own boolean data.
 for(const key of ["ready","fresh","policyVerified","reserveVerified","recoveryVerified","compatible"]){
  for(const kind of ["inherited","accessor","throwing","missing"]){
   let calls=0;const bad={...b};delete bad[key];
   if(kind==="inherited")Object.setPrototypeOf(bad,{[key]:true});
   if(kind==="accessor"||kind==="throwing")Object.defineProperty(bad,key,{get(){calls++;if(kind==="throwing")throw Error("readiness getter invoked");return true;}});
   check("invalid readiness cannot admit "+key,recommendPlacement(w,[n,bad],p).node==="a");
   check("invalid readiness cannot preserve "+key,recommendPlacement({...w,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
   check("readiness getter not called "+key,calls===0);
  }
 }
 check("frozen readiness data remains eligible",recommendPlacement(w,[Object.freeze({...b})],p).node==="b");

 // Both resource records and every dimension require own numeric data.
 for(const field of ["minimum","free"]){
  for(const key of [null,"ram","cpu","disk","gpu"]){
   for(const kind of ["missing","inherited","getter","throwing"]){
    let calls=0;
    const owner=field==="minimum"?{...w}:{...b};
    if(key!==null)owner[field]={...owner[field]};
    const target=key===null?owner:owner[field],prop=key===null?field:key,value=target[prop];
    delete target[prop];
    if(kind==="inherited")Object.setPrototypeOf(target,{[prop]:value});
    if(kind==="getter"||kind==="throwing")Object.defineProperty(target,prop,{get(){calls++;if(kind==="throwing")throw Error("resource getter invoked");return value;}});
    for(const running of [false,true]){
     const result=field==="minimum"?recommendPlacement(Object.assign(owner,{running,current:"b"}),[b],p):recommendPlacement({...w,running,current:"b"},[owner],p);
     check("malformed resource evidence refused "+field+"/"+key+"/"+kind,result.reason===(field==="minimum"?"invalid_floor":"no_safe_capacity"));
    }
    check("resource getter not called "+field+"/"+key+"/"+kind,calls===0);
   }
  }
 }
 check("frozen resource records accepted",recommendPlacement({...w,minimum:Object.freeze({...w.minimum})},[{...b,free:Object.freeze({...b.free})}],p).node==="b");
 // Numeric resource evidence must be finite, nonnegative and non-coercing.
 for(const key of ["ram","cpu","disk","gpu"]){
  for(const value of [undefined,null,false,true,"0",-1,NaN,Infinity,-Infinity,0n,{},Symbol("resource")]){
   const badFloor={...w,minimum:{...w.minimum,[key]:value}};
   const badFree={...b,free:{...b.free,[key]:value}};
   for(const running of [false,true]){
    const request={...w,running,current:"b"};
    const refused=recommendPlacement({...badFloor,running,current:"b"},[n,b],p);
    check("invalid numeric floor refused "+key,!refused.ok&&refused.reason==="invalid_floor");
    const alternative=recommendPlacement(request,[n,badFree],p);
    check("invalid numeric capacity cannot admit or preserve "+key,alternative.ok&&alternative.node==="a"&&alternative.requiresExecutionAuthorization===true);
    const alone=recommendPlacement(request,[badFree],p);
    check("invalid numeric capacity alone queues "+key,!alone.ok&&alone.reason==="no_safe_capacity");
   }
  }
  const exactFloor={...w,minimum:{...w.minimum,[key]:0.5}};
  const exactFree={...b,free:{...b.free,[key]:0.5}};
  const exact=recommendPlacement(exactFloor,[exactFree],p);
  check("finite fractional capacity at floor is eligible "+key,exact.ok&&exact.node==="b");
  const below=recommendPlacement(exactFloor,[{...exactFree,free:{...exactFree.free,[key]:0.5-Number.EPSILON}}],p);
  check("fractional capacity just below floor queues "+key,!below.ok&&below.reason==="no_safe_capacity");
 }
 // Tie-break by exact UTF-16 code units, independent of input order and locale.
 const tied=["é","e\u0301","a","A","\u0000a","\u{1F600}","z"];
 for(const a of tied)for(const b of tied)if(a!==b){
  const first={...n,id:a},second={...n,id:b},expected=a<b?a:b;
  for(const candidates of [[first,second],[second,first]])
   check("equal cost and latency use exact ordinal identity",recommendPlacement(w,candidates,p).node===expected);
 }
 check("latency still precedes identity",recommendPlacement(w,[{...n,id:"A",latencyMs:21},{...n,id:"z"}],p).node==="z");
 check("cost still precedes identity",recommendPlacement(w,[{...n,id:"A"},{...n,id:"z",marginalCents:199}],p).node==="z");
 // Missing running is a new workload; ambiguous session evidence cannot authorize placement.
 for(const key of ["running","current"]){
  for(const kind of ["inherited","getter","throwing","wrong","empty"]){
   let calls=0;const request={...w,running:true,current:"a"},value=request[key];delete request[key];
   if(kind==="inherited")Object.setPrototypeOf(request,{[key]:value});
   if(kind==="getter"||kind==="throwing")Object.defineProperty(request,key,{get(){calls++;if(kind==="throwing")throw Error("session getter invoked");return value;}});
   if(kind==="wrong")request[key]=1;
   if(kind==="empty")request[key]="";
   const result=recommendPlacement(request,[n,b],p);
   check("malformed session evidence refused "+key+"/"+kind,!result.ok&&result.reason==="invalid_session");
   check("session getter not called "+key+"/"+kind,calls===0);
  }
 }
 check("running workload needs a current identity",recommendPlacement({...w,running:true},[n,b],p).reason==="invalid_session");
 check("new workload still uses cost",recommendPlacement(w,[n,b],p).node==="b");
 check("explicit non-running workload still uses cost",recommendPlacement({...w,running:false,current:"a"},[n,b],p).node==="b");
 // A non-running workload must not interpret stale current identity as session authority.
 for(const running of [undefined,false]){
  for(const kind of ["missing","inherited","getter","throwing","wrong","empty","healthy"]){
   let reads=0;const request={...w};
   if(running!==undefined)request.running=running;
   if(kind==="inherited")Object.setPrototypeOf(request,{current:"a"});
   if(kind==="getter"||kind==="throwing")Object.defineProperty(request,"current",{get(){reads++;if(kind==="throwing")throw Error("irrelevant current getter");return "a";}});
   if(kind==="wrong")request.current=42;
   if(kind==="empty")request.current="";
   if(kind==="healthy")request.current="a";
   const result=recommendPlacement(request,[n,b],p);
   check("non-running ignores stale current "+running+"/"+kind,result.ok&&result.node==="b"&&result.reason==="lowest_known_marginal_cost"&&result.requiresExecutionAuthorization===true);
   check("non-running never reads current accessor "+running+"/"+kind,reads===0);
  }
 }
 check("healthy frozen session stays",recommendPlacement(Object.freeze({...w,running:true,current:"a"}),[n,b],p).reason==="preserve_healthy_session");
 check("absent current candidate allows a new authorized recommendation",recommendPlacement({...w,running:true,current:"absent"},[n,b],p).requiresExecutionAuthorization===true);
 // Unknown cost is a refusal, not a recommendation; report every eligible ID in ordinal order.
 const unknownNodes=[{...n,id:"é",marginalCents:null},{...n,id:"e\u0301"},{...n,id:"A"}];
 const expectedUnknown={ok:false,reason:"cost_unknown",eligible:["A","e\u0301","é"]};
 for(let i=0;i<3;i++)for(let j=0;j<3;j++)if(i!==j){
  const order=[unknownNodes[i],unknownNodes[j],unknownNodes[3-i-j]];
  check("unknown cost report is ordinal for every permutation",JSON.stringify(recommendPlacement(w,order,p))===JSON.stringify(expectedUnknown));
  check("ineligible unknown price does not enter refusal",JSON.stringify(recommendPlacement(w,[...order,{...n,id:"0",ready:false,marginalCents:null}],p))===JSON.stringify(expectedUnknown));
  check("running session preservation precedes unknown cost",recommendPlacement({...w,running:true,current:"A"},order,p).node==="A");
 }
 // Independent category aggregation across invoice permutations, including literal object keys.
 const categories=["__proto__","constructor","toString","compute","unknown-only"];
 const amounts=[Number.MAX_SAFE_INTEGER-6,2,4,0,null,null];
 const invoices=amounts.map((cents,i)=>Object.freeze({id:"perm-"+i,currency:"USD",category:categories[[0,1,0,2,4,3][i]],cents}));
 const permute=(items)=>items.length===0?[[]]:items.flatMap((item,i)=>permute(items.filter((_,j)=>j!==i)).map(rest=>[item,...rest]));
 for(const order of permute(invoices)){
  const expectedTotals=new Map(),expectedUnknown=[];
  let exact=0n;
  for(const invoice of order){
   if(invoice.cents===null){expectedUnknown.push(invoice.id);continue}
   const cents=BigInt(invoice.cents);exact+=cents;
   expectedTotals.set(invoice.category,(expectedTotals.get(invoice.category)??0n)+cents);
  }
  const actual=ledger(Object.freeze(order),"USD");
  check("permuted ledger preserves exact known cost",actual.ok&&actual.currency==="USD"&&actual.knownCents===Number(exact)&&actual.complete===false);
  check("permuted ledger preserves literal category sums",Object.getPrototypeOf(actual.totals)===null&&Object.keys(actual.totals).length===expectedTotals.size&&[...expectedTotals].every(([category,cents])=>Object.hasOwn(actual.totals,category)&&actual.totals[category]===Number(cents)));
  check("permuted ledger reports only unknown invoice identities",JSON.stringify(actual.unknown)===JSON.stringify(expectedUnknown));
  const duplicate={...order[0],cents:order[0].cents===null?0:null};
  check("permuted ledger rejects duplicate across known and unknown",ledger([...order,duplicate],"USD").reason==="invalid_or_duplicate");
  check("permuted ledger rejects overflow",ledger([...order,{id:"overflow",currency:"USD",category:"constructor",cents:1}],"USD").reason==="invalid_cost");
 }

 // Placement evidence must be records rather than arrays or functions with convenient
 // own properties. Ordinary and null-prototype data remain admissible.
 for(const make of [()=>[],()=>function(){ }]){
  for(const running of [false,true]){
   const request={...w,running,current:"b"};
   const badWork=Object.assign(make(),request);
   const badPolicy=Object.assign(make(),p);
   const badCandidate=Object.assign(make(),b);
   check("non-record workload refused",recommendPlacement(badWork,[b],p).reason==="invalid");
   check("non-record policy refused",recommendPlacement(request,[b],badPolicy).reason==="invalid");
   check("non-record candidate identity refused",recommendPlacement(request,[n,badCandidate],p).reason==="invalid_candidate_identity");
   check("non-record minimum refused",recommendPlacement({...request,minimum:Object.assign(make(),w.minimum)},[b],p).reason==="invalid_floor");
   check("non-record free capacity refused",recommendPlacement(request,[{...b,free:Object.assign(make(),b.free)}],p).reason==="no_safe_capacity");
  }
 }
 const frozenRecord=record=>Object.freeze(Object.assign(Object.create(null),record));
 const strictWork=frozenRecord({...w,minimum:frozenRecord(w.minimum)});
 const strictNode=frozenRecord({...b,free:frozenRecord(b.free)});
 const strictPolicy=frozenRecord(p);
 check("null-prototype placement records accepted",recommendPlacement(strictWork,[strictNode],strictPolicy).node==="b");
 check("null-prototype session evidence preserved",recommendPlacement(frozenRecord({...strictWork,running:true,current:"b"}),[strictNode],strictPolicy).reason==="preserve_healthy_session");

 // Primitive inputs must fail closed with the existing reason codes.
 for(const value of [undefined,null,false,true,0,1,NaN,Infinity,0n,1n,"","x",Symbol("record")]){
  check("primitive invoice refused",ledger([value],"USD").reason==="invalid_or_duplicate");
  check("primitive summary refused",economics(value,20000,4).ok===false);
  check("primitive work refused",recommendPlacement(value,[b],p).reason==="invalid");
  check("primitive policy refused",recommendPlacement(w,[b],value).reason==="invalid");
  check("primitive candidate refused",recommendPlacement(w,[n,value],p).reason==="invalid_candidate_identity");
  check("primitive minimum refused",recommendPlacement({...w,minimum:value},[b],p).reason==="invalid_floor");
  check("primitive free refused",recommendPlacement(w,[{...b,free:value}],p).reason==="no_safe_capacity");
 }
 {
 // Literal categories are data keys, not inherited object properties or normalized labels.
 const categoryKeys=["__proto__","constructor","prototype","toString","hasOwnProperty","valueOf","A","a","é","e\u0301","0","01"];
 for(const reverse of [false,true]){
  const categoryEntries=categoryKeys.flatMap((category,i)=>[
   {id:"cat-known-"+i,category,currency:"USD",cents:i+1},
   {id:"cat-zero-"+i,category,currency:"USD",cents:0},
   {id:"cat-unknown-"+i,category,currency:"USD",cents:null}
  ]);
  categoryEntries.push({id:"cat-only-unknown",category:"unknown-only",currency:"USD",cents:null});
  if(reverse)categoryEntries.reverse();
  const result=ledger(categoryEntries,"USD");
  check("literal category totals remain isolated",result.ok&&!result.complete&&result.knownCents===78&&Object.getPrototypeOf(result.totals)===null&&Object.keys(result.totals).length===categoryKeys.length);
  for(const [i,key] of categoryKeys.entries()){
   check("literal category retains exact total",Object.hasOwn(result.totals,key)&&result.totals[key]===i+1);
  }
  check("unknown-only category does not become zero",!Object.hasOwn(result.totals,"unknown-only"));
  check("every unknown invoice retains input order",JSON.stringify(result.unknown)===JSON.stringify(categoryEntries.filter(x=>x.cents===null).map(x=>x.id)));
 }
 }
 {
 // Invoice identity is global, even across categories and known/unknown costs.
 for(const first of [null,0,1])for(const second of [null,0,1]){
  const a={id:"same",category:"compute",currency:"USD",cents:first};
  const b={id:"same",category:"license",currency:"USD",cents:second};
  for(const order of [[a,b],[b,a]]){
   const result=ledger(order,"USD");
   check("duplicate invoice across categories and cost states",!result.ok&&result.reason==="invalid_or_duplicate"&&!Object.hasOwn(result,"totals"));
  }
 }
 // Literal category names, zero cost and unknown-only categories must remain distinct.
 const mixed=[
  {id:"k1",category:"constructor",currency:"USD",cents:Number.MAX_SAFE_INTEGER-1},
  {id:"k2",category:"constructor",currency:"USD",cents:1},
  {id:"zero",category:"toString",currency:"USD",cents:0},
  {id:"u1",category:"__proto__",currency:"USD",cents:null},
  {id:"u2",category:"constructor",currency:"USD",cents:null}
 ];
 function* ledgerOrders(items){
  if(!items.length){yield [];return;}
  for(let i=0;i<items.length;i++)
   for(const rest of ledgerOrders(items.filter((_,j)=>j!==i)))yield [items[i],...rest];
 }
 for(const order of ledgerOrders(mixed)){
  const summary=ledger(order,"USD");
  check("mixed ledger preserves exact known category totals",summary.ok&&summary.knownCents===Number.MAX_SAFE_INTEGER&&summary.totals.constructor===Number.MAX_SAFE_INTEGER&&summary.totals.toString===0&&Object.getPrototypeOf(summary.totals)===null&&Object.keys(summary.totals).length===2);
  check("unknown-only category is not a zero-cost category",!summary.complete&&!Object.hasOwn(summary.totals,"__proto__")&&JSON.stringify(summary.unknown)===JSON.stringify(order.filter(e=>e.cents===null).map(e=>e.id)));
  const derived=economics(summary,Number.MAX_SAFE_INTEGER,1);
  check("mixed ledger cannot authorize complete economics",derived.ok&&derived.knownCostCents===Number.MAX_SAFE_INTEGER&&derived.costComplete===false&&derived.averageCostCents===null&&derived.marginCents===null&&derived.marginPct===null);
 }
 }
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
