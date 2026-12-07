// R19/P0 isolated synthetic rehearsal, not an access resolver or live evidence.
// Dependencies are supplied by a trusted fixture; no discovery or network I/O.
// Missing/unknown dependencies fail closed; rollback: remove this lab module.
export function rehearseRecoveryAccess({domains,gateways}, {includeGatewayFailures=false,includeHostGatewayFailures=false,includeHostDomainFailures=false,includeDomainGatewayFailures=false,includeDomainPairFailures=false,includeGatewayPairFailures=false}={}) {
 if(typeof includeGatewayFailures!=='boolean'||typeof includeHostGatewayFailures!=='boolean'||typeof includeHostDomainFailures!=='boolean'||typeof includeDomainGatewayFailures!=='boolean'||typeof includeDomainPairFailures!=='boolean'||typeof includeGatewayPairFailures!=='boolean')throw Error('invalid_fixture');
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
  if(!g||!validId(g.id)||seen.has(g.id)||byId.get(g.host)!=='host'||
     typeof g.operator!=='boolean'||typeof g.agent!=='boolean'||!Array.isArray(g.dependencies)||
     g.dependencies.length>64||new Set(g.dependencies).size!==g.dependencies.length||
     !g.dependencies.includes(g.host)||[...g.dependencies].some(id=>!byId.has(id)))throw Error('invalid_gateway');
  seen.add(g.id);
  paths.push({id:g.id,host:g.host,operator:g.operator,agent:g.agent,dependencies:[...g.dependencies]});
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
 // Distinct non-host dependency pairs; at most C(61,2) = 1830 additional rows.
 if(includeDomainPairFailures)for(let i=0;i<otherDomains.length;i++)for(let j=i+1;j<otherDomains.length;j++)rows.push(evaluate([otherDomains[i],otherDomains[j]]));
 // Distinct gateway process pairs (at most C(32,2) = 496), separate from domain IDs.
 if(includeGatewayPairFailures)for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++)rows.push(evaluate([],undefined,[paths[i].id,paths[j].id]));
 return rows;
}
