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

test('two process failures intersect independent recovery paths without failing their hosts',()=>{
 const f=gatewayFixture(),before=structuredClone(f);
 const oldOptions={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true};
 const options={...oldOptions,includeGatewayPairFailures:true};
 const old=rehearseRecoveryAccess(f,oldOptions),rows=rehearseRecoveryAccess(f,options),pairs=rows.slice(old.length);
 assert.deepEqual(rows.slice(0,old.length),old);
 assert.equal(pairs.length,6);
 assert.deepEqual(pairs.map(x=>x.failedGateways),[['blocked','g2'],['blocked','g3'],['blocked','h1'],['g2','g3'],['g2','h1'],['g3','h1']]);
 assert.deepEqual(pairs[4],{failed:['core','vault'],operator:[],agent:['g3'],failedGateways:['g2','h1']});
 for(const pair of pairs){
  const [a,b]=pair.failedGateways.map(id=>old.find(x=>x.failedGateway===id&&x.failed.length===2));
  assert.deepEqual(pair.failed,['core','vault']);
  assert.ok(!Object.hasOwn(pair,'failedGateway'));
  for(const role of ['operator','agent'])assert.deepEqual(pair[role],a[role].filter(id=>b[role].includes(id)));
 }
 assert.deepEqual(f,before);f.domains.reverse();f.gateways.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 assert.deepEqual(rehearseRecoveryAccess(f,{...options,includeGatewayPairFailures:false}),old);
});
test('process pairs are unique, bounded, independently opt-in and validate the option',()=>{
 const f=gatewayFixture(),options={includeGatewayPairFailures:true};
 for(const n of [0,1,2,32]){
  f.gateways=Array.from({length:n},(_,i)=>({id:'g'+i,host:'h1',dependencies:['h1'],operator:true,agent:false}));
  const old=rehearseRecoveryAccess(f),pairs=rehearseRecoveryAccess(f,options).slice(old.length);
  assert.equal(pairs.length,n*(n-1)/2||0);
  assert.equal(new Set(pairs.map(x=>JSON.stringify(x.failedGateways))).size,pairs.length);
  assert.ok(pairs.every(x=>x.operator.length===n-2&&x.agent.length===0&&x.failedGateways.every(id=>!x.operator.includes(id))));
 }
 for(const value of [1,'true',null,{}])assert.throws(()=>rehearseRecoveryAccess(f,{includeGatewayPairFailures:value}),/invalid_fixture/);
});

test('two non-host dependencies fail together, without changing existing scenarios',()=>{
 const f={domains:[
  {id:'h1',kind:'host'},{id:'h2',kind:'host'},{id:'h3',kind:'host'},
  {id:'core',kind:'core'},{id:'vault',kind:'online-vault'},
  {id:'isp',kind:'network'},{id:'power',kind:'power'},{id:'dns',kind:'dns'}
 ],gateways:[
  {id:'g1',host:'h1',dependencies:['h1','isp'],operator:true,agent:true},
  {id:'g2',host:'h2',dependencies:['h2','power'],operator:true,agent:false},
  {id:'g3',host:'h3',dependencies:['h3','dns'],operator:false,agent:true},
  {id:'dns',host:'h3',dependencies:['h3','core'],operator:true,agent:true}
 ]};
 const oldOptions={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true,includeGatewayPairFailures:true};
 const options={...oldOptions,includeDomainPairFailures:true},before=JSON.parse(JSON.stringify(f));
 const old=rehearseRecoveryAccess(f,oldOptions),rows=rehearseRecoveryAccess(f,options),pairs=rows.slice(old.length);
 assert.deepEqual(rows.slice(0,old.length),old);
 assert.deepEqual(pairs,[
  {failed:['core','dns','isp','vault'],operator:['g2'],agent:[]},
  {failed:['core','dns','power','vault'],operator:['g1'],agent:['g1']},
  {failed:['core','isp','power','vault'],operator:[],agent:['g3']}
 ]);
 assert.deepEqual(f,before);f.domains.reverse();f.gateways.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,options),rows);
 assert.deepEqual(rehearseRecoveryAccess(f,{...options,includeDomainPairFailures:false}),old);
});
test('dependency pairs are bounded, unique, independently opt-in and strictly boolean',()=>{
 const f={domains:['h1','h2','h3'].map(id=>({id,kind:'host'})),gateways:[]};
 const hosts=f.domains.slice();
 for(const n of [0,1,2,61]){
  f.domains=[...hosts,...Array.from({length:n},(_,i)=>({id:'d'+String(i).padStart(2,'0'),kind:'network'}))];
  f.gateways=Array.from({length:Math.min(n,32)},(_,i)=>({id:'g'+i,host:'h1',dependencies:['h1',f.domains[i+3].id],operator:true,agent:i%2===0}));
  const old=rehearseRecoveryAccess(f),rows=rehearseRecoveryAccess(f,{includeDomainPairFailures:true}),pairs=rows.slice(old.length);
  assert.deepEqual(rows.slice(0,old.length),old);
  assert.equal(pairs.length,n*(n-1)/2||0);
  assert.equal(new Set(pairs.map(x=>JSON.stringify(x.failed))).size,pairs.length);
  for(const pair of pairs){
   assert.equal(pair.failed.length,2);
   assert.ok(pair.failed.every(id=>id.startsWith('d')));
   const surviving=f.gateways.filter(g=>g.dependencies.every(id=>!pair.failed.includes(id))).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
   assert.deepEqual(pair.operator,surviving.map(g=>g.id));
   assert.deepEqual(pair.agent,surviving.filter(g=>g.agent).map(g=>g.id));
  }
 }
 for(const value of [1,'true',null,{}])assert.throws(()=>rehearseRecoveryAccess(f,{includeDomainPairFailures:value}),/invalid_fixture/);
});

