// R19/P0 isolated synthetic rehearsal, not an access resolver or live evidence.
// Dependencies are supplied by a trusted fixture; no discovery or network I/O.
// Missing/unknown dependencies fail closed; rollback: remove this lab module.
export function rehearseRecoveryAccess({domains,gateways}, options={}) {
 // Options are a trusted fixture record, but a misspelled option must not silently
 // omit a requested failure scenario. Do not accept inherited or accessor flags.
 if(!options||typeof options!=='object'||(Object.getPrototypeOf(options)!==Object.prototype&&Object.getPrototypeOf(options)!==null))throw Error('invalid_fixture');
 const allowed=new Set(['includeGatewayFailures','includeHostGatewayFailures','includeHostDomainFailures','includeDomainGatewayFailures','includeGatewayPairFailures','includeDomainPairFailures','includeHostPairGatewayFailures','includeHostGatewayPairFailures','includeHostPairDomainFailures','includeHostDomainGatewayFailures']);
 const flags=Object.create(null);
 for(const key of Reflect.ownKeys(options)){
  const descriptor=Object.getOwnPropertyDescriptor(options,key);
  if(!allowed.has(key)||!descriptor||!Object.hasOwn(descriptor,'value')||typeof descriptor.value!=='boolean')throw Error('invalid_fixture');
  flags[key]=descriptor.value;
 }
 const {includeGatewayFailures=false,includeHostGatewayFailures=false,includeHostDomainFailures=false,includeDomainGatewayFailures=false,includeGatewayPairFailures=false,includeDomainPairFailures=false,includeHostPairGatewayFailures=false,includeHostGatewayPairFailures=false,includeHostPairDomainFailures=false,includeHostDomainGatewayFailures=false}=flags;
 if(typeof includeGatewayFailures!=='boolean'||typeof includeHostGatewayFailures!=='boolean'||typeof includeHostDomainFailures!=='boolean'||typeof includeDomainGatewayFailures!=='boolean'||typeof includeGatewayPairFailures!=='boolean'||typeof includeDomainPairFailures!=='boolean')throw Error('invalid_fixture');
 const kinds=new Set(['host','network','power','dns','identity','storage','core','online-vault','other']);
 const validId=x=>typeof x==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(x);
 if(!Array.isArray(domains)||domains.length>64||!Array.isArray(gateways)||gateways.length>32)throw Error('invalid_fixture');
 const byId=new Map();
 for(const d of domains){
  if(!d||!validId(d.id)||!kinds.has(d.kind)||byId.has(d.id))throw Error('invalid_domain');
  byId.set(d.id,d.kind);
 }
 const hosts=[...byId].filter(([,kind])=>kind==='host').map(([id])=>id).sort();
 if(hosts.length!==3)throw Error('expected_three_hosts');
 const seen=new Set();
 const paths=[];
 for(const g of gateways){
  if(!g)throw Error('invalid_gateway');
  const {id,host,operator,agent,dependencies}=g;
  if(!validId(id)||seen.has(id)||byId.get(host)!=='host'||
     typeof operator!=='boolean'||typeof agent!=='boolean'||!Array.isArray(dependencies)||
     dependencies.length>64)throw Error('invalid_gateway');
  // Validate and use the same dense own-data snapshot. Instance includes/iterator
  // overrides, inherited indices and accessors cannot substitute dependencies.
  const snapshot=[], unique=new Set(), length=dependencies.length;
  for(let i=0;i<length;i++){
   const descriptor=Object.getOwnPropertyDescriptor(dependencies,String(i));
   if(!descriptor||!Object.hasOwn(descriptor,'value')||!byId.has(descriptor.value)||unique.has(descriptor.value))throw Error('invalid_gateway');
   unique.add(descriptor.value);
   snapshot.push(descriptor.value);
  }
  if(!unique.has(host))throw Error('invalid_gateway');
  seen.add(id);
  paths.push({id,host,operator,agent,dependencies:snapshot});
 }
 paths.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 const forbidden=[...byId].filter(([,kind])=>kind==='core'||kind==='online-vault').map(([id])=>id).sort();
 // Evaluate independent recovery with both online authorities unavailable, always.
 const scenarios=[[],...hosts.map(id=>[id])];
 for(let i=0;i<hosts.length;i++)for(let j=i+1;j<hosts.length;j++)scenarios.push([hosts[i],hosts[j]]);
 scenarios.push(hosts);
 const otherDomains=[...byId.keys()].sort().filter(id=>!hosts.includes(id)&&!forbidden.includes(id));
 for(const id of otherDomains)scenarios.push([id]);
 const evaluate=(failed,failedGateway,failedGateways)=>{
  const unavailable=new Set([...forbidden,...failed]);
  const reachable=paths.filter(g=>g.id!==failedGateway&&!failedGateways?.includes(g.id)&&g.dependencies.every(id=>!unavailable.has(id)));
  const row={failed:[...unavailable].sort(),operator:reachable.filter(g=>g.operator).map(g=>g.id),agent:reachable.filter(g=>g.agent).map(g=>g.id)};
  // Gateway IDs and dependency-domain IDs are separate namespaces.
  if(failedGateway!==undefined)row.failedGateway=failedGateway;
  if(failedGateways!==undefined)row.failedGateways=failedGateways;
  return row;
 };
 const rows=scenarios.map(failed=>evaluate(failed));
 if(includeGatewayFailures)for(const g of paths)rows.push(evaluate([],g.id));
 // Optional host/process pairs: retain redundant pairs as explicit controls.
 // Three hosts x at most 32 gateway processes bounds this addition to 96 rows.
 if(includeHostGatewayFailures)for(const host of hosts)for(const g of paths)rows.push(evaluate([host],g.id));
 // Optional correlated host/domain failures, at most 3 x (64 - 3) rows.
 if(includeHostDomainFailures)for(const host of hosts)for(const domain of otherDomains)rows.push(evaluate([host,domain]));
 // Optional non-host domain/process pairs, bounded by 61 x 32 rows.
 if(includeDomainGatewayFailures)for(const domain of otherDomains)for(const g of paths)rows.push(evaluate([domain],g.id));
 // Optional unordered process pairs, at most 32 x 31 / 2 = 496 rows.
 if(includeGatewayPairFailures)for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++)rows.push(evaluate([],undefined,[paths[i].id,paths[j].id]));
 // Optional unordered non-host dependency pairs, at most 61 x 60 / 2 = 1830 rows.
 if(includeDomainPairFailures)for(let i=0;i<otherDomains.length;i++)for(let j=i+1;j<otherDomains.length;j++)rows.push(evaluate([otherDomains[i],otherDomains[j]]));
 // Two failed hosts plus one gateway process: 3 x 32 = at most 96 extra rows.
 if(includeHostPairGatewayFailures)for(let i=0;i<hosts.length;i++)for(let j=i+1;j<hosts.length;j++)for(const g of paths)rows.push(evaluate([hosts[i],hosts[j]],g.id));
 // One host and two distinct failed processes: at most 3 x 496 = 1488 rows.
 if(includeHostGatewayPairFailures)for(const host of hosts)for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++)rows.push(evaluate([host],undefined,[paths[i].id,paths[j].id]));
 // Optional two hosts plus one non-host domain: at most 3 x 61 rows.
 if(includeHostPairDomainFailures)for(let i=0;i<hosts.length;i++)for(let j=i+1;j<hosts.length;j++)for(const domain of otherDomains)rows.push(evaluate([hosts[i],hosts[j],domain]));
 // Host, non-host dependency and recovery process: at most 3 x 61 x 32 rows.
 if(includeHostDomainGatewayFailures)for(const host of hosts)for(const domain of otherDomains)for(const g of paths)rows.push(evaluate([host,domain],g.id));
 return rows;
}
