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

// Read each resource dimension once from own data, without invoking accessors.
function resourceEvidence(record,field,keys){
 const d=Object.getOwnPropertyDescriptor(record,field);
 if(!d||!Object.hasOwn(d,"value")||!d.value||typeof d.value!=="object"||Array.isArray(d.value))return null;
 const values=[];
 for(const k of keys){
  const v=Object.getOwnPropertyDescriptor(d.value,k);
  if(!v||!Object.hasOwn(v,"value")||!Number.isFinite(v.value)||v.value<0)return null;
  values.push(v.value);
 }
 return values;
}

function recommendPlacement(work,candidates,policy){
 if(!work||typeof work!=="object"||Array.isArray(work)||!Array.isArray(candidates)||!policy||typeof policy!=="object"||Array.isArray(policy))return {ok:false,reason:"invalid"};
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
  if(!n||typeof n!=="object"||Array.isArray(n))return {ok:false,reason:"invalid_candidate_identity"};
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
 // Only the minimum is needed when all eligible prices are known.
 if(!eligible.length)return {ok:false,reason:"no_safe_capacity"};
 let best=null,allKnown=true;
 for(const candidate of eligible){
  const cost=Object.getOwnPropertyDescriptor(candidate.n,"marginalCents");
  if(!cost||!Object.hasOwn(cost,"value")||!money(cost.value)){allKnown=false;continue}
  const ranked={id:candidate.id,latency:candidate.latency,cost:cost.value};
  if(!best||(ranked.cost-best.cost||ranked.latency-best.latency||
   (ranked.id<best.id?-1:ranked.id>best.id?1:0))<0)best=ranked;
 }
 if(!allKnown)return {ok:false,reason:"cost_unknown",eligible:eligible.map(n=>n.id).sort()};
 return {ok:true,node:best.id,reason:"lowest_known_marginal_cost",requiresExecutionAuthorization:true};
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

 // Currency is an exact three-letter ASCII code, including for empty or unknown ledgers.
 let currencyCoercions=0;
 const hostileCurrency={toString(){currencyCoercions++;throw Error("currency coercion")},valueOf(){currencyCoercions++;throw Error("currency coercion")}};
 for(const code of [undefined,null,0,true,Symbol("USD"),["USD"],new String("USD"),hostileCurrency,"","US","USDD","usd","Usd"," USD","USD ","USD\n","USD\r","USD\u0000","UЅD","１２３"]){
  check("invalid currency rejected even for empty ledger",ledger([],code).reason==="invalid");
  check("invalid currency rejected even for unknown cost",ledger([{...e[0],currency:code,cents:null}],code).reason==="invalid");
 }
 check("currency validation never coerces objects",currencyCoercions===0);
 for(const code of ["USD","EUR","JPY","ZZZ"]){
  const empty=ledger([],code);
  check("syntactically valid currency accepted for empty ledger",empty.ok&&empty.currency===code&&empty.complete&&empty.knownCents===0);
  const rows=[{...e[0],currency:code,cents:0},{...e[1],currency:code,cents:null}];
  const partial=ledger(rows,code);
  check("valid currency retains unknown cost",partial.ok&&partial.currency===code&&!partial.complete&&partial.knownCents===0&&partial.unknown.join(",")==="2");
  for(const cost of [0,null]){
   const mixed=ledger([rows[0],{...rows[1],currency:code==="USD"?"EUR":"USD",cents:cost}],code);
   check("mixed currency rejected for zero and unknown cost",!mixed.ok&&mixed.reason==="invalid_or_duplicate");
  }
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
 // Aggregate overflow must fail even when every individual invoice is valid.
 for(const tail of [0,1,2,7,1024,Number.MAX_SAFE_INTEGER]){
  const head=Number.MAX_SAFE_INTEGER-tail;
  for(const same of [false,true]){
   const first={...e[0],cents:head},second={...e[1],category:same?first.category:e[1].category,cents:tail};
   for(const order of [[first,second],[second,first]]){
    const exact=ledger(order,"USD");
    check("safe aggregate boundary accepted",exact.ok&&exact.complete&&exact.knownCents===Number.MAX_SAFE_INTEGER);
    check("category totals retain exact cents",same?exact.totals[first.category]===Number.MAX_SAFE_INTEGER:exact.totals[first.category]===head&&exact.totals[second.category]===tail);
    const extra={id:"overflow",category:"extra",currency:"USD",cents:1};
    check("unsafe aggregate boundary refused",ledger([...order,extra],"USD").reason==="invalid_cost");
    const unknown={...extra,cents:null};
    const partial=ledger([...order,unknown],"USD");
    check("unknown invoice at safe boundary stays incomplete",partial.ok&&!partial.complete&&partial.knownCents===Number.MAX_SAFE_INTEGER&&partial.unknown.length===1&&partial.unknown[0]==="overflow");
   }
  }
 }
 check("missing costs not zero",!ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD").complete);
 check("unknown cost hides margin",economics(ledger([...e,{id:"3",category:"license",currency:"USD",cents:null}],"USD"),20000,4).marginCents===null);
 check("average cost and margin",economics(l,20000,4).averageCostCents===3000&&economics(l,20000,4).marginCents===8000);
 check("zero desks no division",economics(l,20000,0).averageCostCents===null);
 // All monetary and count fields use safe integer evidence without coercion.
 let moneyCoercions=0;
 const hostileMoney={valueOf(){moneyCoercions++;throw Error("money coercion")},toString(){moneyCoercions++;throw Error("money coercion")}};
 for(const value of [undefined,false,true,"0",-1,0.5,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER+1,0n,Symbol("cents"),[],new Number(0),hostileMoney]){
  check("invalid invoice cents refused",ledger([{...e[0],cents:value}],"USD").reason==="invalid_cost");
  for(const complete of [false,true]){
   check("invalid summary cents refused",economics({...l,complete,knownCents:value},20000,4).ok===false);
   check("invalid revenue refused",economics({...l,complete},value,4).ok===false);
   check("invalid desk count refused",economics({...l,complete},20000,value).ok===false);
  }
 }
 check("money/count validation does not coerce",moneyCoercions===0);
 check("null invoice remains unknown",ledger([{...e[0],cents:null}],"USD").complete===false);
 check("null summary cents refused",economics({...l,knownCents:null},20000,4).ok===false);
 const unknownRevenue=economics(l,null,4);
 check("null revenue hides margin but not average",unknownRevenue.ok&&unknownRevenue.marginCents===null&&unknownRevenue.marginPct===null&&unknownRevenue.averageCostCents===3000);
 check("null desk count refused",economics(l,20000,null).ok===false);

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


 // Independent summaries must not share mutable output state or mutate frozen evidence.
 const pureRows=Object.freeze([
  Object.freeze({id:"u",category:"compute",currency:"USD",cents:null}),
  Object.freeze({id:"z",category:"compute",currency:"USD",cents:0}),
  Object.freeze({id:"v",category:"sip",currency:"USD",cents:42})
 ]);
 const beforeRows=JSON.stringify(pureRows);
 const firstSummary=ledger(pureRows,"USD"),secondSummary=ledger(pureRows,"USD");
 check("independent ledgers do not alias output",firstSummary!==secondSummary&&firstSummary.unknown!==secondSummary.unknown&&firstSummary.totals!==secondSummary.totals);
 firstSummary.unknown.push("external");firstSummary.totals.sip=999;
 check("ledger output mutation cannot corrupt another result",secondSummary.knownCents===42&&secondSummary.unknown.join(",")==="u"&&secondSummary.totals.sip===42);
 const thirdSummary=ledger(pureRows,"USD");
 check("repeated ledger uses original evidence",thirdSummary.knownCents===42&&thirdSummary.unknown.join(",")==="u"&&thirdSummary.totals.sip===42&&JSON.stringify(pureRows)===beforeRows);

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

 // Ranking may not reorder or modify caller-owned evidence, even when frozen.
 const frozenWork=Object.freeze({...w,minimum:Object.freeze({...w.minimum})});
 const frozenPolicy=Object.freeze({...p});
 const frozenNode=x=>Object.freeze({...x,free:Object.freeze({...x.free}),tenants:Object.freeze([...x.tenants])});
 const frozenInventory=Object.freeze([frozenNode(n),frozenNode(b)]);
 const beforeInventory=JSON.stringify(frozenInventory);
 const frozenResult=recommendPlacement(frozenWork,frozenInventory,frozenPolicy);
 check("frozen placement evidence admits cheapest candidate",frozenResult.ok&&frozenResult.node==="b"&&frozenResult.requiresExecutionAuthorization===true);
 frozenResult.node="external";
 check("placement repeat cannot reuse mutated result",recommendPlacement(frozenWork,frozenInventory,frozenPolicy).node==="b");
 check("placement never reorders or changes input evidence",JSON.stringify(frozenInventory)===beforeInventory&&frozenInventory[0].id==="a"&&frozenInventory[1].id==="b");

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

 // Admission requires literal true, not merely a truthy own data value.
 let readinessCoercions=0;
 const hostileFlag={valueOf(){readinessCoercions++;throw Error("flag coercion")},toString(){readinessCoercions++;throw Error("flag coercion")}};
 for(const key of ["ready","fresh","policyVerified","reserveVerified","recoveryVerified","compatible"]){
  for(const value of [undefined,null,false,0,1,-1,"true","false",[],{},new Boolean(true),1n,Symbol("flag"),hostileFlag]){
   const bad={...b,[key]:value};
   for(const running of [false,true]){
    const request={...w,running,current:"b"};
    const alone=recommendPlacement(request,[bad],p);
    check("non-true flag cannot admit or preserve "+key,!alone.ok&&alone.reason==="no_safe_capacity");
    const fallback=recommendPlacement(request,[bad,n],p);
    check("non-true flag fallback requires authorization "+key,fallback.ok&&fallback.node==="a"&&fallback.reason==="lowest_known_marginal_cost"&&fallback.requiresExecutionAuthorization===true);
   }
  }
 }
 check("readiness never coerces values",readinessCoercions===0);
 check("frozen readiness data remains eligible",recommendPlacement(w,[Object.freeze({...b})],p).node==="b");

 // Resource evidence is a record, not an array with named properties.
 for(const running of [false,true]){
  const request={...w,running,current:"b"};
  const arrayFloor=Object.assign([],w.minimum);
  const arrayFree=Object.assign([],b.free);
  check("array resource floor refused",recommendPlacement({...request,minimum:arrayFloor},[b],p).reason==="invalid_floor");
  check("array capacity cannot admit or preserve",recommendPlacement(request,[{...b,free:arrayFree}],p).reason==="no_safe_capacity");
  const fallback=recommendPlacement(request,[n,{...b,free:arrayFree}],p);
  check("array capacity fallback requires authorization",fallback.ok&&fallback.node==="a"&&fallback.requiresExecutionAuthorization===true);
  const control=recommendPlacement({...request,minimum:Object.freeze(Object.assign(Object.create(null),w.minimum))},[{...b,free:Object.freeze(Object.assign(Object.create(null),b.free))}],p);
  check("null-prototype resource evidence remains valid",control.ok&&control.node==="b");
 }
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
 // Exercise exact adjacent floating-point resource boundaries, including subnormals.
 const bits=new DataView(new ArrayBuffer(8));
 const adjacent=(value,step)=>{
  bits.setFloat64(0,value);
  bits.setBigUint64(0,bits.getBigUint64(0)+step);
  return bits.getFloat64(0);
 };
 for(const key of ["ram","cpu","disk","gpu"]){
  for(const floor of [Number.MIN_VALUE,0.5,1,Number.MAX_VALUE]){
   for(const running of [false,true]){
    const request={...w,minimum:{...w.minimum,[key]:floor},running,current:"b"};
    const at={...b,free:{...b.free,[key]:floor}};
    const accepted=recommendPlacement(request,[at],p);
    check("exact resource floor is inclusive "+key,accepted.ok&&accepted.node==="b"&&(running?accepted.reason==="preserve_healthy_session":accepted.requiresExecutionAuthorization===true));
    const below={...at,free:{...at.free,[key]:adjacent(floor,-1n)}};
    const refused=recommendPlacement(request,[below],p);
    check("immediately preceding capacity cannot admit or preserve "+key,!refused.ok&&refused.reason==="no_safe_capacity");
    if(floor!==Number.MAX_VALUE){
     const above={...at,free:{...at.free,[key]:adjacent(floor,1n)}};
     check("immediately following capacity accepted "+key,recommendPlacement(request,[above],p).node==="b");
    }
   }
  }
  for(const floor of [0,-0]){
   const request={...w,minimum:{...w.minimum,[key]:floor}};
   for(const capacity of [0,-0,Number.MIN_VALUE])
    check("zero resource floor admits nonnegative capacity "+key,recommendPlacement(request,[{...b,free:{...b.free,[key]:capacity}}],p).node==="b");
   check("zero resource floor rejects negative subnormal "+key,recommendPlacement(request,[{...b,free:{...b.free,[key]:-Number.MIN_VALUE}}],p).reason==="no_safe_capacity");
  }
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
 // Placement envelopes must be records, not arrays or callable objects with named properties.
 for(const make of [()=>[],()=>function(){}]){
  const malformedWork=Object.assign(make(),w);
  const malformedPolicy=Object.assign(make(),p);
  const malformedCandidate=Object.assign(make(),b);
  for(const running of [false,true]){
   const request={...w,running,current:"b"};
   const badRequest=Object.assign(make(),malformedWork,{running,current:"b"});
   check("non-record workload refused",recommendPlacement(badRequest,[n,b],p).reason==="invalid");
   check("non-record placement policy refused",recommendPlacement(request,[n,b],malformedPolicy).reason==="invalid");
   check("non-record candidate cannot admit or preserve",recommendPlacement(request,[n,malformedCandidate],p).reason==="invalid_candidate_identity");
  }
 }
 const nullRecordPlacement=x=>Object.freeze(Object.assign(Object.create(null),x));
 check("null-prototype placement records accepted",recommendPlacement(nullRecordPlacement(w),[nullRecordPlacement(b)],nullRecordPlacement(p)).node==="b");
 check("null-prototype running placement records accepted",recommendPlacement(nullRecordPlacement({...w,running:true,current:"b"}),[nullRecordPlacement(b)],nullRecordPlacement(p)).reason==="preserve_healthy_session");
 // Exercise all three ranking keys together at representable boundaries.
 for(const cost of [0,Number.MAX_SAFE_INTEGER-1]){
  for(const [fast,slow] of [[0,Number.MIN_VALUE],[0.5,0.5+Number.EPSILON/2],[60,60+2**-47]]){
   const four=[
    {...n,id:"B",marginalCents:cost,latencyMs:fast},
    {...n,id:"b",marginalCents:cost,latencyMs:fast},
    {...n,id:"A",marginalCents:cost,latencyMs:slow},
    {...n,id:"0",marginalCents:cost+1,latencyMs:0}
   ].map(Object.freeze);
   for(let i=0;i<4;i++)for(let j=0;j<4;j++)for(let k=0;k<4;k++){
    if(i===j||i===k||j===k)continue;
    const inventory=Object.freeze([four[i],four[j],four[k],four[6-i-j-k]]);
    const limit={maxLatencyMs:slow};
    const result=recommendPlacement(w,inventory,limit);
    check("cost then exact latency then ordinal identity for all permutations",result.ok&&result.node==="B"&&result.reason==="lowest_known_marginal_cost"&&result.requiresExecutionAuthorization===true);
    for(const current of four){
     const stay=recommendPlacement({...w,running:true,current:current.id},inventory,limit);
     check("every admitted current session outranks ranking keys",stay.ok&&stay.node===current.id&&stay.reason==="preserve_healthy_session"&&stay.requiresExecutionAuthorization===undefined);
    }
   }
  }
 }
 // Unknown cost is a refusal, not a recommendation; report every eligible ID in ordinal order.
 const unknownNodes=[{...n,id:"é",marginalCents:null},{...n,id:"e\u0301"},{...n,id:"A"}];
 const expectedUnknown={ok:false,reason:"cost_unknown",eligible:["A","e\u0301","é"]};
 for(let i=0;i<3;i++)for(let j=0;j<3;j++)if(i!==j){
  const order=[unknownNodes[i],unknownNodes[j],unknownNodes[3-i-j]];
  check("unknown cost report is ordinal for every permutation",JSON.stringify(recommendPlacement(w,order,p))===JSON.stringify(expectedUnknown));
  check("ineligible unknown price does not enter refusal",JSON.stringify(recommendPlacement(w,[...order,{...n,id:"0",ready:false,marginalCents:null}],p))===JSON.stringify(expectedUnknown));
  check("running session preservation precedes unknown cost",recommendPlacement({...w,running:true,current:"A"},order,p).node==="A");
 }

 // Tenant identifiers are opaque strings: no normalization, case folding or wildcard matching.
 for(const [tenant,near] of [["t1","t10"],["t1","T1"],["t1"," t1"],["t1","t1 "],["é","e\u0301"],["e\u0301","é"],["tenant","*"],["tenant","tenant/*"],["t1","t1\u0000"],["__proto__","constructor"]]){
  const request={...w,tenant};
  const safe={...n,tenants:[tenant]};
  const unsafe={...b,tenants:[near]};
  for(const running of [false,true]){
   const session={...request,running,current:"b"};
   const fallback=recommendPlacement(session,[unsafe,safe],p);
   check("near-match tenant cannot admit or preserve",fallback.ok&&fallback.node==="a"&&fallback.requiresExecutionAuthorization===true);
   check("near-match tenant alone queues",recommendPlacement(session,[unsafe],p).reason==="no_safe_capacity");
   const exact=recommendPlacement(session,[{...unsafe,tenants:[near,tenant]}],p);
   check("exact opaque tenant match remains eligible",exact.ok&&exact.node==="b"&&exact.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost"));
  }
 }
 // Invoice and candidate IDs are exact opaque strings, not normalized labels.
 for(const [left,right] of [["A","a"],["a","a "],["a"," a"],["é","e\u0301"],["a","a\u0000"],["__proto__","constructor"]]){
  for(const [first,second] of [[left,right],[right,left]]){
   const rows=[{...e[0],id:first,cents:0},{...e[1],id:second,cents:null}];
   const summary=ledger(rows,"USD");
   check("distinct opaque invoice IDs remain distinct",summary.ok&&!summary.complete&&summary.knownCents===0&&summary.unknown.length===1&&summary.unknown[0]===second);
   check("exact duplicate unknown invoice ID refused",ledger([...rows,{...rows[1],cents:1}],"USD").reason==="invalid_or_duplicate");
   const nodes=[{...n,id:first},{...b,id:second}];
   const chosen=recommendPlacement(w,nodes,p);
   check("distinct opaque candidate IDs are eligible",chosen.ok&&chosen.node===second);
   const kept=recommendPlacement({...w,running:true,current:first},nodes,p);
   check("exact current identity preserved",kept.ok&&kept.node===first&&kept.reason==="preserve_healthy_session");
   check("duplicate candidate ID refused even if ineligible",recommendPlacement(w,[...nodes,{...b,id:first,ready:false}],p).reason==="invalid_candidate_identity");
  }
 }

 // Category keys are opaque and unknown-only categories never become known zeroes.
 const labels=["A","a","a "," a","é","e\u0301","a\u0000","constructor","__proto__","toString","hasOwnProperty","0","01"];
 const categoryRows=labels.flatMap((category,i)=>[
  {id:"known-"+i,category,currency:"USD",cents:i},
  {id:"unknown-"+i,category,currency:"USD",cents:null},
  {id:"extra-"+i,category,currency:"USD",cents:2*i}
 ]);
 const unknownOnly={id:"only-unknown",category:"unknown-only",currency:"USD",cents:null};
 const frozenRows=Object.freeze([...categoryRows,unknownOnly].map(Object.freeze));
 for(const rows of [frozenRows,Object.freeze([...frozenRows].reverse())]){
  const summary=ledger(rows,"USD");
  check("opaque categories retain independent exact totals",summary.ok&&!summary.complete&&summary.knownCents===234&&Object.keys(summary.totals).length===labels.length);
  check("category dictionary has no prototype",Object.getPrototypeOf(summary.totals)===null);
  for(let i=0;i<labels.length;i++)
   check("exact category total including known zero",Object.hasOwn(summary.totals,labels[i])&&summary.totals[labels[i]]===3*i);
  check("unknown-only category never becomes known zero",!Object.hasOwn(summary.totals,"unknown-only"));
  check("unknown identities follow actual input order",JSON.stringify(summary.unknown)===JSON.stringify(rows.filter(row=>row.cents===null).map(row=>row.id)));
  const report=economics(summary,1000,2);
  check("mixed category uncertainty hides all estimates",report.ok&&report.knownCostCents===234&&report.averageCostCents===null&&report.marginCents===null&&report.marginPct===null);
 }


 // Exhaustively cross safety, known price, current identity and inventory order.
 // Independent two-node decision table: never authorize movement without a known price
 // for every safe candidate, and never preserve an unsafe current session.
 for(const aSafe of [false,true])for(const bSafe of [false,true])
 for(const aPrice of [null,0,200])for(const bPrice of [null,0,200])
 for(const current of [null,"a","b","absent"]){
  const a={...n,ready:aSafe,marginalCents:aPrice};
  const second={...b,ready:bSafe,marginalCents:bPrice};
  const request=current===null?w:{...w,running:true,current};
  let expected;
  if((current==="a"&&aSafe)||(current==="b"&&bSafe)){
   expected={ok:true,node:current,reason:"preserve_healthy_session"};
  }else if(!aSafe&&!bSafe){
   expected={ok:false,reason:"no_safe_capacity"};
  }else if((aSafe&&aPrice===null)||(bSafe&&bPrice===null)){
   expected={ok:false,reason:"cost_unknown",eligible:aSafe?(bSafe?["a","b"]:["a"]):["b"]};
  }else{
   const winner=aSafe&&(!bSafe||aPrice<=bPrice)?"a":"b";
   expected={ok:true,node:winner,reason:"lowest_known_marginal_cost",requiresExecutionAuthorization:true};
  }
  for(const order of [[a,second],[second,a]])
   check("combined safety price and session decision",JSON.stringify(recommendPlacement(request,order,p))===JSON.stringify(expected));
 }
 // Own data descriptors need not be enumerable; do not copy evidence with spread.
 const hiddenRecord=value=>Object.freeze(Object.defineProperties(Object.create(null),
  Object.fromEntries(Object.entries(value).map(([key,v])=>[key,{value:v}]))));
 const hiddenInvoice=hiddenRecord(e[0]);
 const hiddenLedger=ledger([hiddenInvoice,hiddenRecord(e[1])],"USD");
 check("nonenumerable invoice evidence stays valid",hiddenLedger.ok&&hiddenLedger.complete&&hiddenLedger.knownCents===12000);
 check("nonenumerable malformed cents refused",ledger([hiddenRecord({...e[0],cents:"10000"})],"USD").reason==="invalid_cost");
 const hiddenSummary=economics(hiddenRecord(l),20000,4);
 check("nonenumerable ledger summary stays valid",hiddenSummary.ok&&hiddenSummary.averageCostCents===3000&&hiddenSummary.marginCents===8000);
 check("nonenumerable malformed summary refused",!economics(hiddenRecord({...l,complete:1}),20000,4).ok);
 const hiddenCandidate=candidate=>hiddenRecord({...candidate,free:hiddenRecord(candidate.free)});
 const hiddenPolicy=hiddenRecord(p);
 for(const running of [false,true]){
  const hiddenWork=hiddenRecord({...w,minimum:hiddenRecord(w.minimum),running,current:"a"});
  const chosen=recommendPlacement(hiddenWork,[hiddenCandidate(n),hiddenCandidate(b)],hiddenPolicy);
  check("nonenumerable placement evidence stays valid",chosen.ok&&chosen.node===(running?"a":"b")&&
   chosen.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost")&&
   (running?!Object.hasOwn(chosen,"requiresExecutionAuthorization"):chosen.requiresExecutionAuthorization===true));
  const refused=recommendPlacement(hiddenWork,[hiddenCandidate({...n,ready:false}),hiddenCandidate({...b,ready:false})],hiddenPolicy);
  check("nonenumerable false readiness fails closed",!refused.ok&&refused.reason==="no_safe_capacity");
  const badFloor=hiddenRecord({...w,minimum:hiddenRecord({...w.minimum,ram:"4"}),running,current:"a"});
  check("nonenumerable malformed floor fails closed",recommendPlacement(badFloor,[hiddenCandidate(n)],hiddenPolicy).reason==="invalid_floor");
 }
 // Dense own array slots need not be enumerable either.
 const hiddenSlots=values=>Object.freeze(Object.defineProperties([],Object.fromEntries(values.map((value,index)=>[index,{value}]))));
 const hiddenRows=hiddenSlots([hiddenInvoice,hiddenRecord(e[1])]);
 check("hidden invoice slots count toward ledger",ledger(hiddenRows,"USD").knownCents===12000);
 const hiddenNodes=hiddenSlots([hiddenCandidate(n),hiddenCandidate({...b,tenants:hiddenSlots(["t1"])})]);
 for(const running of [false,true]){
  const request=hiddenRecord({...w,minimum:hiddenRecord(w.minimum),running,current:"b"});
  const result=recommendPlacement(request,hiddenNodes,hiddenPolicy);
  check("hidden inventory and tenant slots remain valid",result.ok&&result.node==="b"&&result.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost"));
 }

 // Unknown metadata must not be evaluated, even if it has an enumerable accessor.
 let unrelatedReads=0;
 const withMetadata=record=>Object.freeze(Object.defineProperties(record,{
  metadata:{enumerable:true,get(){unrelatedReads++;throw Error("unrelated metadata read");}},
  [Symbol("metadata")]:{enumerable:true,get(){unrelatedReads++;throw Error("unrelated symbol read");}}
 }));
 const extraRows=withMetadata([withMetadata({...e[0]}),withMetadata({...e[1]})]);
 const extraLedger=ledger(extraRows,"USD");
 check("unrelated invoice metadata is ignored",extraLedger.ok&&extraLedger.complete&&extraLedger.knownCents===12000);
 const extraReport=economics(withMetadata(extraLedger),20000,4);
 check("unrelated summary metadata is ignored",extraReport.ok&&extraReport.marginCents===8000);
 const extraNode=node=>withMetadata({...node,free:withMetadata({...node.free}),tenants:withMetadata([...node.tenants])});
 const extraInventory=withMetadata([extraNode(n),extraNode(b)]);
 for(const running of [false,true]){
  const extraWork=withMetadata({...w,minimum:withMetadata({...w.minimum}),running,current:"a"});
  const result=recommendPlacement(extraWork,extraInventory,withMetadata({...p}));
  check("unrelated placement metadata is ignored",result.ok&&result.node===(running?"a":"b")&&result.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost"));
 }
 check("unrelated metadata was never evaluated",unrelatedReads===0);

 // Mixed inventories: compare placement with an independent finite fixture oracle.
 // Each node has an explicit eligibility bit; alternate failure reasons and shuffle order.
 let mixSeed=0x7f413ab1;
 const nextMix=()=>{mixSeed=(Math.imul(mixSeed,1664525)+1013904223)>>>0;return mixSeed;};
 for(let trial=0;trial<32;trial++){
  const fixture=Array.from({length:7},(_,i)=>{
   const safe=(nextMix()>>>28)%3!==0;
   const price=(nextMix()>>>28)%5;
   const latency=(nextMix()>>>28)%4;
   const node={...n,id:"mix-"+i,latencyMs:latency,marginalCents:price===4?null:price};
   if(!safe){
    switch(i%4){
     case 0:node.ready=false;break;
     case 1:node.tenants=["other"];break;
     case 2:node.free={...node.free,ram:0};break;
     default:node.latencyMs=61;
    }
   }
   return {safe,price:node.marginalCents,latency,node:Object.freeze(node)};
  });
  const safeRows=fixture.filter(row=>row.safe);
  for(const current of [null,...fixture.map(row=>row.node.id),"missing"]){
   const request={...w,running:current!==null,current};
   const preserved=safeRows.find(row=>row.node.id===current);
   let expected;
   if(preserved)expected={ok:true,node:current,reason:"preserve_healthy_session"};
   else if(!safeRows.length)expected={ok:false,reason:"no_safe_capacity"};
   else if(safeRows.some(row=>row.price===null))
    expected={ok:false,reason:"cost_unknown",eligible:safeRows.map(row=>row.node.id)};
   else{
    let best=safeRows[0];
    for(const row of safeRows)
     if(row.price<best.price||(row.price===best.price&&row.latency<best.latency))best=row;
    expected={ok:true,node:best.node.id,reason:"lowest_known_marginal_cost",requiresExecutionAuthorization:true};
   }
   const nodes=fixture.map(row=>row.node);
   for(const order of [nodes,[...nodes].reverse(),[...nodes.slice(3),...nodes.slice(0,3)]]){
    const result=recommendPlacement(request,Object.freeze(order),p);
    check("mixed inventory agrees with independent decision oracle",JSON.stringify(result)===JSON.stringify(expected));
   }
  }
 }
 // Reproducible multi-invoice batches: compare aggregation to an independent BigInt oracle.
 let batchSeed=0x63a91d2f;
 const nextBatch=()=>batchSeed=(Math.imul(batchSeed,1664525)+1013904223)>>>0;
 const batchLabels=["compute","sip","__proto__","constructor","unknown-only"];
 for(let sample=0;sample<64;sample++){
  const rows=Array.from({length:8},(_,i)=>{
   const a=nextBatch(),b=nextBatch();
   const cents=i===7&&sample%3===0?null:
    sample%4===0?Number.MAX_SAFE_INTEGER-(a%32):
    sample%4===1?Math.floor(Number.MAX_SAFE_INTEGER/16)+(b%1024):
    sample%4===2?a%1024:0;
   return Object.freeze({id:"batch-"+i,category:i===7&&cents===null?"unknown-only":batchLabels[(a>>>16)%4],currency:"USD",cents});
  });
  for(const order of [rows,[...rows].reverse()]){
   let exact=0n;
   const byCategory=new Map(),missing=[];
   for(const row of order){
    if(row.cents===null){missing.push(row.id);continue;}
    const amount=BigInt(row.cents);
    exact+=amount;byCategory.set(row.category,(byCategory.get(row.category)??0n)+amount);
   }
   const result=ledger(Object.freeze(order),"USD");
   if(exact>BigInt(Number.MAX_SAFE_INTEGER)){
    check("multi-invoice overflow is atomic",!result.ok&&result.reason==="invalid_cost"&&Object.keys(result).sort().join(",")==="ok,reason");
   }else{
    check("multi-invoice exact total",result.ok&&BigInt(result.knownCents)===exact&&result.complete===(missing.length===0));
    check("multi-invoice unknown order",JSON.stringify(result.unknown)===JSON.stringify(missing));
    check("multi-invoice category oracle",Object.getPrototypeOf(result.totals)===null&&Object.keys(result.totals).length===byCategory.size&&
     [...byCategory].every(([k,v])=>Object.hasOwn(result.totals,k)&&BigInt(result.totals[k])===v));
   }
  }
 }

 // Large deterministic inventories must retain exact cost/latency/ordinal precedence.
 const largeInventory=Array.from({length:1024},(_,i)=>({...n,id:"node-"+String(i).padStart(4,"0"),
  marginalCents:(i*37)%19,latencyMs:(i*13)%7}));
 const rankedOracle=[...largeInventory].sort((a,b)=>a.marginalCents-b.marginalCents||
  a.latencyMs-b.latencyMs||(a.id<b.id?-1:a.id>b.id?1:0))[0].id;
 for(const order of [largeInventory,[...largeInventory].reverse(),[...largeInventory.slice(512),...largeInventory.slice(0,512)]]){
  const result=recommendPlacement(w,order,p);
  check("large inventory selects exact ordinal minimum",result.ok&&result.node===rankedOracle&&result.requiresExecutionAuthorization===true);
  const partial=order.map((node,i)=>i===511?{...node,marginalCents:null}:node);
  const refused=recommendPlacement(w,partial,p);
  check("large unknown price retains sorted eligible identities",!refused.ok&&refused.reason==="cost_unknown"&&
   JSON.stringify(refused.eligible)===JSON.stringify(largeInventory.map(node=>node.id).sort()));
  const preserved=recommendPlacement({...w,running:true,current:partial[511].id},partial,p);
  check("large inventory preserves admitted running session despite unknown cost",preserved.ok&&
   preserved.node===partial[511].id&&preserved.reason==="preserve_healthy_session");
 }

 // Cross all four-dimensional resource subsets independently of the comparator.
 // Each bit represents a positive requirement or available unit.
 const dims=["ram","cpu","disk","gpu"];
 const vector=mask=>Object.freeze(Object.fromEntries(dims.map((key,i)=>[key,(mask>>i)&1])));
 for(let demand=0;demand<16;demand++)for(let capacity=0;capacity<16;capacity++){
  const request={...w,minimum:vector(demand)};
  const preferred={...b,free:vector(capacity),marginalCents:0};
  const fallback={...n,free:vector(15),marginalCents:1};
  const fits=(demand&capacity)===demand;
  for(const order of [[preferred,fallback],[fallback,preferred]]){
   const chosen=recommendPlacement(request,order,p);
   check("resource subset oracle for new session",chosen.ok&&chosen.node===(fits?"b":"a")&&chosen.requiresExecutionAuthorization===true);
   const running=recommendPlacement({...request,running:true,current:"b"},order,p);
   check("resource subset oracle for running session",running.ok&&running.node===(fits?"b":"a")&&running.reason===(fits?"preserve_healthy_session":"lowest_known_marginal_cost")&&running.requiresExecutionAuthorization===(fits?undefined:true));
  }
  const alone=recommendPlacement(request,[preferred],p);
  check("resource subset oracle for single node",fits?alone.ok&&alone.node==="b":!alone.ok&&alone.reason==="no_safe_capacity");
 }

 // Every readiness combination must agree with the six-bit admission oracle.
 // A cheap but unsafe node must neither admit a new workload nor preserve an old one.
 const gates=["ready","fresh","policyVerified","reserveVerified","recoveryVerified","compatible"];
 for(let mask=0;mask<64;mask++){
  const preferred=Object.freeze({...b,marginalCents:0,...Object.fromEntries(gates.map((key,i)=>[key,Boolean(mask&(1<<i))]))});
  const fallback=Object.freeze({...n,marginalCents:1});
  const safe=mask===63;
  for(const order of [[preferred,fallback],[fallback,preferred]]){
   const placed=recommendPlacement(w,order,p);
   check("readiness mask new workload "+mask,placed.ok&&placed.node===(safe?"b":"a")&&placed.reason==="lowest_known_marginal_cost"&&placed.requiresExecutionAuthorization===true);
   const running=recommendPlacement({...w,running:true,current:"b"},order,p);
   check("readiness mask running workload "+mask,running.ok&&running.node===(safe?"b":"a")&&running.reason===(safe?"preserve_healthy_session":"lowest_known_marginal_cost")&&(safe?!Object.hasOwn(running,"requiresExecutionAuthorization"):running.requiresExecutionAuthorization===true));
   const unknown=recommendPlacement(w,order.map(x=>x===preferred?Object.freeze({...preferred,marginalCents:null}):x),p);
   check("readiness mask unknown price "+mask,safe?!unknown.ok&&unknown.reason==="cost_unknown"&&unknown.eligible.join(",")==="a,b":unknown.ok&&unknown.node==="a"&&unknown.requiresExecutionAuthorization===true);
  }
  for(const running of [false,true]){
   const alone=recommendPlacement({...w,running,current:"b"},[preferred],p);
   check("readiness mask no alternative "+mask,safe?alone.ok&&alone.node==="b"&&alone.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost"):!alone.ok&&alone.reason==="no_safe_capacity");
  }
 }


 // Three-node price uncertainty is relevant only to eligible alternatives.
 for(const unknown of [null,undefined,NaN,-1,1.5]){
  const cheap={...b,marginalCents:0},costly={...n,marginalCents:200};
  for(const allowed of [false,true]){
   const third={...n,id:"c",marginalCents:unknown,tenants:allowed?["t1"]:["t2"]};
   for(const order of [[cheap,costly,third],[cheap,third,costly],[costly,cheap,third],[costly,third,cheap],[third,cheap,costly],[third,costly,cheap]]){
    for(const current of [null,"a","b","c","missing"]){
     const result=recommendPlacement(current===null?w:{...w,running:true,current},order,p);
     const healthy=current==="a"||current==="b"||(current==="c"&&allowed);
     check("three-node price and session precedence",healthy?result.ok&&result.node===current&&result.reason==="preserve_healthy_session"&&!Object.hasOwn(result,"requiresExecutionAuthorization"):allowed?!result.ok&&result.reason==="cost_unknown"&&result.eligible.join(",")==="a,b,c":result.ok&&result.node==="b"&&result.requiresExecutionAuthorization===true);
    }
   }
  }
 }

 {
 // Duplicate invoice IDs are global across categories, including unknown-cost entries.
 for(const first of [null,0,1,Number.MAX_SAFE_INTEGER]){
  for(const second of [null,0,1,Number.MAX_SAFE_INTEGER]){
   for(const category of ["compute","sip","__proto__"]){
    const a={...e[0],id:"shared",cents:first};
    const b={...e[0],id:"shared",category,cents:second};
    const duplicate=ledger([a,b],"USD");
    check("duplicate invoice refused regardless of cost or category",!duplicate.ok&&duplicate.reason==="invalid_or_duplicate");
    const distinct=ledger([a,{...b,id:"distinct"}],"USD");
    const sum=BigInt(first??0)+BigInt(second??0);
    if(sum>BigInt(Number.MAX_SAFE_INTEGER)){
     check("distinct invoices still enforce total safety",!distinct.ok&&distinct.reason==="invalid_cost");
    }else{
     const unknown=[...(first===null?["shared"]:[]),...(second===null?["distinct"]:[])];
     check("distinct invoices remain independent",distinct.ok&&distinct.knownCents===Number(sum)&&distinct.complete===(unknown.length===0)&&JSON.stringify(distinct.unknown)===JSON.stringify(unknown));
    }
   }
  }
 }
 }
 {
 // Resource comparisons must preserve extreme finite values without rounding or coercion.
 for(const key of ["ram","cpu","disk","gpu"]){
  for(const [floor,below,above] of [
   [Number.MIN_VALUE,0,2*Number.MIN_VALUE],
   [2**-1022,2**-1022-Number.MIN_VALUE,2**-1022+Number.MIN_VALUE],
   [2**53,2**53-1,2**53+2],
   [Number.MAX_VALUE-2**971,Number.MAX_VALUE-2**972,Number.MAX_VALUE]
  ]){
   for(const running of [false,true]){
    const request={...w,running,current:"b",minimum:{...w.minimum,[key]:floor}};
    const candidate=value=>({...b,free:{...b.free,[key]:value}});
    const alternative={...n,free:{...n.free,[key]:above}};
    for(const value of [floor,above]){
     const result=recommendPlacement(request,[alternative,candidate(value)],p);
     check("extreme finite capacity admitted "+key,result.ok&&result.node==="b"&&
       result.reason===(running?"preserve_healthy_session":"lowest_known_marginal_cost")&&
       (running?!Object.hasOwn(result,"requiresExecutionAuthorization"):result.requiresExecutionAuthorization===true));
    }
    const rejected=recommendPlacement(request,[candidate(below)],p);
    check("adjacent insufficient capacity refused "+key,!rejected.ok&&rejected.reason==="no_safe_capacity");
    const fallback=recommendPlacement(request,[alternative,candidate(below)],p);
    check("adjacent insufficient capacity falls back "+key,fallback.ok&&fallback.node==="a"&&fallback.requiresExecutionAuthorization===true);
   }
  }
 }
 }
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
