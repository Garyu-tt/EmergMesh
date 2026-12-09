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
