import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseRecoveryAccess} from './recovery-failure-matrix.mjs';
const fixture=()=>({domains:[...['h1','h2','h3'].map(id=>({id,kind:'host'})),{id:'isp',kind:'network'},{id:'core',kind:'core'},{id:'vault',kind:'online-vault'}],gateways:[
 {id:'g1',host:'h1',operator:true,agent:true,dependencies:['h1','isp']},
 {id:'g2',host:'h2',operator:true,agent:false,dependencies:['h2','isp']},
 {id:'g3',host:'h3',operator:false,agent:true,dependencies:['h3','isp']}
]});
const row=(rows,...ids)=>rows.find(x=>x.failed.join(',')===['core','vault',...ids].sort().join(','));
test('baseline, each host, every host pair, all hosts and shared ISP',()=>{
 const rows=rehearseRecoveryAccess(fixture());
 assert.equal(rows.length,9);
 assert.deepEqual(row(rows).operator,['g1','g2']);assert.deepEqual(row(rows).agent,['g1','g3']);
 assert.deepEqual(row(rows,'h1').operator,['g2']);assert.deepEqual(row(rows,'h1').agent,['g3']);
 assert.deepEqual(row(rows,'h2').operator,['g1']);assert.deepEqual(row(rows,'h2').agent,['g1','g3']);
 assert.deepEqual(row(rows,'h3').operator,['g1','g2']);assert.deepEqual(row(rows,'h3').agent,['g1']);
 assert.deepEqual(row(rows,'h1','h2').operator,[]);assert.deepEqual(row(rows,'h1','h2').agent,['g3']);
 assert.deepEqual(row(rows,'h1','h3').operator,['g2']);assert.deepEqual(row(rows,'h1','h3').agent,[]);
 assert.deepEqual(row(rows,'h2','h3').operator,['g1']);assert.deepEqual(row(rows,'h2','h3').agent,['g1']);
 for(const r of [row(rows,'h1','h2','h3'),row(rows,'isp')]){assert.deepEqual(r.operator,[]);assert.deepEqual(r.agent,[]);}
});
test('a path requiring online core or vault is not independent',()=>{
 const f=fixture();f.gateways[0].dependencies.push('core');f.gateways[1].dependencies.push('vault');
 const r=row(rehearseRecoveryAccess(f));assert.deepEqual(r.operator,[]);assert.deepEqual(r.agent,['g3']);
});
test('reject unknown, missing-host, duplicate dependencies and duplicate gateway',()=>{
 for(const modify of [f=>f.gateways[0].dependencies.push('unknown'),f=>f.gateways[0].dependencies.length++,f=>f.gateways[0].dependencies=['isp'],f=>f.gateways[0].dependencies.push('h1'),f=>f.gateways.push(f.gateways[0]),f=>f.domains.push(f.domains[0])]){
  const f=fixture();modify(f);assert.throws(()=>rehearseRecoveryAccess(f),/invalid_/);
 }
});
test('deterministic output, no mutation, empty access is explicit',()=>{
 const f=fixture(),before=structuredClone(f),rows=rehearseRecoveryAccess(f);assert.deepEqual(f,before);
 f.domains.reverse();f.gateways.reverse();assert.deepEqual(rehearseRecoveryAccess(f),rows);
 f.gateways=[];for(const r of rehearseRecoveryAccess(f)){assert.deepEqual(r.operator,[]);assert.deepEqual(r.agent,[]);}
});

