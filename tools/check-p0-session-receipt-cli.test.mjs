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
  // FAIL and PASS occupy the same number of bytes. Check each gate and SIP
  // independently: a consistent incomplete receipt is not a transport error.
  for(const row of rows){
   row.status='FAIL';
   const incomplete=JSON.stringify(receipt);
   assert.equal(Buffer.byteLength(incomplete),bytes);
   const failed=expect(incomplete,status===1?1:2,status!==1,false);
   assert.deepEqual(failed.errors,status===1?['unreadable, invalid UTF-8 or oversized receipt']:[]);
   row.status='PASS';
  }
  // Malformed status must win over a different, legitimate failed gate.
  // All status strings have equal byte length, so the transport boundary stays fixed.
  const labels=[...Object.keys(receipt.rows),'SIP'];
  for(let i=0;i<rows.length;i++)for(let j=0;j<rows.length;j++){
   if(i===j)continue;
   rows[i].status='NOPE';rows[j].status='FAIL';
   const mixed=JSON.stringify(receipt);
   assert.equal(Buffer.byteLength(mixed),bytes);
   assert.deepEqual(expect(mixed,1,false,false).errors,status===1?
    ['unreadable, invalid UTF-8 or oversized receipt']:[labels[i]+': invalid row']);
   rows[i].status='PASS';rows[j].status='PASS';
  }
 }
});

test('stdin limit counts UTF-8 bytes before structural validation',()=>{
 // Receipt identifiers are ASCII-only: deliberately use a compact invalid object
 // to distinguish the read limit diagnostic from the structural diagnostic.
 const overhead=Buffer.byteLength(JSON.stringify({x:''}));
 for(const glyph of ['é','€','😀'])for(const bytes of [65535,65536,65537]){
  const width=Buffer.byteLength(glyph),payload=bytes-overhead;
  const json=JSON.stringify({x:glyph.repeat(Math.floor(payload/width))+'a'.repeat(payload%width)});
  assert.equal(Buffer.byteLength(json),bytes);assert.ok(json.length<65536);
  const result=expect(json,1,false,false);
  assert.deepEqual(result.errors,[bytes>65536?'unreadable, invalid UTF-8 or oversized receipt':'invalid receipt fields']);
 }
});


test('stdin refuses parse-equivalent noncanonical receipt spellings',()=>{
 const json=JSON.stringify(make());
 expect(json,0,true,true);
 const cases=[
  ['"schemaVersion":1','"schemaVersion":1.0'],
  ['"schemaVersion":1','"schemaVersion":1e0'],
  ['"F":',String.raw`"\u0046":`],
  ['"status":"PASS"',String.raw`"st\u0061tus":"PASS"`],
  ['"status":"PASS"',String.raw`"status":"FAIL","st\u0061tus":"PASS"`],
  ['"ref":"synthetic-F"',String.raw`"ref":"private-synthetic","r\u0065f":"synthetic-F"`],
  ['"synthetic-F"',String.raw`"synthetic-\u0046"`],
  ['"required":false','"required":true,"required":false'],
  ['"operator":','"operator" :']
 ];
 for(const [from,to] of cases){
  const input=json.replace(from,to);
  assert.notEqual(input,json);
  assert.equal(JSON.stringify(JSON.parse(input)),json);
  assert.deepEqual(expect(input,1,false,false).errors,['receipt must be compact JSON.stringify output']);
 }
});

test('stdin short reads require EOF and read errors never report PASS',()=>{
 const input=JSON.stringify(make()),length=Buffer.byteLength(input);
 for(const failAfter of [null,0,7,length]){
  const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;let total=0;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 if(${failAfter}!==null&&total>=${failAfter})throw Error('PRIVATE-SYNTHETIC-READ-FAILURE');
 const n=read.call(this,fd,buffer,offset,Math.min(length,7),position);total+=n;return n;
};syncBuiltinESMExports();`;
  const p=spawnSync(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{input,encoding:'utf8',timeout:5000});
  const ok=failAfter===null;
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,ok?0:1);assert.equal(p.stderr,'');
  assert.equal(p.stdout,JSON.stringify({consistent:ok,allRowsReportedPass:ok,errors:ok?[]:['unreadable, invalid UTF-8 or oversized receipt']})+'\n');
 }
});

test('stdin byte cap and split UTF-8 survive short reads',()=>{
 const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 return read.call(this,fd,buffer,offset,Math.min(length,7),position);
};syncBuiltinESMExports();`;
 const overhead=Buffer.byteLength(JSON.stringify({x:''}));
 for(const glyph of ['é','€','😀'])for(const bytes of [65535,65536,65537]){
  const width=Buffer.byteLength(glyph),payload=bytes-overhead;
  const input=JSON.stringify({x:glyph.repeat(Math.floor(payload/width))+'a'.repeat(payload%width)});
  assert.equal(Buffer.byteLength(input),bytes);
  const p=spawnSync(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{input,encoding:'utf8',timeout:5000});
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,1);assert.equal(p.stderr,'');
  assert.equal(p.stdout,JSON.stringify({consistent:false,allRowsReportedPass:false,errors:[bytes>65536?'unreadable, invalid UTF-8 or oversized receipt':'invalid receipt fields']})+'\n');
 }
});

