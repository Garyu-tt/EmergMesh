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
 if(!work||!Array.isArray(candidates)||!policy||!Number.isFinite(policy.maxLatencyMs)||policy.maxLatencyMs<0||typeof work.tenant!=="string"||!work.tenant)return {ok:false,reason:"invalid"};
 const keys=["ram","cpu","disk","gpu"];
 if(!keys.every(k=>Number.isFinite(work.minimum?.[k])&&work.minimum[k]>=0))return {ok:false,reason:"invalid_floor"};
 // A node identity must name one evidence record, even if one record is ineligible.
 const seen=new Set();
 for(const n of candidates){
  if(!n)continue;
  if(typeof n.id!=="string"||!n.id||seen.has(n.id))return {ok:false,reason:"invalid_candidate_identity"};
  seen.add(n.id);
 }
 const eligible=candidates.filter(n=>n&&n.id&&n.ready===true&&n.fresh===true&&n.policyVerified===true&&hasTenant(n.tenants,work.tenant)&&n.reserveVerified===true&&n.recoveryVerified===true&&n.compatible===true&&Number.isFinite(n.latencyMs)&&n.latencyMs>=0&&n.latencyMs<=policy.maxLatencyMs&&keys.every(k=>Number.isFinite(n.free?.[k])&&n.free[k]>=work.minimum[k]));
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
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