const gatewayFixture=()=>({domains:[...['h1','h2','h3'].map(id=>({id,kind:'host'})),{id:'core',kind:'core'},{id:'vault',kind:'online-vault'}],gateways:[
 {id:'h1',host:'h1',operator:true,agent:true,dependencies:['h1']},
 {id:'g2',host:'h1',operator:true,agent:false,dependencies:['h1']},
 {id:'g3',host:'h3',operator:false,agent:true,dependencies:['h3']},
 {id:'blocked',host:'h2',operator:true,agent:true,dependencies:['h2','vault']}
]});
test('gateway outages are opt-in and do not alter domain scenarios',()=>{
 const f=gatewayFixture(),old=rehearseRecoveryAccess(f),rows=rehearseRecoveryAccess(f,{includeGatewayFailures:true});
 assert.equal(old.length,8);assert.deepEqual(rows.slice(0,old.length),old);
 assert.equal(rows.length,12);assert.deepEqual(rows.slice(8).map(x=>x.failedGateway),['blocked','g2','g3','h1']);
});
test('gateway failure leaves colocated path alive and cannot enable vault-dependent access',()=>{
 const f=gatewayFixture(),rows=rehearseRecoveryAccess(f,{includeGatewayFailures:true});
 const get=id=>rows.find(x=>x.failedGateway===id);
 assert.deepEqual(get('h1'),{failed:['core','vault'],operator:['g2'],agent:['g3'],failedGateway:'h1'});
 assert.deepEqual(get('g2').operator,['h1']);assert.deepEqual(get('g3').agent,['h1']);
 assert.deepEqual(get('blocked').operator,['g2','h1']);
 assert.ok(rows.every(x=>!x.operator.includes('blocked')&&!x.agent.includes('blocked')));
});
test('stable ordering, no fixture mutation and empty gateways',()=>{
 const f=gatewayFixture(),copy=structuredClone(f),options={includeGatewayFailures:true};
 const rows=rehearseRecoveryAccess(f,options);assert.deepEqual(f,copy);
 f.gateways.reverse();f.domains.reverse();assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 f.gateways=[];assert.equal(rehearseRecoveryAccess(f,options).length,8);
 assert.throws(()=>rehearseRecoveryAccess(f,{includeGatewayFailures:1}),/invalid_fixture/);
});

test('one process loss is narrower than a shared dependency failure',()=>{
 const rows=rehearseRecoveryAccess(fixture(),{includeGatewayFailures:true});
 const shared=rows.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.includes('isp'));
 assert.deepEqual(shared,{failed:['core','isp','vault'],operator:[],agent:[]});
 assert.deepEqual(rows.find(x=>x.failedGateway==='g1'),{
  failed:['core','vault'],operator:['g2'],agent:['g3'],failedGateway:'g1'
 });
});

test('host plus gateway process failure exposes remaining-path loss',()=>{
 const f=fixture(),single=rehearseRecoveryAccess(f,{includeGatewayFailures:true});
 const rows=rehearseRecoveryAccess(f,{includeGatewayFailures:true,includeHostGatewayFailures:true});
 assert.deepEqual(rows.slice(0,single.length),single);
 const combined=rows.slice(single.length);
 assert.equal(combined.length,9);
 const get=(host,gateway)=>combined.find(x=>x.failed.includes(host)&&x.failedGateway===gateway);
 assert.deepEqual(get('h1','g2'),{failed:['core','h1','vault'],operator:[],agent:['g3'],failedGateway:'g2'});
 assert.deepEqual(get('h1','g3'),{failed:['core','h1','vault'],operator:['g2'],agent:[],failedGateway:'g3'});
 assert.deepEqual(get('h1','g1'),{failed:['core','h1','vault'],operator:['g2'],agent:['g3'],failedGateway:'g1'});
 for(const host of ['h1','h2','h3'])for(const g of f.gateways){
  const only=row(single,host),pair=get(host,g.id);
  assert.deepEqual(pair.operator,only.operator.filter(id=>id!==g.id));
  assert.deepEqual(pair.agent,only.agent.filter(id=>id!==g.id));
 }
 f.domains.reverse();f.gateways.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,{includeGatewayFailures:true,includeHostGatewayFailures:true}),rows);
});
test('combined rows are independently opt-in, bounded and preserve forbidden dependencies',()=>{
 const f=gatewayFixture(),baseline=rehearseRecoveryAccess(f);
 const rows=rehearseRecoveryAccess(f,{includeHostGatewayFailures:true});
 assert.deepEqual(rows.slice(0,baseline.length),baseline);
 assert.equal(rows.length,baseline.length+12);
 assert.ok(rows.every(x=>!x.operator.includes('blocked')&&!x.agent.includes('blocked')));
 const sameId=rows.find(x=>x.failed.includes('h1')&&x.failedGateway==='h1');
 assert.deepEqual(sameId,{failed:['core','h1','vault'],operator:[],agent:['g3'],failedGateway:'h1'});
 f.gateways=Array.from({length:32},(_,i)=>({id:'g'+i,host:'h1',operator:true,agent:false,dependencies:['h1']}));
 assert.equal(rehearseRecoveryAccess(f,{includeHostGatewayFailures:true}).length,baseline.length+96);
 f.gateways=[];assert.deepEqual(rehearseRecoveryAccess(f,{includeHostGatewayFailures:true}),rehearseRecoveryAccess(f));
 assert.throws(()=>rehearseRecoveryAccess(f,{includeHostGatewayFailures:1}),/invalid_fixture/);
});