test('recovery options reject misspellings, inheritance and accessors instead of omitting scenarios',()=>{
 const f={domains:['h1','h2','h3'].map(id=>({id,kind:'host'})),gateways:[{id:'g1',host:'h1',dependencies:['h1'],operator:true,agent:true}]};
 const defaultRows=rehearseRecoveryAccess(f);
 assert.deepEqual(rehearseRecoveryAccess(f,{}),defaultRows);
 assert.deepEqual(rehearseRecoveryAccess(f,Object.create(null)),defaultRows);
 const enabled=Object.assign(Object.create(null),{includeGatewayFailures:true});
 assert.deepEqual(rehearseRecoveryAccess(f,enabled),rehearseRecoveryAccess(f,{includeGatewayFailures:true}));
 assert.equal(rehearseRecoveryAccess(f,enabled).length,defaultRows.length+1);
 let getterCalls=0;
 const accessor={get includeGatewayFailures(){getterCalls++;return true;}};
 for(const bad of [null,false,1,'true',[],{includeGatewayFailure:true},{includeGatewayFailures:undefined},
  {includeDomainPairFailures:0},{[Symbol('flag')]:true},Object.create({includeGatewayFailures:true}),accessor]){
  assert.throws(()=>rehearseRecoveryAccess(f,bad),/invalid_fixture/);
 }
 assert.equal(getterCalls,0);
});

test('two failed hosts and one process expose the last recovery path, independently opt-in',()=>{
 const opts={includeHostPairGatewayFailures:true};
 for(const n of [0,1,3,32]){
  const f=fixture();
  f.gateways=Array.from({length:n},(_,i)=>({id:'g'+String(i).padStart(2,'0'),host:'h'+(i%3+1),dependencies:['h'+(i%3+1),'isp'],operator:i%2===0,agent:true}));
  const before=JSON.stringify(f),old=rehearseRecoveryAccess(f),rows=rehearseRecoveryAccess(f,opts),extra=rows.slice(old.length);
  assert.deepEqual(rows.slice(0,old.length),old);
  assert.equal(extra.length,3*n);
  assert.equal(new Set(extra.map(x=>JSON.stringify([x.failed,x.failedGateway]))).size,extra.length);
  for(const pair of extra){
   assert.equal(pair.failed.filter(id=>/^h[123]$/.test(id)).length,2);
   assert.ok(pair.failed.includes('core')&&pair.failed.includes('vault'));
   const surviving=f.gateways.filter(g=>g.id!==pair.failedGateway&&g.dependencies.every(id=>!pair.failed.includes(id)));
   assert.deepEqual(pair.operator,surviving.filter(g=>g.operator).map(g=>g.id));
   assert.deepEqual(pair.agent,surviving.map(g=>g.id));
  }
  assert.equal(JSON.stringify(f),before);
  f.domains.reverse();f.gateways.reverse();
  assert.deepEqual(rehearseRecoveryAccess(f,opts),rows);
  assert.deepEqual(rehearseRecoveryAccess(f,{includeHostPairGatewayFailures:false}),old);
 }
 for(const bad of [0,1,null,undefined,'true',{}])assert.throws(()=>rehearseRecoveryAccess(fixture(),{includeHostPairGatewayFailures:bad}),/invalid_fixture/);
});

