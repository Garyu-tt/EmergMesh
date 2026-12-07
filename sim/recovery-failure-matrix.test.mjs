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

test('host plus non-host domain failure is independent, ordered and fail-closed',()=>{
 const f=fixture();f.domains.push({id:'power',kind:'power'});
 f.gateways[0].dependencies=['h1','power'];f.gateways[1].dependencies=['h2','isp'];
 f.gateways[2].dependencies=['h3','isp'];
 const options={includeHostDomainFailures:true},baseline=rehearseRecoveryAccess(f);
 const rows=rehearseRecoveryAccess(f,options),pairs=rows.slice(baseline.length);
 assert.deepEqual(rows.slice(0,baseline.length),baseline);assert.equal(pairs.length,6);
 assert.deepEqual(row(pairs,'h1','isp'),{failed:['core','h1','isp','vault'],operator:[],agent:[]});
 for(const host of ['h1','h2','h3'])for(const domain of ['isp','power']){
  const pair=row(pairs,host,domain),a=row(baseline,host),b=row(baseline,domain);
  assert.deepEqual(pair.operator,a.operator.filter(id=>b.operator.includes(id)));
  assert.deepEqual(pair.agent,a.agent.filter(id=>b.agent.includes(id)));
 }
 f.gateways[0].dependencies.push('core');
 assert.ok(rehearseRecoveryAccess(f,options).every(x=>!x.operator.includes('g1')&&!x.agent.includes('g1')));
 f.domains.reverse();f.gateways.reverse();
 const reversed=rehearseRecoveryAccess(f,options);f.domains.reverse();f.gateways.reverse();
 assert.deepEqual(rehearseRecoveryAccess(f,options),reversed);
 assert.throws(()=>rehearseRecoveryAccess(f,{includeHostDomainFailures:1}),/invalid_fixture/);
});
test('host/domain pair expansion is bounded and no shared domains means no extra rows',()=>{
 const f=gatewayFixture(),options={includeHostDomainFailures:true};
 assert.deepEqual(rehearseRecoveryAccess(f,options),rehearseRecoveryAccess(f));
 f.domains=f.domains.filter(d=>d.kind!=='core'&&d.kind!=='online-vault');
 f.gateways=f.gateways.filter(g=>g.id!=='blocked');
 for(let i=0;i<61;i++)f.domains.push({id:'d'+i,kind:'other'});
 const baseline=rehearseRecoveryAccess(f);
 assert.equal(rehearseRecoveryAccess(f,options).length,baseline.length+183);
});
