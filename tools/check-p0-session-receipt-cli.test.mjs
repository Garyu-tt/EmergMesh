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

test('required SIP evidence controls structural PASS without exposing references',()=>{
 const r=make();
 const item={...r.rows.F.evidence[0],ref:'private-sip-observation'};
 for(const [status,evidence,code,consistent,pass] of [
  ['PASS',[item],0,true,true],['PASS',[],1,false,false],
  ['FAIL',[],2,true,false],['NOT RUN',[],2,true,false],
  ['NOT RUN',[item],1,false,false],['OUT OF SCOPE',[],1,false,false],
  ['PASS',[{...item,session:'other-private-session'}],1,false,false],
 ]){
  r.sip={required:true,status,evidence};
  const result=expect(JSON.stringify(r),code,consistent,pass);
  assert.ok(!JSON.stringify(result).includes('private-'));
 }
});

test('stdin accepts the exact byte limit and refuses one extra byte before validation',()=>{
 const r=make();
 r.environment='e'.repeat(30);r.workspace='w'.repeat(30);r.session='s'.repeat(30);
 r.sip={required:true,status:'PASS',evidence:[]};
 let count=0;
 const items=[];
 for(const row of [...Object.values(r.rows),r.sip]){
  row.evidence=Array.from({length:32},()=>({ref:'r'+String(count++).padStart(3,'0'),candidate:r.candidate,environment:r.environment,workspace:r.workspace,session:r.session,observedAt:r.start}));
  items.push(...row.evidence);
 }
 let remaining=65536-Buffer.byteLength(JSON.stringify(r));
 assert.ok(remaining>0);
 for(const item of items){
  const n=Math.min(128-item.ref.length,remaining);
  item.ref+='x'.repeat(n);remaining-=n;
 }
 assert.equal(remaining,0);
 const exact=JSON.stringify(r);assert.equal(Buffer.byteLength(exact),65536);
 expect(exact,0,true,true);
 const extend=items.find(item=>item.ref.length<128);assert.ok(extend);extend.ref+='x';
 const oversized=JSON.stringify(r);assert.equal(Buffer.byteLength(oversized),65537);
 assert.deepEqual(expect(oversized,1,false,false).errors,['unreadable, invalid UTF-8 or oversized receipt']);
});