test('all recovery failure options compose at maximum fixture size with exact independent oracle',()=>{
 const hosts=['h1','h2','h3'],other=Array.from({length:59},(_,i)=>'d'+String(i).padStart(2,'0'));
 const domains=[...hosts.map(id=>({id,kind:'host'})),...other.map(id=>({id,kind:'network'})),{id:'core',kind:'core'},{id:'vault',kind:'online-vault'}];
 const gateways=Array.from({length:32},(_,i)=>({id:i===1?'h1':'g'+String(i).padStart(2,'0'),host:hosts[i%3],operator:i%2===0,agent:i%3!==0,
  dependencies:[hosts[i%3],other[i],...(i%5===0?['core']:i%7===0?['vault']:[])]}));
 const f={domains,gateways},options={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true,includeGatewayPairFailures:true,includeDomainPairFailures:true,includeHostPairGatewayFailures:true,includeHostGatewayPairFailures:true,includeHostPairDomainFailures:true};
 const pairs=xs=>xs.flatMap((x,i)=>xs.slice(i+1).map(y=>[x,y]));
 const ids=gateways.map(g=>g.id).sort();
 const expected=new Map();
 const key=(ds,gs)=>JSON.stringify([ds.slice().sort(),gs.slice().sort()]);
 const add=(ds=[],gs=[])=>{
  const failed=['core','vault',...ds].sort(),k=key(failed,gs);
  assert.ok(!expected.has(k));
  const live=gateways.filter(g=>!gs.includes(g.id)&&!g.dependencies.some(d=>failed.includes(d)));
  expected.set(k,[live.filter(g=>g.operator).map(g=>g.id).sort(),live.filter(g=>g.agent).map(g=>g.id).sort()]);
 };
 add();for(const h of hosts)add([h]);for(const pair of pairs(hosts))add(pair);add(hosts);
 for(const d of other)add([d]);
 for(const g of ids)add([],[g]);
 for(const h of hosts){for(const g of ids)add([h],[g]);for(const d of other)add([h,d]);}
 for(const d of other)for(const g of ids)add([d],[g]);
 for(const pair of pairs(ids))add([],pair);
 for(const pair of pairs(other))add(pair);
 for(const pair of pairs(hosts))for(const g of ids)add(pair,[g]);
 for(const h of hosts)for(const pair of pairs(ids))add([h],pair);
 for(const pair of pairs(hosts))for(const d of other)add([...pair,d]);
 const rows=rehearseRecoveryAccess(f,options);
 assert.equal(rows.length,67+32+96+177+1888+496+1711+96+1488+177);
 assert.equal(rows.length,expected.size);
 for(const r of rows){
  const gs=r.failedGateways??(Object.hasOwn(r,'failedGateway')?[r.failedGateway]:[]);
  const k=key(r.failed,gs);
  assert.ok(expected.has(k),'missing or duplicated scenario '+k);
  assert.deepEqual([r.operator,r.agent],expected.get(k));
  expected.delete(k);
 }
 assert.equal(expected.size,0);
 assert.deepEqual(rehearseRecoveryAccess({domains:domains.slice().reverse(),gateways:gateways.slice().reverse()},options),rows);
});

test('each of the 512 recovery option subsets selects exactly its own ordered scenario families',()=>{
 const f=fixture();f.domains.push({id:'power',kind:'power'});
 f.gateways[1].dependencies.push('power');
 const names=['includeGatewayFailures','includeHostGatewayFailures','includeHostDomainFailures','includeDomainGatewayFailures','includeGatewayPairFailures','includeDomainPairFailures','includeHostPairGatewayFailures','includeHostGatewayPairFailures','includeHostPairDomainFailures'];
 const baseline=rehearseRecoveryAccess(f);
 const families=names.map(name=>{
  const rows=rehearseRecoveryAccess(f,{[name]:true});
  assert.deepEqual(rows.slice(0,baseline.length),baseline);
  return rows.slice(baseline.length);
 });
 assert.deepEqual(families.map(rows=>rows.length),[3,9,6,6,3,1,9,9,6]);
 const before=structuredClone(f);
 for(let mask=0;mask<512;mask++){
  const expected=[...baseline,...families.flatMap((rows,i)=>mask&(1<<i)?rows:[])];
  const explicit=Object.fromEntries(names.map((name,i)=>[name,!!(mask&(1<<i))]));
  const sparse=Object.assign(Object.create(null),Object.fromEntries(Object.entries(explicit).filter(([,value])=>value)));
  assert.deepEqual(rehearseRecoveryAccess(f,explicit),expected);
  assert.deepEqual(rehearseRecoveryAccess(f,sparse),expected);
  assert.deepEqual(f,before);
 }
});

