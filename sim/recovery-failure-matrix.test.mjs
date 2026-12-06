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

test('maximum bounded fixture remains deterministic; over-capacity is rejected',()=>{
 const domains=[...['h1','h2','h3'].map(id=>({id,kind:'host'})),{id:'core',kind:'core'},{id:'vault',kind:'online-vault'},...Array.from({length:59},(_,i)=>({id:'d'+i,kind:'network'}))];
 const gateways=Array.from({length:32},(_,i)=>({id:'g'+String(i).padStart(2,'0'),host:'h1',operator:true,agent:false,dependencies:['h1','h2','d0']}));
 const f={domains,gateways},options={includeGatewayFailures:true};
 const rows=rehearseRecoveryAccess(f,options);
 assert.equal(rows.length,99);
 assert.equal(rows[0].operator.length,32);
 assert.deepEqual(rows.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.includes('h2')).operator,[]);
 assert.deepEqual(rows.find(x=>!Object.hasOwn(x,'failedGateway')&&x.failed.includes('d0')).operator,[]);
 assert.equal(rows.find(x=>x.failedGateway==='g00').operator.length,31);
 assert.ok(rows.every(x=>x.agent.length===0));
 assert.deepEqual(rehearseRecoveryAccess({domains:[...domains].reverse(),gateways:[...gateways].reverse()},options),rows);
 assert.throws(()=>rehearseRecoveryAccess({...f,domains:[...domains,{id:'overflow',kind:'other'}]},options),/invalid_fixture/);
 assert.throws(()=>rehearseRecoveryAccess({...f,gateways:[...gateways,{...gateways[0],id:'overflow'}]},options),/invalid_fixture/);
});
