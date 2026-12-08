import test from 'node:test';
import assert from 'node:assert/strict';
import {checkSessionReceipt} from './check-p0-session-receipt.mjs';
const make=()=>{
 const candidate='a'.repeat(40),environment='synthetic-lab',workspace='ws-1',session='run-1';
 const start='2026-01-01T00:00:00.000Z',end='2026-01-01T00:01:00.000Z';
 const rows=Object.fromEntries(['F','T','M','G','Recovery'].map(g=>[g,{status:'PASS',evidence:[{ref:'synthetic-'+g,candidate,environment,workspace,session,observedAt:start}]}]));
 return {schemaVersion:1,candidate,environment,workspace,session,start,end,authorizationRef:'synthetic-auth',operator:'operator-1',reviewer:'reviewer-2',rows,sip:{required:false,status:'OUT OF SCOPE',scopeApprovalRef:'synthetic-scope'}};
};
const check=r=>checkSessionReceipt(JSON.stringify(r));
test('a structurally complete synthetic receipt reports all rows PASS, not authorization',()=>assert.deepEqual(check(make()),{consistent:true,allRowsReportedPass:true,errors:[]}));
test('a missing or failed gate cannot report all rows PASS',()=>{
 for(const status of ['FAIL','NOT RUN']){const r=make();r.rows.G={status,evidence:[]};assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]});}
});
test('each gate requires evidence and an exact identity and time binding',()=>{
 for(const gate of ['F','T','M','G','Recovery']){
  const empty=make();empty.rows[gate].evidence=[];assert.equal(check(empty).consistent,false);
  for(const key of ['candidate','environment','workspace','session','observedAt']){const r=make();r.rows[gate].evidence[0][key]='wrong';assert.equal(check(r).consistent,false,gate+': '+key);}
 }
});
test('reject malformed UTC interval, extra/missing gate, same reviewer, optional whole row',()=>{
 for(const change of [r=>r.start=r.end,r=>r.start='2026-02-30T00:00:00.000Z',r=>delete r.rows.F,r=>r.rows.Other=r.rows.F,r=>r.reviewer=r.operator,r=>r.rows.M.status='OUT OF SCOPE',r=>r.rows.F.status='NOT RUN',r=>r.candidate='a',r=>r.authorizationRef='']){const r=make();change(r);assert.equal(check(r).consistent,false);}
});
test('SIP may be omitted only by explicit scope decision; if required, it must report PASS',()=>{
 const r=make();delete r.sip.scopeApprovalRef;assert.equal(check(r).consistent,false);
 r.sip={required:true,status:'NOT RUN',evidence:[]};assert.equal(check(r).allRowsReportedPass,false);
 r.sip.status='PASS';assert.equal(check(r).consistent,false);
 r.sip.evidence=r.rows.M.evidence;assert.equal(check(r).allRowsReportedPass,true);
});
test('malformed or oversized text never passes',()=>{for(const json of [null,{},'null','{',' '.repeat(65537),'['.repeat(15000)+'0'+']'.repeat(15000)])assert.equal(checkSessionReceipt(json).consistent,false);});
test('ambiguous duplicate fields and noncanonical text fail closed',()=>{
 const json=JSON.stringify(make());assert.equal(checkSessionReceipt(json.replace('"schemaVersion":1','"schemaVersion":2,"schemaVersion":1')).consistent,false);
 assert.equal(checkSessionReceipt(' '+json).consistent,false);
});

test('every mandatory and required SIP row enforces evidence bounds and identity',()=>{
 for(const gate of ['F','T','M','G','Recovery','SIP']){
  const r=make();
  r.sip={required:true,status:'PASS',evidence:[{...r.rows.M.evidence[0],ref:'synthetic-SIP'}]};
  const row=gate==='SIP'?r.sip:r.rows[gate];
  const sample={...row.evidence[0]};
  row.evidence=Array.from({length:32},(_,i)=>({...sample,ref:'evidence-'+i,observedAt:i%2?r.end:r.start}));
  assert.equal(check(r).allRowsReportedPass,true,gate+': inclusive bounds');
  row.evidence.push({...sample,ref:'overflow'});
  assert.equal(check(r).consistent,false,gate+': 33 evidence entries');
  row.evidence.pop();
  for(const key of ['candidate','environment','workspace','session','ref','observedAt']){
   const original=row.evidence[31][key];
   row.evidence[31][key]=key==='ref'?'':key==='observedAt'?'2026-01-01T00:01:00.001Z':'wrong';
   assert.equal(check(r).consistent,false,gate+': mismatched '+key);
   row.evidence[31][key]=original;
  }
  row.evidence[31].observedAt='2025-12-31T23:59:59.999Z';
  assert.equal(check(r).consistent,false,gate+': before start');
  row.evidence[31].observedAt=r.start;
  assert.equal(check(r).allRowsReportedPass,true,gate+': corrected evidence');
 }
});

test('compact receipt size limit is inclusive and checked before parsing',()=>{
 const r=make();
 for(const key of ['environment','workspace','session'])r[key]='x'.repeat(128);
 r.sip={required:true,status:'PASS',evidence:[]};
 for(const row of [...Object.values(r.rows),r.sip]){
  row.evidence=Array.from({length:32},(_,i)=>({ref:'e'+i,candidate:r.candidate,environment:r.environment,workspace:r.workspace,session:r.session,observedAt:r.start}));
 }
 const rows=[...Object.values(r.rows),r.sip];
 let excess=JSON.stringify(r).length-65536;
 assert.equal(excess>0,true);
 for(const row of rows)for(const entry of row.evidence){
  for(const key of ['environment','workspace','session'])assert.equal(entry[key],r[key]);
 }
 // Reduce common identifiers and update every corresponding evidence binding.
 while(excess>=193){
  const key=['environment','workspace','session'].find(k=>r[k].length>1);
  assert.equal(typeof key,'string');
  r[key]=r[key].slice(1);
  for(const row of rows)for(const entry of row.evidence)entry[key]=r[key];
  excess=JSON.stringify(r).length-65536;
 }
 // Adjust evidence reference lengths independently to land on the exact limit.
 for(const row of rows)for(const entry of row.evidence){
  const delta=Math.min(entry.ref.length-1,Math.max(0,excess));
  entry.ref=entry.ref.slice(0,entry.ref.length-delta);excess-=delta;
 }
 assert.equal(excess,0);
 assert.equal(JSON.stringify(r).length,65536);
 assert.equal(check(r).allRowsReportedPass,true);
 r.sip.evidence[0].ref+='x';
 assert.equal(JSON.stringify(r).length,65537);
 assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['invalid receipt input']});
 r.sip.evidence[0].ref=r.sip.evidence[0].ref.slice(0,-1);
 assert.equal(check(r).allRowsReportedPass,true);
});