test('all recovery options on zero or one process and non-host dependency have no self-pairs',()=>{
 const options={includeGatewayFailures:true,includeHostGatewayFailures:true,includeHostDomainFailures:true,includeDomainGatewayFailures:true,includeGatewayPairFailures:true,includeDomainPairFailures:true,includeHostPairGatewayFailures:true,includeHostGatewayPairFailures:true,includeHostPairDomainFailures:true};
 const hosts=['h1','h2','h3'],pairs=[['h1','h2'],['h1','h3'],['h2','h3']];
 for(const shared of [false,true])for(const gateway of [false,true])for(const blocked of [false,true])for(const role of [0,1,2,3]){
  const domains=[...hosts.map(id=>({id,kind:'host'})),{id:'core',kind:'core'},{id:'vault',kind:'online-vault'},...(shared?[{id:'isp',kind:'network'}]:[])];
  const dependencies=['h2',...(shared?['isp']:[]),...(blocked?['vault']:[])];
  const gateways=gateway?[{id:'g1',host:'h2',operator:!!(role&1),agent:!!(role&2),dependencies}]:[];
  const f={domains,gateways};
  const expected=[];
  const add=(failed,process=false)=>{
   const reachable=gateway&&!blocked&&!process&&!failed.includes('h2')&&!(shared&&failed.includes('isp'));
   expected.push({failed:['core','vault',...failed].sort(),operator:reachable&&(role&1)?['g1']:[],agent:reachable&&(role&2)?['g1']:[],...(process?{failedGateway:'g1'}:{})});
  };
  add([]);for(const h of hosts)add([h]);for(const pair of pairs)add(pair);add(hosts);
  if(shared)add(['isp']);
  if(gateway){add([],true);for(const h of hosts)add([h],true);}
  if(shared){for(const h of hosts)add([h,'isp']);if(gateway)add(['isp'],true);}
  if(gateway)for(const pair of pairs)add(pair,true);
  if(shared)for(const pair of pairs)add([...pair,'isp']);
  assert.deepEqual(rehearseRecoveryAccess(f,options),expected);
  assert.deepEqual(rehearseRecoveryAccess({domains:domains.slice().reverse(),gateways},options),expected);
 }
});

test('one host and two gateway processes fail together, independently opt-in',()=>{
 const f=gatewayFixture(),option={includeHostGatewayPairFailures:true};
 const baseline=rehearseRecoveryAccess(f),combined=rehearseRecoveryAccess(f,option);
 assert.deepEqual(combined.slice(0,baseline.length),baseline);
 const ids=['blocked','g2','g3','h1'],expected=[];
 for(const host of ['h1','h2','h3'])for(let i=0;i<ids.length;i++)for(let j=i+1;j<ids.length;j++){
  const failedGateways=[ids[i],ids[j]];
  const available=(id,physical)=>physical!==host&&!failedGateways.includes(id);
  expected.push({failed:['core',host,'vault'].sort(),operator:['g2','h1'].filter(id=>available(id,'h1')),agent:['g3','h1'].filter(id=>available(id,id==='g3'?'h3':'h1')),failedGateways});
 }
 assert.equal(expected.length,18);
 assert.deepEqual(combined.slice(baseline.length),expected);
 assert.deepEqual(rehearseRecoveryAccess({domains:f.domains.slice().reverse(),gateways:f.gateways.slice().reverse()},option),combined);
 assert.deepEqual(rehearseRecoveryAccess(f,{includeHostGatewayPairFailures:false}),baseline);
 assert.throws(()=>rehearseRecoveryAccess(f,{includeHostGatewayPairFailures:1}),/invalid_fixture/);
 for(const gateways of [[],f.gateways.slice(0,1)])assert.deepEqual(rehearseRecoveryAccess({domains:f.domains,gateways},option),rehearseRecoveryAccess({domains:f.domains,gateways}));
 const max={domains:f.domains,gateways:Array.from({length:32},(_,i)=>({id:'p'+i,host:'h1',operator:true,agent:true,dependencies:['h1']}))};
 const rows=rehearseRecoveryAccess(max,option).slice(rehearseRecoveryAccess(max).length);
 assert.equal(rows.length,1488);
 assert.equal(new Set(rows.map(x=>JSON.stringify([x.failed,x.failedGateways]))).size,1488);
 assert.ok(rows.every(x=>x.failedGateways.length===2&&x.failedGateways[0]<x.failedGateways[1]&&x.operator.length===(x.failed.includes('h1')?0:30)&&JSON.stringify(x.operator)===JSON.stringify(x.agent)));
});