test('combined rehearsal refuses malformed domain and gateway identity or role metadata',()=>{
 const options={includeGatewayFailures:true,includeHostGatewayFailures:true};
 const refuse=(change,error)=>{
  const f=fixture();change(f);const before=structuredClone(f);
  assert.throws(()=>rehearseRecoveryAccess(f,options),error);
  assert.deepEqual(f,before);
 };
 for(const id of ['', 'A', '1host', 'a_b', 'a\n', 'a/b', 'a'.repeat(65), 7, null]){
  refuse(f=>{f.domains[3].id=id},/invalid_domain/);
  refuse(f=>{f.gateways[0].id=id},/invalid_gateway/);
 }
 for(const kind of ['', 'HOST', 'gateway', null, 1])refuse(f=>{f.domains[3].kind=kind},/invalid_domain/);
 for(const key of ['operator','agent'])for(const value of [0,1,'false',null,undefined]){
  refuse(f=>{f.gateways[0][key]=value},/invalid_gateway/);
 }
 for(const host of ['isp','core','vault','unknown'])refuse(f=>{f.gateways[0].host=host;f.gateways[0].dependencies=[host]},/invalid_gateway/);
 refuse(f=>{f.domains[2].kind='other'},/expected_three_hosts/);
 refuse(f=>{f.domains.push({id:'h4',kind:'host'})},/expected_three_hosts/);
 const f=fixture(),long='a'.repeat(64);
 f.domains[3].id=long;for(const g of f.gateways)g.dependencies[1]=long;
 f.gateways[0].id='b'.repeat(64);
 const rows=rehearseRecoveryAccess(f,options);
 assert.ok(rows[0].operator.includes(f.gateways[0].id));
 assert.deepEqual(rows.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.includes(long)).operator,[]);
 assert.ok(rows.some(x=>x.failedGateway===f.gateways[0].id));
});

test('host and dependency outages remove independent paths without changing legacy rows',()=>{
 const f=fixture();f.domains.push({id:'power',kind:'power'});
 f.gateways[1].dependencies=['h2','power'];f.gateways[2].dependencies=['h3'];
 const before=structuredClone(f),oldOptions={includeGatewayFailures:true,includeHostGatewayFailures:true};
 const old=rehearseRecoveryAccess(f,oldOptions),options={...oldOptions,includeHostDomainFailures:true};
 const rows=rehearseRecoveryAccess(f,options),combined=rows.slice(old.length);
 assert.deepEqual(rows.slice(0,old.length),old);assert.equal(combined.length,6);
 const find=(list,...failed)=>list.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.join(',')===['core','vault',...failed].sort().join(','));
 assert.deepEqual(find(combined,'h2','isp'),{failed:['core','h2','isp','vault'],operator:[],agent:['g3']});
 assert.deepEqual(find(combined,'h3','power'),{failed:['core','h3','power','vault'],operator:['g1'],agent:['g1']});
 for(const host of ['h1','h2','h3'])for(const domain of ['isp','power']){
  const a=find(old,host),b=find(old,domain),pair=find(combined,host,domain);
  for(const role of ['operator','agent'])assert.deepEqual(pair[role],a[role].filter(id=>b[role].includes(id)));
 }
 assert.deepEqual(f,before);f.domains.reverse();f.gateways.reverse();assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 assert.deepEqual(rehearseRecoveryAccess(f,{...oldOptions,includeHostDomainFailures:false}),old);
});
test('host-domain cross-product is bounded and excludes permanently unavailable authorities',()=>{
 const f=fixture();f.domains=f.domains.filter(d=>d.kind==='host');f.gateways=[];
 const options={includeHostDomainFailures:true};
 assert.deepEqual(rehearseRecoveryAccess(f,options),rehearseRecoveryAccess(f));
 for(let i=0;i<61;i++)f.domains.push({id:'d'+i,kind:'network'});
 const old=rehearseRecoveryAccess(f),rows=rehearseRecoveryAccess(f,options);
 assert.equal(rows.length-old.length,183);assert.equal(new Set(rows.map(x=>x.failed.join(','))).size,rows.length);
 assert.ok(rows.every(x=>x.operator.length===0&&x.agent.length===0));
 for(const invalid of [1,null,'true',{}])assert.throws(()=>rehearseRecoveryAccess(f,{includeHostDomainFailures:invalid}),/invalid_fixture/);
});

