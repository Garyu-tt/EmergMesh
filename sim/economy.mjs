function money(v){return Number.isSafeInteger(v)&&v>=0}

function ledger(entries,currency){
 if(!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 for(let i=0;i<entries.length;i++){
 const slot=Object.getOwnPropertyDescriptor(entries,String(i));
 if(!slot||!Object.hasOwn(slot,"value")||!slot.value)return {ok:false,reason:"invalid_or_duplicate"};
 const e=slot.value;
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
 if(!costs||typeof costs!=="object"||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 const fields=["ok","knownCents","complete"].map(k=>Object.getOwnPropertyDescriptor(costs,k));
 if(fields.some(d=>!d||!Object.hasOwn(d,"value")))return {ok:false};
 const [ok,knownCents,complete]=fields.map(d=>d.value);
 if(ok!==true||!money(knownCents)||typeof complete!=="boolean")return {ok:false};
 return {ok:true,knownCostCents:knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-knownCents:null,marginPct:complete&&revenue>0?100*(revenue-knownCents)/revenue:null};
}

function recommendPlacement(work,candidates,policy){
 if(!work||!Array.isArray(candidates)||!policy||!Number.isFinite(policy.maxLatencyMs)||policy.maxLatencyMs<0||!work.tenant)return {ok:false,reason:"invalid"};
 const keys=["ram","cpu","disk","gpu"];
 if(!keys.every(k=>Number.isFinite(work.minimum?.[k])&&work.minimum[k]>=0))return {ok:false,reason:"invalid_floor"};
 const eligible=candidates.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&n.tenants?.includes(work.tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=work.minimum[k]));
 if(work.running===true&&eligible.some(n=>n.id===work.current))return {ok:true,node:work.current,reason:"preserve_healthy_session"};
 const known=eligible.filter(n=>money(n.marginalCents)).sort((a,b)=>a.marginalCents-b.marginalCents||a.latencyMs-b.latencyMs||a.id.localeCompare(b.id));
 if(!eligible.length)return {ok:false,reason:"no_safe_capacity"};
 if(known.length!==eligible.length)return {ok:false,reason:"cost_unknown",eligible:eligible.map(n=>n.id)};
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
 const frozen=Object.freeze(Object.assign(Object.create(null),l));
 check("frozen null-prototype summary accepted",economics(frozen,20000,4).marginCents===8000);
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
 // Order must not turn unknown costs into free costs or hide duplicate IDs.
 const invoiceA={id:"perm-a",category:"compute",currency:"USD",cents:limit-1};
 const invoiceB={id:"perm-b",category:"sip",currency:"USD",cents:1};
 const invoiceC={id:"perm-c",category:"compute",currency:"USD",cents:null};
 const invoices=[invoiceA,invoiceB,invoiceC];
 for(const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]){
  const rows=order.map(i=>invoices[i]);
  const partial=ledger(rows,"USD");
  check("permutation preserves exact partial totals "+order,partial.ok&&!partial.complete&&partial.knownCents===limit&&partial.totals.compute===limit-1&&partial.totals.sip===1&&partial.unknown.length===1&&partial.unknown[0]===invoiceC.id);
  for(const entry of rows){
   check("duplicate ID rejected after permutation "+order+" "+entry.id,ledger([...rows,{...entry,cents:entry.cents===null?0:null}],"USD").reason==="invalid_or_duplicate");
  }
 }
 // Compare rounded average against independent integer ceiling arithmetic.
 for(const cost of [0,1,limit-2,limit-1,limit]){
  for(const desks of [1,2,3,7,1024,2**32,limit-1,limit]){
   const summary=economics(ledger([{...invoiceA,cents:cost}],"USD"),null,desks);
   const expected=Number((BigInt(cost)+BigInt(desks)-1n)/BigInt(desks));
   check("exact ceiling average "+cost+"/"+desks,summary.ok&&summary.averageCostCents===expected&&summary.marginCents===null&&summary.marginPct===null);
  }
 }
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
