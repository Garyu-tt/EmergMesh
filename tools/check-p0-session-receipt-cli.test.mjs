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

test('stdin byte limit is inclusive for structurally valid receipts',()=>{
 const receipt=make();
 receipt.environment='e'.repeat(40);receipt.workspace='w'.repeat(40);receipt.session='s'.repeat(40);
 receipt.sip={required:true,status:'PASS',evidence:[]};
 const rows=[...Object.values(receipt.rows),receipt.sip];
 for(const [g,row] of rows.entries())row.evidence=Array.from({length:32},(_,i)=>({
  ref:`r${g}-${i}`,candidate:receipt.candidate,environment:receipt.environment,
  workspace:receipt.workspace,session:receipt.session,observedAt:receipt.start
 }));
 const evidence=rows.flatMap(row=>row.evidence);
 const base=Buffer.byteLength(JSON.stringify(receipt));
 for(const [bytes,status] of [[65535,0],[65536,0],[65537,1]]){
  let remaining=bytes-base;
  assert.ok(remaining>=0);
  for(const row of evidence){
   row.ref=row.ref.split('_')[0];
   const extra=Math.min(remaining,128-row.ref.length);
   row.ref+='_'.repeat(extra);remaining-=extra;
  }
  assert.equal(remaining,0);
  const json=JSON.stringify(receipt);
  assert.equal(Buffer.byteLength(json),bytes);
  const result=expect(json,status,status===0,status===0);
  if(status===1)assert.deepEqual(result.errors,['unreadable, invalid UTF-8 or oversized receipt']);
 }
});

test('stdin byte budget precedes semantic validation for multibyte receipts',()=>{
 for(const char of ['\u00e9','\u20ac','\u{1f600}'])for(const bytes of [65535,65536,65537]){
  const receipt=make();receipt.operator='';
  const remaining=bytes-Buffer.byteLength(JSON.stringify(receipt));
  const width=Buffer.byteLength(char);
  receipt.operator=char.repeat(Math.floor(remaining/width))+'x'.repeat(remaining%width);
  const json=JSON.stringify(receipt);
  assert.equal(Buffer.byteLength(json),bytes);assert.ok(json.length<65536);
  const result=expect(json,1,false,false);
  assert.deepEqual(result.errors,bytes>65536?['unreadable, invalid UTF-8 or oversized receipt']:['invalid operator']);
 }
});

test('malformed UTF-8 inside otherwise valid JSON is refused before semantics',()=>{
 const json=JSON.stringify(make());
 expect(json,0,true,true);
 const parts=json.split('operator-1');
 assert.equal(parts.length,2);
 const prefix=Buffer.from(parts[0]),suffix=Buffer.from(parts[1]);
 for(const sequence of [[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0x80],[0xe2,0x82],[0xf0,0x9f,0x98]]){
  const input=Buffer.concat([prefix,Buffer.from(sequence),suffix]);
  // A replacement decoder would produce valid JSON, so merely checking
  // status 1 would not prove fatal UTF-8 validation.
  assert.doesNotThrow(()=>JSON.parse(input.toString('utf8')));
  const result=expect(input,1,false,false);
  assert.deepEqual(result.errors,['unreadable, invalid UTF-8 or oversized receipt']);
 }
});

test('stdin short reads are accumulated and read faults never publish partial success',()=>{
 const valid=JSON.stringify(make());
 const transportError={consistent:false,allRowsReportedPass:false,errors:['unreadable, invalid UTF-8 or oversized receipt']};
 const success={consistent:true,allRowsReportedPass:true,errors:[]};
 for(const chunk of [1,7,257,4096])for(const fail of [false,true]){
  const preload=`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.readSync;let reads=0;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return original.apply(this,arguments);
 if(${fail}&&reads++===1)throw Error('PRIVATE-SYNTHETIC-READ-FAULT');
 return original.call(this,fd,buffer,offset,Math.min(length,${chunk}),position);
};syncBuiltinESMExports();`;
  const url='data:text/javascript;base64,'+Buffer.from(preload).toString('base64');
  const p=spawnSync(process.execPath,['--import',url,cli],{input:valid,encoding:'utf8',timeout:5000});
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,fail?1:0);
  assert.equal(p.stderr,'');assert.equal(p.stdout,JSON.stringify(fail?transportError:success)+'\n');
 }
});
