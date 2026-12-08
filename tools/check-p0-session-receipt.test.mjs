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


// Treat required SIP like each ordinary gate, including exact time and count bounds.
const rowNames=['F','T','M','G','Recovery','SIP'];
function receiptWithRow(name){
 const r=make();
 if(name==='SIP')r.sip={required:true,status:'PASS',evidence:[{...r.rows.M.evidence[0],ref:'synthetic-SIP'}]};
 return [r,name==='SIP'?r.sip:r.rows[name]];
}
test('every required gate accepts both UTC endpoints and rejects a valid timestamp one millisecond outside',()=>{
 for(const name of rowNames){
  for(const [delta,expected] of [[-1,false],[0,true],[1,true],[59999,true],[60000,true],[60001,false]]){
   const [r,row]=receiptWithRow(name);
   row.evidence[0].observedAt=new Date(Date.parse(r.start)+delta).toISOString();
   const result=check(r);
   assert.equal(result.consistent,expected,name+': '+delta);
   assert.equal(result.allRowsReportedPass,expected,name+': '+delta);
  }
 }
});
test('every required gate accepts 32 evidence entries and rejects 33 or an invalid final entry',()=>{
 for(const name of rowNames){
  const [r,row]=receiptWithRow(name),item=row.evidence[0];
  row.evidence=Array.from({length:32},(_,i)=>({...item,ref:'synthetic-ref-'+i}));
  assert.equal(check(r).allRowsReportedPass,true,name);
  row.evidence.push({...item,ref:'synthetic-ref-32'});
  assert.equal(check(r).consistent,false,name);
  row.evidence.pop();
  row.evidence[31].session='another-session';
  assert.equal(check(r).consistent,false,name);
 }
});
test('FAIL and NOT RUN in any required gate never report complete success',()=>{
 for(const name of rowNames){
  const [r,row]=receiptWithRow(name);
  row.status='FAIL';
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]},name);
  row.status='NOT RUN';
  assert.equal(check(r).consistent,false,name);
  row.evidence=[];
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]},name);
 }
});


test('compact receipt budget accepts exactly 65536 ASCII characters and rejects 65537',()=>{
 const [r]=receiptWithRow('SIP');
 r.environment='e'.repeat(128);
 const rows=[...Object.values(r.rows),r.sip];
 for(const row of rows){
  const item={...row.evidence[0],environment:r.environment};
  row.evidence=Array.from({length:32},()=>({...item,ref:'r'}));
 }
 let budget=65536-JSON.stringify(r).length;
 assert.ok(budget>=0);
 for(const row of rows)for(const item of row.evidence){
  const n=Math.min(budget,126);
  item.ref+='x'.repeat(n);budget-=n;
 }
 assert.equal(budget,0);
 const json=JSON.stringify(r);
 assert.equal(json.length,65536);
 assert.deepEqual(checkSessionReceipt(json),{consistent:true,allRowsReportedPass:true,errors:[]});
 r.sip.evidence[31].ref+='x';
 const oversized=JSON.stringify(r);
 assert.equal(oversized.length,65537);
 assert.deepEqual(checkSessionReceipt(oversized),{consistent:false,allRowsReportedPass:false,errors:['invalid receipt input']});
});

test('shared references must remain consistent even when either row reports FAIL',()=>{
 for(const first of rowNames)for(const second of rowNames){
  if(first===second)continue;
  for(const firstStatus of ['PASS','FAIL'])for(const secondStatus of ['PASS','FAIL']){
   const [r]=receiptWithRow('SIP');
   const a=first==='SIP'?r.sip:r.rows[first],b=second==='SIP'?r.sip:r.rows[second];
   a.status=firstStatus;b.status=secondStatus;
   a.evidence[0].ref='constructor';
   b.evidence[0]={...a.evidence[0]};
   const allPass=firstStatus==='PASS'&&secondStatus==='PASS';
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:allPass,errors:[]});
   b.evidence[0].observedAt=r.end;
   const bad=check(r);
   assert.equal(bad.consistent,false);
   assert.equal(bad.allRowsReportedPass,false);
   assert.ok(bad.errors.some(x=>x.includes('conflicting observation time')));
   // References are opaque and case-sensitive, not object property keys.
   b.evidence[0].ref='Constructor';
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:allPass,errors:[]});
  }
 }
});