test('dependency plus gateway process loss is opt-in and intersects surviving paths',()=>{
 const f=gatewayFixture();
 f.domains.push({id:'power',kind:'power'},{id:'dns',kind:'dns'});
 f.gateways.find(g=>g.id==='g2').dependencies.push('power');
 f.gateways.find(g=>g.id==='g3').dependencies.push('dns');
 const baselineOptions={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true};
 const options={...baselineOptions,includeDomainGatewayFailures:true};
 const before=structuredClone(f),old=rehearseRecoveryAccess(f,baselineOptions),rows=rehearseRecoveryAccess(f,options);
 assert.deepEqual(rows.slice(0,old.length),old);
 const pairs=rows.slice(old.length);
 assert.equal(pairs.length,8);
 const get=(domain,gateway)=>pairs.find(x=>x.failed.includes(domain)&&x.failedGateway===gateway);
 assert.deepEqual(get('power','h1'),{failed:['core','power','vault'],operator:[],agent:['g3'],failedGateway:'h1'});
 for(const domain of ['dns','power'])for(const gateway of f.gateways){
  const a=old.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.includes(domain));
  const b=old.find(x=>x.failedGateway===gateway.id&&x.failed.length===2);
  const pair=get(domain,gateway.id);
  for(const role of ['operator','agent'])assert.deepEqual(pair[role],a[role].filter(id=>b[role].includes(id)));
 }
 assert.deepEqual(f,before);
 f.gateways.reverse();f.domains.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 assert.deepEqual(rehearseRecoveryAccess(f,{...options,includeDomainGatewayFailures:false}),old);
});
test('dependency and process cross-product is bounded and validates the switch',()=>{
 const f={domains:['h1','h2','h3'].map(id=>({id,kind:'host'})),gateways:[]};
 const opts={includeDomainGatewayFailures:true};
 for(let i=0;i<61;i++)f.domains.push({id:'d'+i,kind:'network'});
 assert.deepEqual(rehearseRecoveryAccess(f,opts),rehearseRecoveryAccess(f));
 for(let i=0;i<32;i++)f.gateways.push({id:'g'+i,host:'h1',dependencies:['h1'],operator:true,agent:false});
 const old=rehearseRecoveryAccess(f),pairs=rehearseRecoveryAccess(f,opts).slice(old.length);
 assert.equal(pairs.length,1952);
 assert.equal(new Set(pairs.map(x=>JSON.stringify([x.failed,x.failedGateway]))).size,1952);
 assert.ok(pairs.every(x=>x.operator.length===31&&x.agent.length===0&&!x.operator.includes(x.failedGateway)));
 for(const value of [1,'true',null,{}])assert.throws(()=>rehearseRecoveryAccess(f,{includeDomainGatewayFailures:value}),/invalid_fixture/);
});

