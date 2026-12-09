import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const cli=fileURLToPath(new URL('./check-p0-session-receipt-cli.mjs',import.meta.url));
const make=()=>{
 const candidate='a'.repeat(40),environment='synthetic-lab',workspace='ws-1',session='run-1';
 const start='2026-01-01T00:00:00.000Z',end='2026-01-01T00:01:00.000Z';
 const rows=Object.fromEntries(['F','T','M','G','Recovery'].map(g=>[g,{status:'PASS',evidence:[{ref:'synthetic-'+g,candidate,environment,workspace,session,observedAt:start}]}]));
 return {schemaVersion:1,candidate,environment,workspace,session,start,end,authorizationRef:'synthetic-auth',operator:'operator-1',reviewer:'reviewer-2',rows,sip:{required:false,status:'OUT OF SCOPE',scopeApprovalRef:'synthetic-scope'}};
};
const run=(input,args=[])=>spawnSync(process.execPath,[cli,...args],{input,encoding:'utf8',timeout:5000});
function expect(input,status,consistent,allRowsReportedPass){
 const p=run(input);
 assert.equal(p.error,undefined);assert.equal(p.signal,null);assert.equal(p.status,status);assert.equal(p.stderr,'');
 const result=JSON.parse(p.stdout);
 assert.equal(p.stdout,JSON.stringify(result)+'\n');
 assert.equal(result.consistent,consistent);assert.equal(result.allRowsReportedPass,allRowsReportedPass);
 assert.equal(result.errors.length===0,consistent);
 assert.ok(!p.stdout.includes('synthetic-auth'));
 return result;
}
test('stdin complete receipt reports structural pass only',()=>expect(JSON.stringify(make()),0,true,true));
test('consistent failed and not-run rows return nonzero',()=>{
 for(const status of ['FAIL','NOT RUN']){const r=make();r.rows.G={status,evidence:[]};expect(JSON.stringify(r),2,true,false);}
});
test('reject malformed, duplicate, BOM, invalid UTF-8, and oversized stdin',()=>{
 const json=JSON.stringify(make());
 for(const input of ['', '{',json+'\n',json.replace('"schemaVersion":1','"schemaVersion":2,"schemaVersion":1'),Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(json)]),Buffer.from([0xc0,0xaf]),Buffer.alloc(65537,32)])expect(input,1,false,false);
});
test('arguments are refused without processing stdin',()=>{
 const p=run(JSON.stringify(make()),['ignored.json']);assert.equal(p.error,undefined);assert.equal(p.status,64);assert.equal(p.stdout,'');assert.match(p.stderr,/^Usage:/);
});

test('private receipt values never enter CLI diagnostics',()=>{
 const receipt=make();
 const privateValues=[];
 const mark=key=>{const value='PRIVATE-SYNTHETIC-'+key;privateValues.push(value);return value;};
 receipt.candidate='b'.repeat(40);privateValues.push(receipt.candidate);
 for(const key of ['environment','workspace','session','authorizationRef','operator','reviewer'])receipt[key]=mark(key);
 for(const [gate,row] of Object.entries(receipt.rows)){
  Object.assign(row.evidence[0],Object.fromEntries(['candidate','environment','workspace','session'].map(key=>[key,receipt[key]])),{ref:mark(gate)});
 }
 receipt.sip.scopeApprovalRef=mark('scope');
 const verify=(input,status,args=[])=>{
  const p=run(input,args);
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,status);
  for(const value of privateValues)assert.ok(!(p.stdout+p.stderr).includes(value),'private value leaked');
  if(status===64){assert.equal(p.stdout,'');assert.match(p.stderr,/^Usage:/);return;}
  assert.equal(p.stderr,'');
  const result=JSON.parse(p.stdout);
  assert.deepEqual(Object.keys(result),['consistent','allRowsReportedPass','errors']);
  assert.equal(result.consistent,status!==1);assert.equal(result.allRowsReportedPass,status===0);
 };
 const json=JSON.stringify(receipt);
 verify(json,0);verify(json,64,['unexpected']);
 for(const gate of Object.keys(receipt.rows)){
  const incomplete=structuredClone(receipt);incomplete.rows[gate]={status:'FAIL',evidence:[]};verify(JSON.stringify(incomplete),2);
  const mismatch=structuredClone(receipt);mismatch.rows[gate].evidence[0].workspace=mark('foreign-'+gate);verify(JSON.stringify(mismatch),1);
 }
 const extra=structuredClone(receipt);extra[mark('extra-key')]=mark('extra-value');verify(JSON.stringify(extra),1);
 verify(json.slice(0,-1),1);verify(json+'\n',1);
});