test('two hosts and a non-host domain isolate the final independent path',()=>{
 const f=fixture(),option={includeHostPairDomainFailures:true};
 f.domains.push({id:'power',kind:'power'});
 f.gateways[2].dependencies.push('power');
 const baseline=rehearseRecoveryAccess(f);
 const rows=rehearseRecoveryAccess(f,option);
 assert.deepEqual(rows.slice(0,baseline.length),baseline);
 const expected=[];
 for(const pair of [['h1','h2'],['h1','h3'],['h2','h3']])for(const d of ['isp','power']){
  const operator=d==='power'?(pair.includes('h1')?(pair.includes('h2')?[]:['g2']):['g1']):[];
  const agent=d==='power'&&!pair.includes('h1')?['g1']:[];
  expected.push({failed:['core','vault',...pair,d].sort(),operator,agent});
 }
 assert.deepEqual(rows.slice(baseline.length),expected);
 assert.deepEqual(rehearseRecoveryAccess(f,{includeHostPairDomainFailures:false}),baseline);
 assert.throws(()=>rehearseRecoveryAccess(f,{includeHostPairDomainFailures:1}),/invalid_fixture/);
});

test('every recovery flag rejects nonboolean descriptors without invoking accessors',()=>{
 const f=fixture(),baseline=rehearseRecoveryAccess(f);
 const flags=['includeGatewayFailures','includeHostGatewayFailures','includeHostDomainFailures','includeDomainGatewayFailures','includeGatewayPairFailures','includeDomainPairFailures','includeHostPairGatewayFailures','includeHostGatewayPairFailures','includeHostPairDomainFailures'];
 let calls=0;
 for(const key of flags)for(const proto of [Object.prototype,null]){
  for(const value of [undefined,null,0,1,NaN,'false',[],{},new Boolean(false),Symbol('flag')]){
   const options=Object.create(proto);
   Object.defineProperty(options,key,{value,enumerable:false});
   assert.throws(()=>rehearseRecoveryAccess(f,options),/invalid_fixture/);
  }
  const accessor=Object.create(proto);
  Object.defineProperty(accessor,key,{get(){calls++;return true;}});
  assert.throws(()=>rehearseRecoveryAccess(f,accessor),/invalid_fixture/);
  const hidden=Object.create(proto);
  Object.defineProperty(hidden,key,{value:false});
  assert.deepEqual(rehearseRecoveryAccess(f,hidden),baseline);
  const enabled=Object.create(proto);
  Object.defineProperty(enabled,key,{value:true});
  assert.deepEqual(rehearseRecoveryAccess(f,enabled),rehearseRecoveryAccess(f,{[key]:true}));
 }
 assert.equal(calls,0);
});

test('recovery fixture cardinality limits reject excess inputs without truncation',()=>{
 const domains=[...['h1','h2','h3'].map(id=>({id,kind:'host'})),...Array.from({length:61},(_,i)=>({id:'d'+i,kind:'network'}))];
 const gateways=Array.from({length:32},(_,i)=>({id:'g'+String(i).padStart(2,'0'),host:'h1',operator:true,agent:i%2===0,dependencies:['h1']}));
 const f={domains,gateways},before=structuredClone(f);
 const rows=rehearseRecoveryAccess(f);
 assert.equal(rows.length,69);
 assert.deepEqual(rows[0].operator,gateways.map(g=>g.id));
 assert.deepEqual(rows[0].agent,gateways.filter(g=>g.agent).map(g=>g.id));
 assert.deepEqual(f,before);
 assert.throws(()=>rehearseRecoveryAccess({...f,domains:[...domains,{id:'extra',kind:'network'}]}),/invalid_fixture/);
 assert.throws(()=>rehearseRecoveryAccess({...f,gateways:[...gateways,{...gateways[0],id:'extra'}]}),/invalid_fixture/);
 const full={...gateways[0],dependencies:domains.map(d=>d.id)};
 const single={domains,gateways:[full]};
 const fullRows=rehearseRecoveryAccess(single);
 assert.deepEqual(fullRows[0].operator,['g00']);
 for(const r of fullRows.slice(1))assert.deepEqual(r.operator,[]);
 assert.throws(()=>rehearseRecoveryAccess({domains,gateways:[{...full,dependencies:[...full.dependencies,'h1']}]}),/invalid_gateway/);
});