test('domain and gateway process outages keep equal identifiers independent',()=>{
 const f={domains:[...['h1','h2','h3'].map(id=>({id,kind:'host'})),{id:'dns',kind:'dns'},{id:'core',kind:'core'},{id:'vault',kind:'online-vault'}],gateways:[
  {id:'dns',host:'h1',operator:true,agent:false,dependencies:['h1']},
  {id:'dependent',host:'h2',operator:false,agent:true,dependencies:['h2','dns']},
  {id:'independent',host:'h3',operator:false,agent:true,dependencies:['h3']},
  {id:'blocked',host:'h3',operator:true,agent:true,dependencies:['h3','vault']}
 ]};
 const opts={includeGatewayFailures:true,includeDomainGatewayFailures:true};
 const before=structuredClone(f),rows=rehearseRecoveryAccess(f,opts);
 const get=(failed,failedGateway)=>{const found=rows.filter(x=>JSON.stringify(x.failed)===JSON.stringify(failed)&&x.failedGateway===failedGateway);assert.equal(found.length,1);return found[0]};
 const authorities=['core','vault'],domain=['core','dns','vault'];
 assert.deepEqual(get(domain,undefined),{failed:domain,operator:['dns'],agent:['independent']});
 assert.deepEqual(get(authorities,'dns'),{failed:authorities,operator:[],agent:['dependent','independent'],failedGateway:'dns'});
 assert.deepEqual(get(domain,'dns'),{failed:domain,operator:[],agent:['independent'],failedGateway:'dns'});
 assert.deepEqual(get(domain,'dependent'),{failed:domain,operator:['dns'],agent:['independent'],failedGateway:'dependent'});
 assert.deepEqual(get(domain,'independent'),{failed:domain,operator:['dns'],agent:[],failedGateway:'independent'});
 assert.deepEqual(get(domain,'blocked'),{failed:domain,operator:['dns'],agent:['independent'],failedGateway:'blocked'});
 assert.deepEqual(f,before);
});

test('two gateway process outages are opt-in and preserve independent domain identities',()=>{
 const f=gatewayFixture(),before=structuredClone(f);
 const oldOptions={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true};
 const baseline=rehearseRecoveryAccess(f,oldOptions);
 const options={...oldOptions,includeGatewayPairFailures:true};
 const rows=rehearseRecoveryAccess(f,options),pairs=rows.slice(baseline.length);
 assert.deepEqual(rows.slice(0,baseline.length),baseline);
 assert.equal(pairs.length,6);
 assert.deepEqual(pairs.find(x=>x.failedGateways.join(',')==='g2,h1'),{failed:['core','vault'],operator:[],agent:['g3'],failedGateways:['g2','h1']});
 for(const pair of pairs){
  const [a,b]=pair.failedGateways.map(id=>baseline.find(x=>x.failedGateway===id&&x.failed.length===2));
  for(const role of ['operator','agent'])assert.deepEqual(pair[role],a[role].filter(id=>b[role].includes(id)));
 }
 assert.deepEqual(f,before);
 f.gateways.reverse();f.domains.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 assert.deepEqual(rehearseRecoveryAccess(f,{...options,includeGatewayPairFailures:false}),baseline);
});
test('gateway pairs are unique, bounded and boolean-controlled',()=>{
 const f=gatewayFixture(),opts={includeGatewayPairFailures:true};
 for(const n of [0,1,32]){
  f.gateways=Array.from({length:n},(_,i)=>({id:'g'+i,host:'h1',operator:true,agent:false,dependencies:['h1']}));
  const baseline=rehearseRecoveryAccess(f),pairs=rehearseRecoveryAccess(f,opts).slice(baseline.length);
  assert.equal(pairs.length,n*(n-1)/2||0);
  assert.equal(new Set(pairs.map(x=>x.failedGateways.join(','))).size,pairs.length);
  assert.ok(pairs.every(x=>x.operator.length===n-2&&x.agent.length===0&&x.failedGateways.every(id=>!x.operator.includes(id))));
 }
 for(const value of [0,null,'true',{}])assert.throws(()=>rehearseRecoveryAccess(f,{includeGatewayPairFailures:value}),/invalid_fixture/);
});