test('required SIP diagnostics preserve privacy and distinguish incomplete evidence',()=>{
 const receipt=make();
 const secret='PRIVATE-SYNTHETIC-SIP';
 const evidence={...receipt.rows.F.evidence[0],ref:secret};
 const cases=[
  [{required:true,status:'PASS',evidence:[evidence]},0],
  [{required:true,status:'FAIL',evidence:[evidence]},2],
  [{required:true,status:'NOT RUN',evidence:[]},2],
  [{required:true,status:'PASS',evidence:[]},1],
  [{required:true,status:'NOT RUN',evidence:[evidence]},1],
  [{required:true,status:'UNKNOWN',evidence:[evidence]},1],
  [{required:true,status:'PASS',evidence:Array(33).fill(evidence)},1],
  [{required:true,status:'PASS',evidence:[{...evidence,ref:'invalid '+secret}]},1],
  [{required:true,status:'PASS',evidence:[{...evidence,observedAt:'2026-01-01T00:02:00.000Z'}]},1],
  [{required:true,status:'PASS',evidence:[{...receipt.rows.F.evidence[0],observedAt:receipt.end}]},1],
 ];
 for(const key of ['candidate','environment','workspace','session']){
  cases.push([{required:true,status:'PASS',evidence:[{...evidence,[key]:secret+'-'+key}]},1]);
 }
 for(const [sip,status] of cases){
  const p=run(JSON.stringify({...receipt,sip}));
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,status);
  assert.equal(p.stderr,'');assert.ok(!p.stdout.includes(secret));
  const result=JSON.parse(p.stdout);
  assert.equal(p.stdout,JSON.stringify(result)+'\n');
  assert.equal(result.consistent,status!==1);
  assert.equal(result.allRowsReportedPass,status===0);
  if(status===1)assert.ok(result.errors.some(e=>e.startsWith('SIP:')));
 }
});


test('optional SIP requires an explicit private scope decision',()=>{
 const receipt=make();
 const secret='PRIVATE-SYNTHETIC-OPTIONAL';
 const valid={required:false,status:'OUT OF SCOPE',scopeApprovalRef:secret};
 const {scopeApprovalRef,...missing}=valid;
 assert.equal(scopeApprovalRef,secret);
 const cases=[[valid,0],[missing,1],[{...valid,scopeApprovalRef:''},1],
  [{...valid,scopeApprovalRef:secret+' space'},1],[{...valid,scopeApprovalRef:secret.repeat(8)},1],
  [{...valid,scopeApprovalRef:42},1],[{...valid,status:'PASS'},1],
  [{...valid,status:'NOT RUN'},1],[{...valid,required:'false'},1],
  [{...valid,required:0},1],[{...valid,required:true},1],
  [{...valid,evidence:[]},1],[{...valid,extra:secret},1],[null,1],[[],1]];
 for(const [sip,status] of cases){
  const p=run(JSON.stringify({...receipt,sip}));
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,status);
  assert.equal(p.stderr,'');assert.ok(!p.stdout.includes(secret));
  const result=JSON.parse(p.stdout);
  assert.deepEqual(result,{consistent:status===0,allRowsReportedPass:status===0,
   errors:status===0?[]:['SIP: missing explicit scope decision']});
  assert.equal(p.stdout,JSON.stringify(result)+'\n');
 }
});

test('required SIP admits shared observations at either inclusive endpoint',()=>{
 for(const endpoint of ['start','end']){
  const receipt=make();
  const evidence=receipt.rows.F.evidence[0];
  evidence.observedAt=receipt[endpoint];
  receipt.sip={required:true,status:'PASS',evidence:[{...evidence}]};
  expect(JSON.stringify(receipt),0,true,true);
 }
});
