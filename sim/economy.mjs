import {types} from 'node:util';

function money(v){return Number.isSafeInteger(v)&&v>=0}

function ledger(entries,currency){
 if(types.isProxy(entries)||!Array.isArray(entries)||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return {ok:false,reason:"invalid"};
 const ids=new Set(), totals=Object.create(null),unknown=[];let total=0;
 for(let i=0;i<entries.length;i++){
 const entry=Object.getOwnPropertyDescriptor(entries,String(i));
 const e=entry&&Object.hasOwn(entry,"value")?entry.value:null;
 if(!e||typeof e!=="object"||types.isProxy(e))return {ok:false,reason:"invalid_or_duplicate"};
 const fields=["id","category","currency","cents"].map(k=>Object.getOwnPropertyDescriptor(e,k));
 if(!fields.slice(0,3).every(d=>d&&Object.hasOwn(d,"value")))return {ok:false,reason:"invalid_or_duplicate"};
 const [id,category,entryCurrency]=fields.slice(0,3).map(d=>d.value);
 if(typeof id!=="string"||!id||ids.has(id)||typeof category!=="string"||!category||entryCurrency!==currency)return {ok:false,reason:"invalid_or_duplicate"};
 if(!fields[3]||!Object.hasOwn(fields[3],"value"))return {ok:false,reason:"invalid_cost"};
 const cents=fields[3].value;
 ids.add(id);if(cents===null){unknown.push(id);continue}
 if(!money(cents)||!Number.isSafeInteger(total+cents))return {ok:false,reason:"invalid_cost"};
 total+=cents;totals[category]=(totals[category]||0)+cents;
 }
 return {ok:true,currency,knownCents:total,complete:unknown.length===0,unknown,totals};
}

function economics(costs,revenue,activeDesks){
 if(!costs?.ok||!money(costs.knownCents)||!Number.isSafeInteger(activeDesks)||activeDesks<0||!(revenue===null||money(revenue)))return {ok:false};
 const complete=costs.complete===true;
 return {ok:true,knownCostCents:costs.knownCents,costComplete:complete,averageCostCents:complete&&activeDesks>0?Math.ceil(costs.knownCents/activeDesks):null,marginCents:complete&&revenue!==null?revenue-costs.knownCents:null,marginPct:complete&&revenue>0?100*(revenue-costs.knownCents)/revenue:null};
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
 // Ledger fields and indices are captured from own data descriptors.
 let getterCalls=0;
 for(const key of ["id","category","currency","cents"]){
  const getter={...e[0]};Object.defineProperty(getter,key,{get(){getterCalls++;return e[0][key]}});
  check("ledger refuses accessor "+key,!ledger([getter],"USD").ok);
  const inherited=Object.create(e[0]);Object.assign(inherited,Object.fromEntries(Object.entries(e[0]).filter(([k])=>k!==key)));
  check("ledger refuses inherited "+key,!ledger([inherited],"USD").ok);
 }
 check("ledger getter never called",getterCalls===0);
 const proxy=new Proxy(e[0],{get(){throw Error("proxy trap")},getOwnPropertyDescriptor(){throw Error("proxy descriptor trap")}});
 check("ledger rejects proxy record",!ledger([proxy],"USD").ok);
 const revoked=Proxy.revocable([],{});revoked.revoke();
 check("ledger rejects revoked array proxy",!ledger(revoked.proxy,"USD").ok);
 const custom=[e[0]];custom[Symbol.iterator]=()=>{throw Error("iterator")};
 check("ledger ignores caller iterator",ledger(custom,"USD").knownCents===10000);
 const accessorIndex=[e[0]];Object.defineProperty(accessorIndex,0,{get(){throw Error("index getter")}});
 check("ledger rejects accessor index",!ledger(accessorIndex,"USD").ok);
 check("ledger rejects sparse array",!ledger(Array(1),"USD").ok);
 check("ledger accepts frozen record",ledger([Object.freeze({...e[0]})],"USD").knownCents===10000);
 check("ledger accepts null prototype record",ledger([Object.assign(Object.create(null),e[0])],"USD").knownCents===10000);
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
 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