test('stdin exact byte cap still requires a successful EOF read',()=>{
 const receipt=make();
 receipt.environment='e'.repeat(40);receipt.workspace='w'.repeat(40);receipt.session='s'.repeat(40);
 receipt.sip={required:true,status:'PASS',evidence:[]};
 const rows=[...Object.values(receipt.rows),receipt.sip];
 for(const [g,row] of rows.entries())row.evidence=Array.from({length:32},(_,i)=>({
  ref:`r${g}-${i}`,candidate:receipt.candidate,environment:receipt.environment,
  workspace:receipt.workspace,session:receipt.session,observedAt:receipt.start
 }));
 let remaining=65536-Buffer.byteLength(JSON.stringify(receipt));
 assert.ok(remaining>=0);
 for(const row of rows.flatMap(row=>row.evidence)){
  const extra=Math.min(remaining,128-row.ref.length);
  row.ref+='_'.repeat(extra);remaining-=extra;
 }
 assert.equal(remaining,0);
 const json=JSON.stringify(receipt);assert.equal(Buffer.byteLength(json),65536);
 for(const [input,fail,ok] of [[json,false,true],[json,true,false],[json+' ',false,false]]){
  const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;let total=0;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 if(${fail}&&total===65536)throw Error('PRIVATE-SYNTHETIC-EOF-FAILURE');
 const n=read.call(this,fd,buffer,offset,Math.min(length,257,total<65536?65536-total:1),position);
 total+=n;return n;
};syncBuiltinESMExports();`;
  const p=spawnSync(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{input,encoding:'utf8',timeout:5000});
  assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,ok?0:1);assert.equal(p.stderr,'');
  assert.equal(p.stdout,JSON.stringify({consistent:ok,allRowsReportedPass:ok,errors:ok?[]:['unreadable, invalid UTF-8 or oversized receipt']})+'\n');
 }
});

test('malformed embedded UTF-8 is rejected before semantics even across single-byte reads',()=>{
 const json=JSON.stringify(make()),parts=json.split('operator-1');
 assert.equal(parts.length,2);
 const prefix=Buffer.from(parts[0]),suffix=Buffer.from(parts[1]);
 const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 return read.call(this,fd,buffer,offset,Math.min(length,1),position);
};syncBuiltinESMExports();`;
 for(const args of [[],['--import=data:text/javascript,'+encodeURIComponent(preload)]]){
  const check=(input,status,errors)=>{
   const p=spawnSync(process.execPath,[...args,cli],{input,encoding:'utf8',timeout:5000});
   assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,status);assert.equal(p.stderr,'');
   assert.equal(p.stdout,JSON.stringify({consistent:status===0,allRowsReportedPass:status===0,errors})+'\n');
  };
  check(json,0,[]);
  for(const sequence of [[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0x80],[0xe2,0x82],[0xf0,0x9f,0x98]]){
   const input=Buffer.concat([prefix,Buffer.from(sequence),suffix]);
   assert.doesNotThrow(()=>JSON.parse(input.toString('utf8')));
   check(input,1,['unreadable, invalid UTF-8 or oversized receipt']);
  }
  check(Buffer.concat([prefix,Buffer.from('é'),suffix]),1,['invalid operator']);
 }
});