test('all outage switches compose independently without duplicate scenario identities',()=>{
 const f={domains:[{id:'h1',kind:'host'},{id:'h2',kind:'host'},{id:'h3',kind:'host'},
  {id:'dns',kind:'dns'},{id:'power',kind:'power'},{id:'core',kind:'core'},{id:'vault',kind:'online-vault'}],gateways:[
  {id:'dns',host:'h1',operator:true,agent:false,dependencies:['h1','power']},
  {id:'h2',host:'h2',operator:false,agent:true,dependencies:['h2','dns']},
  {id:'both',host:'h3',operator:true,agent:true,dependencies:['h3']},
  {id:'blocked',host:'h1',operator:true,agent:true,dependencies:['h1','core']}
 ]};
 const keys=['includeGatewayFailures','includeHostGatewayFailures','includeHostDomainFailures','includeDomainGatewayFailures','includeGatewayPairFailures'];
 const baseline=rehearseRecoveryAccess(f),individual=keys.map(key=>rehearseRecoveryAccess(f,{[key]:true}).slice(baseline.length));
 assert.deepEqual(individual.map(rows=>rows.length),[4,12,6,8,6]);
 const before=structuredClone(f);
 for(let mask=0;mask<32;mask++){
  const options=Object.fromEntries(keys.map((key,i)=>[key,!!(mask&(1<<i))]));
  const expected=baseline.concat(...individual.filter((_,i)=>mask&(1<<i)));
  const actual=rehearseRecoveryAccess(f,options);
  assert.deepEqual(actual,expected);
  const ids=actual.map(row=>JSON.stringify([row.failed,row.failedGateway??null,row.failedGateways??null]));
  assert.equal(new Set(ids).size,actual.length);
  for(const row of actual)for(const role of ['operator','agent']){
   const paths=f.gateways.filter(g=>g[role]&&!g.dependencies.some(d=>row.failed.includes(d))&&g.id!==row.failedGateway&&!row.failedGateways?.includes(g.id));
   assert.deepEqual(row[role],paths.map(g=>g.id).sort());
  }
 }
 assert.deepEqual(f,before);
});

test('maximum simultaneous outage families retain every exact scenario and role path',()=>{
 const hosts=['h1','h2','h3'];
 const options={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true,includeGatewayPairFailures:true};
 for(const authorities of [[],['core','vault']]){
  const other=Array.from({length:61-authorities.length},(_,i)=>'d'+String(i).padStart(2,'0'));
  const domains=[...hosts.map(id=>({id,kind:'host'})),...other.map(id=>({id,kind:'network'})),...authorities.map(id=>({id,kind:id==='core'?'core':'online-vault'}))];
  const gateways=Array.from({length:32},(_,i)=>{
   const host=hosts[i%3];return {id:other[i],host,operator:i%2===0,agent:i%3!==0,dependencies:[host,other[(i+1)%other.length],...(authorities.length&&i%5===0?[authorities[i%2]]:[])]};
  });
  const f={domains,gateways},before=structuredClone(f),expected=new Map();
  const key=(failed,one,two)=>JSON.stringify([failed,one??null,two??null]);
  const add=(failures,one,two)=>{
   const failed=[...authorities,...failures].sort(),id=key(failed,one,two);
   assert.ok(!expected.has(id));
   const alive=gateways.filter(g=>!g.dependencies.some(d=>failed.includes(d))&&g.id!==one&&!two?.includes(g.id));
   expected.set(id,{failed,operator:alive.filter(g=>g.operator).map(g=>g.id).sort(),agent:alive.filter(g=>g.agent).map(g=>g.id).sort(),...(one!==undefined?{failedGateway:one}:{}),...(two?{failedGateways:two}:{})});
  };
  for(let mask=0;mask<8;mask++)add(hosts.filter((_,i)=>mask&(1<<i)));
  for(const d of other)add([d]);
  for(const g of gateways){add([],g.id);for(const h of hosts)add([h],g.id);for(const d of other)add([d],g.id);}
  for(const h of hosts)for(const d of other)add([h,d]);
  for(let i=0;i<gateways.length;i++)for(let j=i+1;j<gateways.length;j++)add([],undefined,[gateways[i].id,gateways[j].id].sort());
  const rows=rehearseRecoveryAccess(f,options);
  assert.equal(rows.length,authorities.length?2756:2828);
  assert.equal(rows.length,expected.size);
  for(const row of rows){const id=key(row.failed,row.failedGateway,row.failedGateways);assert.ok(expected.has(id));assert.deepEqual(row,expected.get(id));expected.delete(id);}
  assert.equal(expected.size,0);assert.deepEqual(f,before);
  assert.deepEqual(rehearseRecoveryAccess({domains:[...domains].reverse(),gateways:[...gateways].reverse()},options),rows);
 }
});