test('failed rows still require every evidence field and exact session binding',()=>{
 for(const name of rowNames){
  for(const status of ['PASS','FAIL']){
   for(const key of ['ref','candidate','environment','workspace','session','observedAt']){
    for(const kind of ['missing','wrong']){
     const [r,row]=receiptWithRow(name);
     row.status=status;
     if(kind==='missing')delete row.evidence[0][key];
     else row.evidence[0][key]=key==='ref'?'invalid ref':key==='observedAt'?'2026-01-01T00:01:00.001Z':'different';
     const result=check(r);
     assert.equal(result.consistent,false,name+': '+status+' '+key+' '+kind);
     assert.equal(result.allRowsReportedPass,false);
     assert.ok(result.errors.some(e=>e.startsWith(name+':')));
    }
   }
  }
 }
});

test('receipt identifiers obey ASCII grammar and exact length bounds in every field',()=>{
 const fields=['environment','workspace','session','authorizationRef','operator','reviewer','ref','scopeApprovalRef'];
 for(const field of fields){
  for(const [value,valid] of [['A',true],['0',true],['a._-Z9',true],['a'.repeat(128),true],['a'.repeat(129),false],['',false],['-a',false],['.a',false],['_a',false],['a b',false],['a\n',false],['a\r',false],['a\t',false],['a\u0000',false],['aé',false],['а',false],['a/1',false],['a:1',false],['a😀',false], [1,false],[null,false]]){
   const r=make();
   if(field==='ref')r.rows.F.evidence[0].ref=value;
   else if(field==='scopeApprovalRef')r.sip.scopeApprovalRef=value;
   else {
    r[field]=value;
    if(['environment','workspace','session'].includes(field))
     for(const row of Object.values(r.rows))for(const item of row.evidence)item[field]=value;
   }
   const result=check(r);
   assert.equal(result.consistent,valid,field+': '+JSON.stringify(value));
   assert.equal(result.allRowsReportedPass,valid,field+': '+JSON.stringify(value));
  }
 }
});

test('every gate and required SIP reject malformed row and evidence shapes',()=>{
 for(const name of rowNames){
  for(const invalid of [null,false,0,'PASS',[],{}, {status:'PASS'}]){
   const [r]=receiptWithRow(name);
   if(name==='SIP')r.sip=invalid;else r.rows[name]=invalid;
   const result=check(r);
   assert.equal(result.consistent,false,name+': malformed row');
   assert.equal(result.allRowsReportedPass,false);
  }
  for(const change of [
   row=>row.extra=true,row=>delete row.status,row=>delete row.evidence,
   row=>row.status=['PASS'],row=>row.status='pass',row=>row.status=null,
   row=>row.evidence={},row=>row.evidence='evidence',row=>row.evidence=null,
   row=>row.evidence[0]=null,row=>row.evidence[0]=[],
   row=>row.evidence[0].extra=true
  ]){
   const [r,row]=receiptWithRow(name);change(row);
   const result=check(r);
   assert.equal(result.consistent,false,name+': malformed member');
   assert.equal(result.allRowsReportedPass,false);
   assert.ok(result.errors.some(e=>e.startsWith(name+':')));
  }
 }
});
test('top-level, gate map and SIP scope decision have exact own fields',()=>{
 for(const change of [
  r=>r.extra=true,r=>delete r.operator,r=>r.rows.extra=r.rows.F,
  r=>r.rows=null,r=>r.rows=[],r=>r.sip.extra=true,
  r=>r.sip.required=0,r=>r.sip.required='false',r=>r.sip.required=null,
  r=>r.sip.evidence=[],r=>r.sip.status='PASS',r=>delete r.sip.required
 ]){
  const r=make();change(r);
  const result=check(r);
  assert.equal(result.consistent,false);
  assert.equal(result.allRowsReportedPass,false);
 }
 assert.deepEqual(check(make()),{consistent:true,allRowsReportedPass:true,errors:[]});
});