test('UTF-8 BOM is not stripped before receipt validation',()=>{
 const json=JSON.stringify(make()),bom=Buffer.from([0xef,0xbb,0xbf]);
 const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 return read.call(this,fd,buffer,offset,Math.min(length,1),position);
};syncBuiltinESMExports();`;
 for(const args of [[],['--import=data:text/javascript,'+encodeURIComponent(preload)]]){
  const check=(input,status,errors)=>{
   const p=spawnSync(process.execPath,[...args,cli],{input,encoding:'utf8',timeout:5000});
   assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,status);assert.equal(p.stderr,'');
   assert.equal(p.stdout,JSON.stringify({consistent:status===0,allRowsReportedPass:status===0,errors})+'\n');
  };
  check(json,0,[]);
  check(Buffer.concat([bom,Buffer.from(json)]),1,['invalid or excessively nested JSON']);
  check(Buffer.concat([bom,bom,Buffer.from(json)]),1,['invalid or excessively nested JSON']);
  check(Buffer.concat([Buffer.from(json),bom]),1,['invalid or excessively nested JSON']);
  check(json.replace('operator-1','operator\uFEFF-1'),1,['invalid operator']);
 }
});

test('noncompact incomplete receipts are invalid rather than consistent incomplete reports',()=>{
 for(const status of ['FAIL','NOT RUN']){
  const receipt=make();receipt.rows.G={status,evidence:[]};
  const json=JSON.stringify(receipt);
  const marker='"status":"'+status+'"';
  const aliases=[
   json.replace(marker,'"status":"PASS",'+marker),
   json.replace(marker,'"st\\u0061tus":"'+status+'"'),
   json.replace(marker,'"status" : "'+status+'"'),
  ];
  expect(json,2,true,false);
  assert.equal(new Set(aliases).size,aliases.length);
  for(const alias of aliases){
   assert.notEqual(alias,json);assert.deepEqual(JSON.parse(alias),receipt);
   assert.deepEqual(expect(alias,1,false,false).errors,['receipt must be compact JSON.stringify output']);
  }
  expect(json,2,true,false);
 }
});

test('null candidate CLI distinguishes observed outcomes from incomplete receipts',()=>{
 for(const required of [false,true]){
  for(const gate of ['F','T','M','G','Recovery',...(required?['SIP']:[])]){
   for(const status of ['PASS','FAIL']){
    const r=make();r.candidate='0'.repeat(40);
    const e={...r.rows.F.evidence[0],candidate:r.candidate};
    for(const g of Object.keys(r.rows))r.rows[g]={status:'NOT RUN',evidence:[]};
    if(required)r.sip={required:true,status:'NOT RUN',evidence:[]};
    const row=gate==='SIP'?r.sip:r.rows[gate];
    assert.deepEqual(expect(JSON.stringify(r),2,true,false).errors,[]);
    row.status=status;row.evidence=[e];
    assert.deepEqual(expect(JSON.stringify(r),1,false,false).errors,
     ['recorded outcomes require a non-placeholder candidate']);
    r.candidate='0'.repeat(39)+'1';row.evidence[0].candidate=r.candidate;
    assert.deepEqual(expect(JSON.stringify(r),2,true,false).errors,[]);
   }
  }
 }
});

test('complete receipt recovery requires rebinding every observation to the non-null candidate',()=>{
 const nullCandidate='0'.repeat(40), nextCandidate='0'.repeat(39)+'1';
 for(const required of [false,true]){
  const r=make();
  if(required)r.sip={required:true,status:'PASS',evidence:[{...r.rows.F.evidence[0],ref:'synthetic-SIP'}]};
  const rows=[...Object.entries(r.rows),...(required?[['SIP',r.sip]]:[])];
  const evidence=rows.flatMap(([,row])=>row.evidence);
  r.candidate=nullCandidate;
  for(const item of evidence)item.candidate=nullCandidate;
  assert.deepEqual(expect(JSON.stringify(r),1,false,false).errors,
   ['recorded outcomes require a non-placeholder candidate']);
  r.candidate=nextCandidate;
  assert.deepEqual(expect(JSON.stringify(r),1,false,false).errors,
   rows.map(([gate])=>gate+': mismatched candidate'));
  for(let i=0;i<evidence.length;i++){
   evidence[i].candidate=nextCandidate;
   const remaining=rows.slice(i+1).map(([gate])=>gate+': mismatched candidate');
   assert.deepEqual(expect(JSON.stringify(r),remaining.length?1:0,!remaining.length,!remaining.length).errors,remaining);
  }
  r.candidate=nullCandidate;
  assert.deepEqual(expect(JSON.stringify(r),1,false,false).errors,
   [...rows.map(([gate])=>gate+': mismatched candidate'),'recorded outcomes require a non-placeholder candidate']);
 }
});

test('rebind every evidence item even within one gate',()=>{
 for(const required of [false,true]){
  const r=make();
  if(required)r.sip={required:true,status:'PASS',evidence:[{...r.rows.F.evidence[0],ref:'synthetic-SIP'}]};
  const rows=[...Object.entries(r.rows),...(required?[['SIP',r.sip]]:[])];
  for(const [gate,row] of rows){
   const original=row.evidence[0];
   row.evidence=Array.from({length:3},(_,i)=>({...original,ref:`synthetic-${gate}-${i}`}));
  }
  const before=r.candidate;
  r.candidate='b'.repeat(40);
  for(const [gate,row] of rows){
   for(const other of rows)for(const item of other[1].evidence)item.candidate=r.candidate;
   for(const i of [0,1,2]){
    row.evidence[i].candidate=before;
    assert.deepEqual(expect(JSON.stringify(r),1,false,false).errors,[gate+': mismatched candidate']);
    row.evidence[i].candidate=r.candidate;
   }
   assert.deepEqual(expect(JSON.stringify(r),0,true,true).errors,[]);
  }
 }
});

test('oversized live stdin is refused without waiting for producer EOF',async()=>{
 const {spawn}=await import('node:child_process');
 for(const input of [Buffer.alloc(65537,32),Buffer.from(JSON.stringify({x:'é'.repeat(32764)+'a'}))]){
  assert.equal(input.length,65537);
  const child=spawn(process.execPath,[cli],{stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  let inputError;
  child.stdin.on('error',error=>{inputError=error;});
  let timer;
  try{
   const closed=new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(status,signal)=>resolve({status,signal}));
    timer=setTimeout(()=>reject(new Error('oversized reader waited for EOF')),5000);
   });
   // Deliberately do not call end(): an oversized stream must be rejected
   // on the overflow byte even when the producer keeps its pipe open.
   child.stdin.write(input);
   assert.deepEqual(await closed,{status:1,signal:null});
   assert.ifError(inputError);
   assert.equal(stderr,'');
   assert.equal(stdout,JSON.stringify({consistent:false,allRowsReportedPass:false,errors:['unreadable, invalid UTF-8 or oversized receipt']})+'\n');
  }finally{
   clearTimeout(timer);child.stdin.destroy();
   if(child.exitCode===null&&child.signalCode===null)child.kill();
  }
 }
});

test('live receipt status includes bytes arriving after the first complete JSON value',async()=>{
 const {spawn}=await import('node:child_process');
 const malformed=['invalid or excessively nested JSON'];
 const transport=['unreadable, invalid UTF-8 or oversized receipt'];
 const noncompact=['receipt must be compact JSON.stringify output'];
 for(const [receiptStatus,tail,status,errors] of [
  [0,'',0,[]],[2,'',2,[]],[0,'{}',1,malformed],[2,'{}',1,malformed],
  [0,'\n',1,noncompact],[2,'\n',1,noncompact],
  [0,Buffer.from([0xc0,0xaf]),1,transport],[2,Buffer.from([0xc0,0xaf]),1,transport],
  [0,Buffer.from([0xe2,0x82]),1,transport],[2,Buffer.from([0xe2,0x82]),1,transport],
 ]){
  const receipt=make();
  if(receiptStatus===2)receipt.rows.G={status:'FAIL',evidence:[]};
  const input=Buffer.from(JSON.stringify(receipt));
  // Notify the parent just before the reader probes beyond the valid JSON.
  // Unlike a timed sleep this proves the child reached the EOF probe.
  const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;let total=0,notified=false;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 if(total===${input.length}&&!notified){notified=true;process.send('eof-probe');}
 const n=read.call(this,fd,buffer,offset,length,position);total+=n;return n;
};syncBuiltinESMExports();`;
  const child=spawn(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{stdio:['pipe','pipe','pipe','ipc']});
  let stdout='',stderr='',probe=false,timer;
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  try{
   const closed=new Promise((resolve,reject)=>{
    child.once('error',reject);child.stdin.once('error',reject);
    child.once('message',message=>{
     if(message!=='eof-probe'||stdout){reject(Error('unexpected output before EOF'));return;}
     probe=true;child.stdin.end(tail);
    });
    child.once('close',(code,signal)=>resolve({code,signal}));
    timer=setTimeout(()=>reject(Error('reader did not complete EOF handshake')),5000);
   });
   child.stdin.write(input);
   assert.deepEqual(await closed,{code:status,signal:null});
   assert.equal(probe,true);assert.equal(stderr,'');
   assert.equal(stdout,JSON.stringify({consistent:status!==1,allRowsReportedPass:status===0,errors})+'\n');
  }finally{
   clearTimeout(timer);child.stdin.destroy();
   if(child.exitCode===null&&child.signalCode===null)child.kill();
  }
 }
});


