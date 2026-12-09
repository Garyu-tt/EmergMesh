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
 // Integer cents: exact maximum is valid; an overflowing sum must never be rounded into evidence.
 const max=Number.MAX_SAFE_INTEGER;
 const invoice=(id,category,cents)=>({id,category,currency:"USD",cents});
 for(const same of [false,true]){
  const first=invoice("max","compute",max-1),last=invoice("last",same?"compute":"sip",1);
  for(const order of [[first,last],[last,first]]){
   const boundary=ledger(order,"USD");
   check("safe integer maximum retained",boundary.ok&&boundary.complete&&boundary.knownCents===max);
   check("category sums exact",boundary.totals.compute===(same?max:max-1)&&(same?!Object.hasOwn(boundary.totals,"sip"):boundary.totals.sip===1));
   const bad=order.map(x=>x.id==="last"?{...x,cents:2}:x);
   check("aggregate overflow refused",ledger(bad,"USD").reason==="invalid_cost");
   check("unknown cannot conceal overflow",ledger([...bad,invoice("unknown","license",null)],"USD").reason==="invalid_cost");
   check("valid retry after overflow",ledger(order,"USD").knownCents===max);
  }
 }
 for(const cents of [-1,0.5,NaN,Infinity,-Infinity,max+1,"1",true,undefined]){
  check("invalid monetary amount refused",ledger([invoice("bad","compute",cents)],"USD").reason==="invalid_cost");
 }
 const incomplete=ledger([invoice("max","compute",max),invoice("unknown","sip",null),invoice("zero","license",0)],"USD");
 check("unknown not zero even at safe maximum",incomplete.ok&&!incomplete.complete&&incomplete.knownCents===max&&incomplete.unknown.length===1&&incomplete.unknown[0]==="unknown"&&incomplete.totals.license===0);
 const uncertain=economics(incomplete,max,1);
 check("incomplete cost suppresses derived metrics",uncertain.ok&&uncertain.averageCostCents===null&&uncertain.marginCents===null&&uncertain.marginPct===null);
 const exact=economics(ledger([invoice("max","compute",max)],"USD"),max,1);
 check("maximum exact economics",exact.ok&&exact.averageCostCents===max&&exact.marginCents===0&&exact.marginPct===0);

 return tests;
}

export {ledger,economics,recommendPlacement,runEconomyTests};
