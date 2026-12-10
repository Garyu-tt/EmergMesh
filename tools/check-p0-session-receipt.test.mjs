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

test('a shared evidence reference must describe the same observation time',()=>{
 const gates=['F','T','M','G','Recovery'];
 for(const first of gates)for(const second of gates){
  const r=make();
  const shared={...r.rows[first].evidence[0]};
  r.rows[second].evidence.push(shared);
  assert.equal(check(r).allRowsReportedPass,true);
  shared.observedAt=r.end;
  const bad=check(r);
  assert.equal(bad.consistent,false);
  assert.equal(bad.allRowsReportedPass,false);
  assert.ok(bad.errors.some(x=>x.includes('conflicting observation time')));
 }
 for(const gate of gates){
  const r=make();
  r.sip={required:true,status:'PASS',evidence:[{...r.rows[gate].evidence[0]}]};
  assert.equal(check(r).allRowsReportedPass,true);
  r.sip.evidence[0].observedAt=r.end;
  assert.equal(check(r).consistent,false);
  assert.equal(check(r).allRowsReportedPass,false);
 }
 const distinct=make();
 distinct.rows.T.evidence.push({...distinct.rows.T.evidence[0],ref:'synthetic-T-after',observedAt:distinct.end});
 assert.equal(check(distinct).allRowsReportedPass,true);
});

test('opaque identity bounds apply even when every evidence binding agrees',()=>{
 const cases=[['Z',true],['A._-9',true],['A'+'z'.repeat(127),true],['',false],['A'+'z'.repeat(128),false],['_A',false],['A\n',false],['A\r',false],['A\u0000',false],['A\u2028',false],['Aé',false],['A😀',false],['A B',false],['A/B',false]];
 for(const [value,valid] of cases){
  for(const key of ['environment','workspace','session','authorizationRef','operator','reviewer','scopeApprovalRef','ref','sipRef']){
   const r=make();
   if(key==='scopeApprovalRef')r.sip.scopeApprovalRef=value;
   else if(key==='ref')r.rows.F.evidence[0].ref=value;
   else if(key==='sipRef')r.sip={required:true,status:'PASS',evidence:[{...r.rows.F.evidence[0],ref:value}]};
   else{
    r[key]=value;
    if(['environment','workspace','session'].includes(key))for(const row of Object.values(r.rows))row.evidence[0][key]=value;
   }
   const result=check(r);
   assert.equal(result.consistent,valid,key+': '+JSON.stringify(value));
   assert.equal(result.allRowsReportedPass,valid);
  }
 }
});
test('candidate must be an exact lowercase hexadecimal commit identity',()=>{
 for(const [value,valid] of [['0'.repeat(40),true],['abcdef0123'.repeat(4),true],['a'.repeat(39),false],['a'.repeat(41),false],['A'.repeat(40),false],['g'.repeat(40),false],['a'.repeat(40)+'\n',false],['a'.repeat(39)+'\u0000',false]]){
  const r=make();r.candidate=value;
  for(const row of Object.values(r.rows))row.evidence[0].candidate=value;
  const result=check(r);
  assert.equal(result.consistent,valid,JSON.stringify(value));
  assert.equal(result.allRowsReportedPass,valid);
 }
});