test('late stdin read failure overrides incomplete or malformed receipt outcomes',()=>{
 const receipt=make();
 const complete=JSON.stringify(receipt);
 receipt.rows.G={status:'FAIL',evidence:[]};
 const failed=JSON.stringify(receipt);
 receipt.rows.G.status='NOT RUN';
 const cases=[
  [failed,2,[]],[JSON.stringify(receipt),2,[]],
  [complete+'\n',1,['receipt must be compact JSON.stringify output']],
  [complete.slice(0,-1),1,['invalid or excessively nested JSON']],
 ];
 for(const [input,status,errors] of cases){
  const length=Buffer.byteLength(input);
  for(const failAfter of [null,Math.floor(length/2),length]){
   const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;let total=0;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 if(${failAfter}!==null&&total>=${failAfter})throw Error('PRIVATE-SYNTHETIC-READ-FAILURE');
 const n=read.call(this,fd,buffer,offset,Math.min(length,7),position);total+=n;return n;
};syncBuiltinESMExports();`;
   const p=spawnSync(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{input,encoding:'utf8',timeout:5000});
   const expected=failAfter===null?status:1;
   assert.ifError(p.error);assert.equal(p.signal,null);assert.equal(p.status,expected);assert.equal(p.stderr,'');
   assert.equal(p.stdout,JSON.stringify({consistent:expected===2,allRowsReportedPass:false,errors:failAfter===null?errors:['unreadable, invalid UTF-8 or oversized receipt']})+'\n');
  }
 }
});

test('live exact-cap receipt requires EOF or refuses a delayed overflow byte without EOF',async()=>{
 const {spawn}=await import('node:child_process');
 for(const receiptStatus of [0,2])for(const overflow of [false,true]){
  const receipt=make();
  receipt.environment='e'.repeat(40);receipt.workspace='w'.repeat(40);receipt.session='s'.repeat(40);
  receipt.sip={required:true,status:'PASS',evidence:[]};
  const rows=[...Object.values(receipt.rows),receipt.sip];
  for(const [g,row] of rows.entries())row.evidence=Array.from({length:32},(_,i)=>({
   ref:`r${g}-${i}`,candidate:receipt.candidate,environment:receipt.environment,
   workspace:receipt.workspace,session:receipt.session,observedAt:receipt.start
  }));
  if(receiptStatus===2)receipt.rows.G.status='FAIL';
  let remaining=65536-Buffer.byteLength(JSON.stringify(receipt));
  assert.ok(remaining>=0);
  for(const item of rows.flatMap(row=>row.evidence)){
   const extra=Math.min(remaining,128-item.ref.length);
   item.ref+='_'.repeat(extra);remaining-=extra;
  }
  assert.equal(remaining,0);
  const input=Buffer.from(JSON.stringify(receipt));
  assert.equal(input.length,65536);
  const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readSync;let total=0,notified=false;
fs.readSync=function(fd,buffer,offset,length,position){
 if(fd!==0)return read.apply(this,arguments);
 if(total===65536&&!notified){notified=true;process.send('cap-probe');}
 const n=read.call(this,fd,buffer,offset,length,position);total+=n;return n;
};syncBuiltinESMExports();`;
  const child=spawn(process.execPath,['--import=data:text/javascript,'+encodeURIComponent(preload),cli],{stdio:['pipe','pipe','pipe','ipc']});
  let stdout='',stderr='',probe=false,timer;
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  try{
   const closed=new Promise((resolve,reject)=>{
    child.once('error',reject);child.stdin.once('error',reject);
    child.once('message',message=>{
     if(message!=='cap-probe'||stdout){reject(Error('unexpected output before cap probe'));return;}
     probe=true;
     // Keep the pipe open on overflow: the 65537th byte alone must decide refusal.
     if(overflow)child.stdin.write(' ');else child.stdin.end();
    });
    child.once('close',(code,signal)=>resolve({code,signal}));
    timer=setTimeout(()=>reject(Error('reader did not complete exact-cap handshake')),5000);
   });
   child.stdin.write(input);
   assert.deepEqual(await closed,{code:overflow?1:receiptStatus,signal:null});
   assert.equal(probe,true);assert.equal(stderr,'');
   const errors=overflow?['unreadable, invalid UTF-8 or oversized receipt']:[];
   assert.equal(stdout,JSON.stringify({consistent:!overflow,allRowsReportedPass:!overflow&&receiptStatus===0,errors})+'\n');
  }finally{
   clearTimeout(timer);child.stdin.destroy();
   if(child.exitCode===null&&child.signalCode===null)child.kill();
  }
 }
});
