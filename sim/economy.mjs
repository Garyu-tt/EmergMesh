import {isProxy} from "node:util/types";

function money(v){return Number.isSafeInteger(v)&&v>=0}

function ownData(o,k){const d=Object.getOwnPropertyDescriptor(o,k);return d&&Object.hasOwn(d,"value")?d.value:undefined}
function ledger(entries,currency){
 if(isProxy(entries)||!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 for(let i=0;i<entries.length;i++){
  const e=ownData(entries,String(i));
  if(!e||typeof e!=="object"||isProxy(e)||Array.isArray(e))return {ok:false,reason:"invalid_or_duplicate"};
  const id=ownData(e,"id"),category=ownData(e,"category"),entryCurrency=ownData(e,"currency"),cents=ownData(e,"cents");
  if(typeof id!=="string"||!id.trim()||ids.has(id)||typeof category!=="string"||!category.trim()||entryCurrency!==currency)return {ok:false,reason:"invalid_or_duplicate"};
  ids.add(id);if(cents===null){unknown.push(id);continue}
  if(!money(cents)||!Number.isSafeInteger(total+cents))return {ok:false,reason:"invalid_cost"};
  total+=cents;totals[category]=(totals[category]||0)+cents;
 }
 return {ok:true,currency,knownCents:total,complete:unknown.length===0,unknown,totals};
}

function economics(costs,revenue,activeDesks){
 if(!costs||typeof costs!=="object"||isProxy(costs)||Array.isArray(costs))return {ok:false};
 const ok=ownData(costs,"ok"),complete=ownData(costs,"complete"),knownCents=ownData(costs,"knownCents");
 if(ok!==true||typeof complete!=="boolean"||!money(knownCents)||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 return {ok:true,knownCostCents:knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-knownCents:null,marginPct:complete&&revenue>0?100*(revenue-knownCents)/revenue:null};
}

// Treat scope as a dense array of own string data, not an executable membership method.
function hasTenant(scope,tenant){
 if(isProxy(scope)||!Array.isArray(scope))return false;
 let matched=false;
 for(let i=0;i<scope.length;i++){
  const entry=Object.getOwnPropertyDescriptor(scope,String(i));
  if(!entry||!Object.hasOwn(entry,"value")||typeof entry.value!=="string"||!entry.value)return false;
  if(entry.value===tenant)matched=true;
 }
 return matched;
}

function recommendPlacement(work,candidates,policy){
 const record=v=>v!==null&&typeof v==="object"&&!isProxy(v)&&!Array.isArray(v);
 if(!record(work)||isProxy(candidates)||!Array.isArray(candidates)||!record(policy))return {ok:false,reason:"invalid"};
 const tenant=ownData(work,"tenant"),maxLatencyMs=ownData(policy,"maxLatencyMs");
 if(typeof tenant!=="string"||!tenant||!Number.isFinite(maxLatencyMs)||maxLatencyMs<0)return {ok:false,reason:"invalid"};
 const keys=["ram","cpu","disk","gpu"],minimum=ownData(work,"minimum");
 if(!record(minimum))return {ok:false,reason:"invalid_floor"};
 const floor=Object.fromEntries(keys.map(k=>[k,ownData(minimum,k)]));
 if(!keys.every(k=>Number.isFinite(floor[k])&&floor[k]>=0))return {ok:false,reason:"invalid_floor"};
 for(const key of ["running","current"]){
  const d=Object.getOwnPropertyDescriptor(work,key);
  if(d&&!Object.hasOwn(d,"value"))return {ok:false,reason:"invalid"};
 }
 const running=ownData(work,"running"),current=ownData(work,"current");
 // Explicit running evidence must be typed; a running session must name its current node.
 if((Object.hasOwn(work,"running")&&typeof running!=="boolean")||(running===true&&(typeof current!=="string"||!current)))return {ok:false,reason:"invalid"};
 // A node identity must name one evidence record, even if one record is ineligible.
 const seen=new Set(), records=[];
 for(let i=0;i<candidates.length;i++){
  const n=ownData(candidates,String(i));
  if(!n||typeof n!=="object"||isProxy(n)||Array.isArray(n))return {ok:false,reason:"invalid_candidate_identity"};
  const id=ownData(n,"id");
  if(typeof id!=="string"||!id||seen.has(id))return {ok:false,reason:"invalid_candidate_identity"};
  seen.add(id);
  const record={id};
  for(const key of ["ready","fresh","policyVerified","tenants","reserveVerified","recoveryVerified","compatible","latencyMs","marginalCents"])record[key]=ownData(n,key);
  const free=ownData(n,"free");
  record.free=free&&typeof free==="object"&&!isProxy(free)&&!Array.isArray(free)?Object.fromEntries(keys.map(k=>[k,ownData(free,k)])):null;
  records.push(record);
 }
 const eligible=records.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&hasTenant(n.tenants,tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=floor[k]));
 if(running===true&&eligible.some(n=>n.id===current))return {ok:true,node:current,reason:"preserve_healthy_session"};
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
 check("duplicate candidate identity denied",recommendPlacement(w,[n,{...n,marginalCents:0}],p).reason==="invalid_candidate_identity");
 check("contradictory candidate identity denied",recommendPlacement(w,[n,{...n,ready:false}],p).reason==="invalid_candidate_identity");
 check("duplicate current node not preserved",recommendPlacement({...w,running:true,current:"a"},[n,{...n,ready:false}],p).reason==="invalid_candidate_identity");
 for(const id of [1,{},[],null,""]){
  check("malformed candidate identity denied",recommendPlacement(w,[n,{...b,id}],p).reason==="invalid_candidate_identity");
 }
 check("distinct candidates still selected",recommendPlacement(w,[n,b],p).node==="b");
 const tiePairs=[["Z","a"],["e\u0301","\u00e9"],["a","A"],["\u00e4","z"]];
 for(const [aId,bId] of tiePairs){
  const a={...n,id:aId},b={...n,id:bId},expected=aId<bId?aId:bId;
  for(const pair of [[a,b],[b,a]])check("equal-cost stable opaque-ID order "+tests.length,recommendPlacement(w,pair,p).node===expected);
 }
 check("latency precedes opaque-ID tie break",recommendPlacement(w,[{...n,id:"Z",latencyMs:21},{...n,id:"a"}],p).node==="a");
 check("non-string eligible node identity refused",!recommendPlacement(w,[{...n,id:7}],p).ok);
 for(const tenants of ["t10","t1",1,{},null,["t10"],["t2"]]){
  check("invalid or foreign tenant scope excluded "+JSON.stringify(tenants),recommendPlacement(w,[n,{...b,tenants}],p).node==="a");
  check("invalid scope cannot preserve running session "+JSON.stringify(tenants),recommendPlacement({...w,running:true,current:"b"},[n,{...b,tenants}],p).node==="a");
 }
 check("non-string workload tenant rejected",recommendPlacement({...w,tenant:1},[n,{...b,tenants:[1]}],p).reason==="invalid");
 for(const [index,bad] of [0,1,true,{},[],null,undefined,""," \t",Symbol("id")].entries()){
  check("non-string or empty invoice id refused "+index,!ledger([{...e[0],id:bad}],"USD").ok);
  check("non-string or empty category refused "+index,!ledger([{...e[0],category:bad}],"USD").ok);
 }
 let coerced=0;const objectKey={toString(){coerced++;throw Error("unexpected coercion")}};
 check("object category rejected without coercion",!ledger([{...e[0],category:objectKey}],"USD").ok&&coerced===0);
 check("mixed-type invoice alias rejected",!ledger([e[0],{...e[1],id:1}],"USD").ok);
 const special=ledger([{...e[0],id:"__proto__",category:"__proto__"},{...e[1],id:"constructor",category:"constructor"}],"USD");
 check("opaque prototype-named keys preserved",special.ok&&Object.getPrototypeOf(special.totals)===null&&special.totals.__proto__===10000&&special.totals.constructor===2000);
 check("truthy ledger success is not verified",!economics({...l,ok:"false"},20000,4).ok);
 check("numeric ledger success refused",!economics({...l,ok:1},20000,4).ok);
 check("missing ledger completeness refused",!economics({...l,complete:undefined},20000,4).ok);
 check("nonboolean ledger completeness refused",!economics({...l,complete:"true"},20000,4).ok);
 check("valid incomplete ledger remains usable",economics({...l,complete:false},20000,4).ok&&economics({...l,complete:false},20000,4).marginCents===null);
 check("duplicate identity defeats otherwise valid tenant and cost",recommendPlacement(w,[n,{...n,tenants:"t1",marginalCents:0}],p).reason==="invalid_candidate_identity");
 const unknownNodes=[{...n,id:"z",marginalCents:null},{...n,id:"A"},{...n,id:"a",marginalCents:null}];
 for(const a of unknownNodes)for(const b of unknownNodes)for(const c of unknownNodes){
  if(a===b||b===c||a===c)continue;
  const result=recommendPlacement(w,[a,b,c],p);
  check("unknown cost diagnostic order "+tests.length,!result.ok&&result.reason==="cost_unknown"&&JSON.stringify(result.eligible)===JSON.stringify(["A","a","z"]));
 }
 const max=Number.MAX_SAFE_INTEGER;
 // Exact cents at the safe-integer boundary: no rounded totals or partial results.
 for(const delta of [0,1,2,127,1024,max]){
  const a={id:"limit-a",category:"compute",currency:"USD",cents:max-delta};
  const b={id:"limit-b",category:"compute",currency:"USD",cents:delta};
  for(const pair of [[a,b],[b,a]]){
   const snapshot=JSON.stringify(pair), exact=ledger(pair,"USD");
   check("exact safe total "+tests.length,exact.ok&&exact.complete&&exact.knownCents===max&&exact.totals.compute===max);
   check("exact margin and average "+tests.length,economics(exact,max,2).marginCents===0&&economics(exact,max,2).averageCostCents===4503599627370496);
   const extra={id:"limit-c",category:"sip",currency:"USD",cents:1};
   for(const list of [[...pair,extra],[extra,...pair]]){
    const rejected=ledger(list,"USD");
    check("overflow fails closed "+tests.length,!rejected.ok&&rejected.reason==="invalid_cost"&&!Object.hasOwn(rejected,"knownCents")&&!Object.hasOwn(rejected,"totals"));
   }
   check("boundary ledger preserves evidence "+tests.length,JSON.stringify(pair)===snapshot);
  }
 }
 for(const bad of [-1,0.5,NaN,Infinity,max+1,"1",true]){
  const rejected=ledger([{id:"bad",category:"compute",currency:"USD",cents:bad}],"USD");
  check("invalid cents fail closed "+tests.length,!rejected.ok&&rejected.reason==="invalid_cost");
 }
 let scopeReads=0;
 const spoof=["foreign"];spoof.includes=()=>{scopeReads++;return true};
 const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:"t1"}));
 const accessor=["t1"];Object.defineProperty(accessor,"0",{get(){scopeReads++;return "t1"}});
 const revoked=Proxy.revocable(["t1"],{});revoked.revoke();
 const proxy=new Proxy(["t1"],{get(){scopeReads++;throw Error("unexpected scope read")}});
 const malformed=[spoof,inherited,accessor,revoked.proxy,proxy,["t1",null],["t1",7],["t1",,"foreign"]];
 for(let i=0;i<malformed.length;i++){
  const candidate={...b,tenants:malformed[i]};
  check("malformed own tenant scope excluded "+i,recommendPlacement(w,[n,candidate],p).node==="a");
  check("malformed scope cannot preserve session "+i,recommendPlacement({...w,running:true,current:"b"},[n,candidate],p).node==="a");
 }
 check("scope never invokes caller behavior",scopeReads===0);
 const exact=Object.freeze(["foreign","t1"]);
 check("frozen exact membership remains eligible",recommendPlacement(w,[n,{...b,tenants:exact}],p).node==="b");
 // Ledger inputs must be inert own data; reject malformed records without partial totals.
 const valid={id:"invoice",category:"compute",currency:"USD",cents:17};
 const earlier={...valid,id:"earlier",cents:3};
 let reads=0;
 const verify=(entries)=>{const r=ledger(entries,"USD");check("own ledger data refusal "+tests.length,!r.ok&&!Object.hasOwn(r,"knownCents")&&!Object.hasOwn(r,"totals"))};
 for(const field of ["id","category","currency","cents"]){
  const accessor={...valid};Object.defineProperty(accessor,field,{get(){reads++;return valid[field]}});
  const inherited=Object.create(valid);for(const key of Object.keys(valid))if(key!==field)inherited[key]=valid[key];
  for(const malformed of [accessor,inherited])for(const prefix of [[],[earlier]])verify([...prefix,malformed]);
 }
 const indexGetter=[earlier,valid];Object.defineProperty(indexGetter,"1",{get(){reads++;return valid}});
 const proxyRecord=new Proxy(valid,{get(){reads++;throw Error("trap")},getOwnPropertyDescriptor(){reads++;throw Error("trap")}});
 const proxyList=new Proxy([valid],{get(){reads++;throw Error("trap")}});
 const revokedRecord=Proxy.revocable(valid,{});revokedRecord.revoke();
 const inheritedIndex=[earlier,,];Object.setPrototypeOf(inheritedIndex,Object.assign(Object.create(Array.prototype),{1:valid}));
 for(const malformed of [indexGetter,[earlier,proxyRecord],proxyList,[earlier,revokedRecord.proxy],inheritedIndex,[earlier,,]])verify(malformed);
 check("ledger never invokes caller behavior",reads===0);
 const frozen=Object.freeze(Object.assign(Object.create(null),valid));
 const positive=ledger(Object.freeze([earlier,frozen,{...valid,id:"unknown",cents:null}]),"USD");
 check("frozen own data preserves known and unknown costs",positive.ok&&!positive.complete&&positive.knownCents===20&&positive.totals.compute===20&&positive.unknown[0]==="unknown");
 // Derived metrics consume a snapshot of the ledger's own inert data.
 let metricReads=0;
 const metricTrap=()=>{metricReads++;throw Error("unexpected metric read")};
 const metricBad=costs=>{const result=economics(costs,20000,4);check("invalid metric evidence "+tests.length,!result.ok&&Object.keys(result).length===1)};
 for(const field of ["ok","complete","knownCents"]){
  const accessor={...l};Object.defineProperty(accessor,field,{get:metricTrap});
  const inherited=Object.create(l);for(const key of Object.keys(l))if(key!==field)inherited[key]=l[key];
  metricBad(accessor);metricBad(inherited);
 }
 const metricProxy=new Proxy(l,{get:metricTrap,getOwnPropertyDescriptor:metricTrap});
 const metricRevoked=Proxy.revocable(l,{});metricRevoked.revoke();
 for(const malformed of [metricProxy,metricRevoked.proxy,Object.assign([],l),Object.assign(()=>{},l),null])metricBad(malformed);
 check("metric evidence never invokes caller behavior",metricReads===0);
 const metricFrozen=Object.freeze(Object.assign(Object.create(null),l));
 check("frozen own metric evidence accepted",economics(metricFrozen,20000,4).marginCents===8000);
 check("incomplete own metric evidence remains unknown",economics({...metricFrozen,complete:false},20000,4).marginCents===null);
 // Reconcile the stronger independent regression matrices from #549, #551 and #552.
 {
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
 }
 {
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
 }
 {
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

 }
 {
 let reads=0;
 for(const k of ["ready","fresh","policyVerified","tenants","reserveVerified","recoveryVerified","compatible","latencyMs","free"]){
  const inherited=Object.assign(Object.create(b),b);delete inherited[k];
  const getter={...b};Object.defineProperty(getter,k,{get(){reads++;return b[k]}});
  for(const bad of [inherited,getter]){
   check("non-own candidate evidence excluded "+k,recommendPlacement(w,[n,bad],p).node==="a");
   check("non-own candidate evidence cannot preserve session "+k,recommendPlacement({...w,running:true,current:"b"},[n,bad],p).node==="a");
  }
 }
 for(const k of ["ram","cpu","disk","gpu"]){
  const f=Object.assign(Object.create(b.free),b.free);delete f[k];
  const g={...b.free};Object.defineProperty(g,k,{get(){reads++;return b.free[k]}});
  for(const free of [f,g])check("non-own capacity excluded "+k,recommendPlacement(w,[n,{...b,free}],p).node==="a");
 }
 const getter={...b};Object.defineProperty(getter,"id",{get(){reads++;return "b"}});
 const arr=[n,b];Object.defineProperty(arr,Symbol.iterator,{get(){reads++;throw Error("iterator")}});
 const revoked=Proxy.revocable(b,{});revoked.revoke();
 for(const a of [[n,getter],[n,revoked.proxy],[n,,b]])check("invalid candidate record refused",recommendPlacement(w,a,p).reason==="invalid_candidate_identity");
 check("candidate list ignores custom iterator",recommendPlacement(w,arr,p).node==="b");
 check("frozen capacity accepted",recommendPlacement(w,[n,{...b,free:Object.freeze({...b.free})}],p).node==="b");
 check("candidate getters never execute",reads===0);
 }
 {
 let reads=0;const trap=()=>{reads++;throw Error("unexpected input read")};
 const malformed=(source,key)=>{
  const inherited=Object.assign(Object.create(source),source);delete inherited[key];
  const getter={...source};Object.defineProperty(getter,key,{get:trap});
  return [inherited,getter];
 };
 for(const key of ["tenant","minimum"])for(const bad of malformed(w,key))check("work evidence refused "+key,!recommendPlacement(bad,[n,b],p).ok);
 for(const bad of malformed(p,"maxLatencyMs"))check("policy evidence refused",!recommendPlacement(w,[n,b],bad).ok);
 for(const key of ["ram","cpu","disk","gpu"])for(const minimum of malformed(w.minimum,key))check("floor evidence refused "+key,recommendPlacement({...w,minimum},[n,b],p).reason==="invalid_floor");
 for(const key of ["running","current"]){const bad={...w,running:true,current:"a"};Object.defineProperty(bad,key,{get:trap});check("session accessor refused "+key,!recommendPlacement(bad,[n,b],p).ok)}
 const proxy=v=>new Proxy(v,{get:trap,getOwnPropertyDescriptor:trap});
 check("work proxy refused",!recommendPlacement(proxy(w),[n,b],p).ok);
 check("policy proxy refused",!recommendPlacement(w,[n,b],proxy(p)).ok);
 check("floor proxy refused",recommendPlacement({...w,minimum:proxy(w.minimum)},[n,b],p).reason==="invalid_floor");
 check("input traps never called",reads===0);
 const frozen=Object.freeze({...w,minimum:Object.freeze({...w.minimum})});
 check("frozen valid input accepted",recommendPlacement(frozen,[n,b],Object.freeze({...p})).node==="b");
 check("own healthy session preserved",recommendPlacement({...frozen,running:true,current:"a"},[n,b],p).node==="a");
 const inherited=Object.assign(Object.create({running:true,current:"a"}),w);
 check("inherited optional session ignored",recommendPlacement(inherited,[n,b],p).node==="b");
 }
 {
 let reads=0;
 const inherited=Object.assign(Object.create(b),b);delete inherited.marginalCents;
 const missing={...b};delete missing.marginalCents;
 const accessor={...b};Object.defineProperty(accessor,"marginalCents",{get(){reads++;throw Error("unexpected price read")}});
 const invalid=[inherited,missing,accessor,...[null,undefined,-1,0.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,"0",true,{}].map(marginalCents=>({...b,marginalCents}))];
 for(const bad of invalid){
  for(const order of [[n,bad],[bad,n]]){
   const result=recommendPlacement(w,order,p);
   check("eligible non-evidence price refuses placement",JSON.stringify(result)===JSON.stringify({ok:false,reason:"cost_unknown",eligible:["a","b"]}));
   const session=recommendPlacement({...w,running:true,current:"b"},order,p);
   check("healthy unknown-price session preserved",session.ok&&session.node==="b"&&session.reason==="preserve_healthy_session");
   check("other healthy session preserved",recommendPlacement({...w,running:true,current:"a"},order,p).node==="a");
  }
  const offline=Object.create(Object.getPrototypeOf(bad),Object.getOwnPropertyDescriptors(bad));
  Object.defineProperty(offline,"ready",{value:false});
  const result=recommendPlacement(w,[n,offline],p);
  check("ineligible unknown price does not block eligible node",result.ok&&result.node==="a"&&result.requiresExecutionAuthorization===true);
 }
 check("price getter never ran",reads===0);
 for(const marginalCents of [0,Number.MAX_SAFE_INTEGER]){
  const result=recommendPlacement(w,[{...b,marginalCents}],p);
  check("exact safe price endpoints accepted",result.ok&&result.node==="b"&&result.requiresExecutionAuthorization===true);
 }
 }
 {
 // Malformed explicit session evidence must not become a new placement recommendation.
 for(const running of [null,0,1,"true","false",{},[],NaN]){
  for(const order of [[n,b],[b,n]])check("malformed running flag refused",recommendPlacement({...w,running,current:"a"},order,p).reason==="invalid");
 }
 for(const current of [undefined,null,"",0,1,true,{},[]]){
  for(const order of [[n,b],[b,n]])check("running session without exact current identity refused",recommendPlacement({...w,running:true,current},order,p).reason==="invalid");
 }
 for(const order of [[n,b],[b,n]]){
  check("explicit undefined running refused",recommendPlacement({...w,running:undefined,current:"a"},order,p).reason==="invalid");
  check("absent running remains optional",recommendPlacement(w,order,p).node==="b");
 }
 check("missing current while running refused",recommendPlacement({...w,running:true},[n,b],p).reason==="invalid");
 check("known running session preserved",recommendPlacement({...w,running:true,current:"a"},[n,b],p).node==="a");
 check("known unhealthy current can be replanned",recommendPlacement({...w,running:true,current:"a"},[{...n,ready:false},b],p).node==="b");
 check("explicit inactive workload can be placed",recommendPlacement({...w,running:false,current:null},[n,b],p).node==="b");
 }

 {
 const malformed=[NaN,Infinity,-Infinity,undefined,null,"1",true,{}];
 for(const key of ["ram","cpu","disk","gpu"]){
  for(const floor of [0,0.5,4]){
   const work={...w,minimum:{...w.minimum,[key]:floor}};
   const exact={...b,free:{...b.free,[key]:floor}};
   check("exact capacity floor allowed "+key,recommendPlacement(work,[exact],p).node==="b");
   for(const value of [...malformed,floor-0.25]){
    const bad={...exact,free:{...exact.free,[key]:value}};
    check("invalid capacity cannot preserve session "+key,recommendPlacement({...work,running:true,current:"b"},[bad],p).reason==="no_safe_capacity");
   }
  }
  for(const value of [...malformed,-0.25])check("invalid requested floor "+key,recommendPlacement({...w,minimum:{...w.minimum,[key]:value}},[b],p).reason==="invalid_floor");
 }
 for(const limit of [0,0.5,60]){
  const policy={maxLatencyMs:limit};
  const exact={...b,latencyMs:limit};
  check("exact latency limit allowed",recommendPlacement(w,[exact],policy).node==="b");
  for(const latencyMs of [...malformed,-0.25,limit+0.25])check("invalid latency cannot preserve session",recommendPlacement({...w,running:true,current:"b"},[{...exact,latencyMs}],policy).reason==="no_safe_capacity");
 }
 for(const maxLatencyMs of [...malformed,-0.25])check("invalid latency policy",recommendPlacement(w,[b],{maxLatencyMs}).reason==="invalid");
 }
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
