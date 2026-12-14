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

test('every required row refuses noncanonical shapes and extra fields',()=>{
 for(const name of rowNames){
  for(const variant of ['null','array','string','missing-status','missing-evidence','extra','proto','status-array','evidence-object']){
   const [r,row]=receiptWithRow(name);
   let replacement=row;
   switch(variant){
    case 'null':replacement=null;break;
    case 'array':replacement=[];break;
    case 'string':replacement='PASS';break;
    case 'missing-status':delete row.status;break;
    case 'missing-evidence':delete row.evidence;break;
    case 'extra':row.extra=true;break;
    case 'proto':Object.defineProperty(row,'__proto__',{value:{status:'PASS'},enumerable:true});break;
    case 'status-array':row.status=['PASS'];break;
    case 'evidence-object':row.evidence={0:row.evidence[0],length:1};break;
   }
   if(name==='SIP')r.sip=replacement;else r.rows[name]=replacement;
   const result=check(r);
   assert.equal(result.consistent,false,name+': '+variant);
   assert.equal(result.allRowsReportedPass,false);
   assert.ok(result.errors.some(e=>e.startsWith(name+':')));
  }
  const [valid]=receiptWithRow(name);
  assert.equal(check(valid).allRowsReportedPass,true,name);
 }
});


test('receipt envelope requires exact fields and canonical candidate and version',()=>{
 const invalidEnvelope=r=>{
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['invalid receipt fields']});
 };
 const original=make();
 for(const key of Object.keys(original)){
  const r=make();delete r[key];invalidEnvelope(r);
 }
 for(const key of ['extra','constructor','__proto__']){
  const r=make();
  Object.defineProperty(r,key,{value:'unexpected',enumerable:true});
  invalidEnvelope(r);
 }
 for(const r of [null,[],true,1,'receipt'])invalidEnvelope(r);
 for(const version of [0,2,'1',true,null,[],{}]){
  const r=make();r.schemaVersion=version;
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['invalid version or candidate']});
 }
 for(const candidate of ['','a'.repeat(39),'a'.repeat(41),'A'.repeat(40),'g'.repeat(40),'a'.repeat(39)+'\n',null,1,true,[],{}]){
  const r=make();r.candidate=candidate;
  for(const row of Object.values(r.rows))for(const item of row.evidence)item.candidate=candidate;
  assert.equal(check(r).consistent,false);
  assert.equal(check(r).allRowsReportedPass,false);
  assert.ok(check(r).errors.includes('invalid version or candidate'));
 }
 for(const candidate of ['0'.repeat(39)+'1','0123456789abcdef'.repeat(2)+'01234567','f'.repeat(40)]){
  const r=make();r.candidate=candidate;
  for(const row of Object.values(r.rows))for(const item of row.evidence)item.candidate=candidate;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
 }
});

test('UTC timestamps require canonical calendar dates and millisecond precision',()=>{
 const invalid=['2026-02-29T00:00:00.000Z','2026-01-01T00:00:00Z','2026-01-01T00:00:00.00Z','2026-01-01T00:00:00.000+00:00','2026-01-01t00:00:00.000z','2025-12-31T24:00:00.000Z','2026-01-01T00:00:60.000Z','2026-01-01T00:00:00.000Z\n',null,0];
 for(const value of invalid){
  for(const key of ['start','end']){
   const r=make();r[key]=value;
   const result=check(r);
   assert.equal(result.consistent,false,key);
   assert.equal(result.allRowsReportedPass,false,key);
   assert.ok(result.errors.includes('invalid UTC interval'),key);
  }
  for(const name of rowNames){
   const [r,row]=receiptWithRow(name);
   // Wide valid interval prevents an out-of-range date from masking a format defect.
   r.start='2025-12-30T00:00:00.000Z';r.end='2026-03-01T00:00:00.000Z';
   row.evidence[0].observedAt=value;
   const result=check(r);
   assert.equal(result.consistent,false,name);
   assert.equal(result.allRowsReportedPass,false,name);
   assert.ok(result.errors.includes(name+': observation outside session'),name);
  }
 }
 const [r]=receiptWithRow('SIP');
 r.start='2024-02-29T00:00:00.000Z';r.end='2024-03-01T00:00:00.000Z';
 for(const row of [...Object.values(r.rows),r.sip])row.evidence[0].observedAt=r.start;
 assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
});

test('out-of-scope SIP requires an exact decision without evidence or coercion',()=>{
 const variants=[
  s=>delete s.required,s=>delete s.status,s=>delete s.scopeApprovalRef,
  s=>s.required=0,s=>s.required='false',s=>s.required=null,s=>s.required=true,
  s=>s.status='PASS',s=>s.status='FAIL',s=>s.status='NOT RUN',s=>s.status=['OUT OF SCOPE'],
  s=>s.evidence=[],s=>s.extra=true,
  s=>Object.defineProperty(s,'__proto__',{value:{required:false},enumerable:true})
 ];
 for(const change of variants){
  const r=make();change(r.sip);
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['SIP: missing explicit scope decision']});
 }
 for(const value of [null,false,[],{},'OUT OF SCOPE']){
  const r=make();r.sip=value;
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['SIP: missing explicit scope decision']});
 }
 const r=make();
 assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
 r.sip={required:true,status:'PASS',evidence:[{...r.rows.F.evidence[0]}]};
 assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
 r.sip.scopeApprovalRef='synthetic-scope';
 assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['SIP: missing explicit scope decision']});
});

test('every required row refuses malformed evidence records and unexpected fields',()=>{
 for(const name of rowNames){
  for(const status of ['PASS','FAIL']){
   for(const variant of ['null','array','string','number','extra','proto','ref-array']){
    const [r,row]=receiptWithRow(name);
    row.status=status;
    const item=row.evidence[0];
    switch(variant){
     case 'null':row.evidence[0]=null;break;
     case 'array':row.evidence[0]=[item];break;
     case 'string':row.evidence[0]='evidence';break;
     case 'number':row.evidence[0]=1;break;
     case 'extra':item.extra=true;break;
     case 'proto':Object.defineProperty(item,'__proto__',{value:'unexpected',enumerable:true});break;
     case 'ref-array':item.ref=[item.ref];break;
    }
    const result=check(r);
    assert.equal(result.consistent,false,name+': '+status+' '+variant);
    assert.equal(result.allRowsReportedPass,false);
    assert.ok(result.errors.includes(name+': invalid evidence fields'));
   }
   const [r,row]=receiptWithRow(name);
   row.status=status;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('receipt identifiers are bounded ASCII tokens without implicit coercion',()=>{
 const fields=['environment','workspace','session','authorizationRef','operator','reviewer'];
 const binding=['environment','workspace','session'];
 const setField=(r,key,value)=>{
  r[key]=value;
  if(binding.includes(key))for(const row of Object.values(r.rows))for(const item of row.evidence)item[key]=value;
 };
 const invalid=['','a'.repeat(129),'-first','.first','_first','a b','a\n','a\r','a\0','é','a/b',null,1,true,[],{}];
 for(const key of fields){
  for(const value of ['a','A0._-','z'.repeat(128)]){
   const r=make();setField(r,key,value);assert.equal(check(r).allRowsReportedPass,true,key);
  }
  for(const value of invalid){
   const r=make();setField(r,key,value);const result=check(r);
   assert.equal(result.consistent,false,key);
   assert.equal(result.allRowsReportedPass,false,key);
  }
 }
 for(const value of invalid){
  const r=make();r.rows.F.evidence[0].ref=value;
  assert.equal(check(r).consistent,false);
  r.rows.F.evidence[0].ref='synthetic-F';r.sip.scopeApprovalRef=value;
  assert.equal(check(r).consistent,false);
 }
 for(const value of ['a','A0._-','z'.repeat(128)]){
  const r=make();r.rows.F.evidence[0].ref=value;r.sip.scopeApprovalRef=value;
  assert.equal(check(r).allRowsReportedPass,true);
 }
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

test('FAIL evidence obeys the same count and final-reference boundaries as PASS',()=>{
 for(const name of rowNames){
  const [r,row]=receiptWithRow(name);
  row.status='FAIL';
  const item=row.evidence[0];
  row.evidence=[];
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]},name);
  row.evidence=Array.from({length:32},(_,i)=>({...item,ref:'failed-'+i}));
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]},name);
  row.evidence.push({...item,ref:'failed-32'});
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[name+': invalid row']},name);
  row.evidence.pop();
  row.evidence[31]={...row.evidence[0],observedAt:r.end};
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']},name);
  row.evidence[31].observedAt=r.start;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]},name);
 }
});

test('independent receipt errors survive multiple failures and partial correction',()=>{
 for(const name of rowNames){
  const [r,row]=receiptWithRow(name);
  const item=row.evidence[0];
  const originalRef=item.ref;
  item.ref='invalid ref';
  r.reviewer=r.operator;
  const other=name==='F'?'T':'F';
  r.rows[other].evidence=[];
  const expected=['operator and reviewer must differ',name+': invalid evidence fields',other+': missing evidence'].sort();
  const assertErrors=errors=>{
   const result=check(r);
   assert.deepEqual(result,{consistent:false,allRowsReportedPass:false,errors:result.errors});
   assert.deepEqual([...result.errors].sort(),[...errors].sort(),name);
  };
  assertErrors(expected);
  item.ref=originalRef;
  assertErrors(expected.filter(e=>e!==name+': invalid evidence fields'));
  r.reviewer='reviewer-2';
  assertErrors([other+': missing evidence']);
  r.rows[other].evidence=make().rows[other].evidence;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]},name);
 }
});

test('a null Git object ID cannot bind a recorded gate or SIP outcome',()=>{
 for(const gate of rowNames)for(const status of ['PASS','FAIL']){
  const r=make();
  const candidate='0'.repeat(40);
  r.candidate=candidate;
  for(const g of Object.keys(r.rows))r.rows[g]={status:'NOT RUN',evidence:[]};
  r.sip={required:true,status:'NOT RUN',evidence:[]};
  assert.equal(check(r).consistent,true);
  const row=gate==='SIP'?r.sip:r.rows[gate];
  row.status=status;
  row.evidence=[{ref:'observation',candidate,environment:r.environment,workspace:r.workspace,session:r.session,observedAt:r.start}];
  assert.equal(check(r).consistent,false,gate+' '+status);
 }
});

test('all combinations of recorded and unrun gates preserve receipt outcome and placeholder rules',()=>{
 const statuses=['PASS','FAIL','NOT RUN'];
 for(const required of [false,true]){
  const names=required?rowNames:rowNames.slice(0,-1);
  for(let code=0;code<3**names.length;code++){
   const [r]=receiptWithRow(required?'SIP':'F');
   let digits=code;
   const selected=names.map(()=>{const status=statuses[digits%3];digits=Math.floor(digits/3);return status;});
   for(const [index,name] of names.entries()){
    const row=name==='SIP'?r.sip:r.rows[name];
    row.status=selected[index];
    if(row.status!=='PASS')row.evidence=[];
   }
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:selected.every(s=>s==='PASS'),errors:[]});
   r.candidate='0'.repeat(40);
   for(const name of names)for(const item of (name==='SIP'?r.sip:r.rows[name]).evidence)item.candidate=r.candidate;
   const untouched=selected.every(s=>s==='NOT RUN');
   assert.deepEqual(check(r),{consistent:untouched,allRowsReportedPass:false,errors:untouched?[]:['recorded outcomes require a non-placeholder candidate']});
  }
 }
});

test('direct receipt input shares the CLI UTF-8 byte limit before parsing',()=>{
 for(const glyph of ['é','€','😀'])for(const size of [65535,65536,65537]){
  const width=Buffer.byteLength(glyph);
  const count=Math.floor((size-2)/width);
  const json=JSON.stringify(glyph.repeat(count)+'a'.repeat(size-2-count*width));
  assert.equal(Buffer.byteLength(json),size);
  assert.ok(json.length<65536);
  assert.deepEqual(checkSessionReceipt(json),{
   consistent:false,allRowsReportedPass:false,
   errors:[size>65536?'invalid receipt input':'invalid receipt fields']
  },`${width} bytes per glyph, ${size} bytes total`);
 }
});

test('placeholder diagnostics remain fail-closed with malformed gate containers',()=>{
 const placeholder='recorded outcomes require a non-placeholder candidate';
 const blank=()=>{
  const r=make();r.candidate='0'.repeat(40);
  for(const g of Object.keys(r.rows))r.rows[g]={status:'NOT RUN',evidence:[]};
  r.sip={required:true,status:'NOT RUN',evidence:[]};
  return r;
 };
 const rejected=(r,errors)=>assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors});
 for(const rows of [null,[],false,'bad',{}]){
  const r=blank();r.rows=rows;r.sip.status='FAIL';
  rejected(r,['required gates must occur exactly once',placeholder]);
  r.sip.status='NOT RUN';
  rejected(r,['required gates must occur exactly once']);
 }
 for(const name of ['F','T','M','G','Recovery']){
  const r=blank();r.rows[name]=null;r.sip.status='FAIL';
  rejected(r,[name+': invalid row',placeholder]);
  r.sip.status='NOT RUN';
  rejected(r,[name+': invalid row']);
 }
 for(const sip of [null,[],false,'bad',{}]){
  const r=blank();r.sip=sip;
  rejected(r,['SIP: missing explicit scope decision']);
  r.rows.F.status='FAIL';
  rejected(r,['SIP: missing explicit scope decision',placeholder]);
 }
 assert.deepEqual(check(blank()),{consistent:true,allRowsReportedPass:false,errors:[]});
});

test('late conflicting observation at full receipt capacity is not hidden by the byte limit',()=>{
 for(const status of ['PASS','FAIL'])for(const reverse of [false,true]){
  const candidate='a'.repeat(40),environment='e'.repeat(128),workspace='ws-1',session='run-1';
  const start='2026-01-01T00:00:00.000Z',end='2026-01-01T00:01:00.000Z';
  const observedAt=reverse?end:start;
  const row=()=>({status:'PASS',evidence:Array.from({length:32},()=>({ref:'r',candidate,environment,workspace,session,observedAt}))});
  const rows=Object.fromEntries(['F','T','M','G','Recovery'].map(g=>[g,row()]));
  const sip={required:true,...row(),status};
  const receipt={schemaVersion:1,candidate,environment,workspace,session,start,end,authorizationRef:'synthetic-auth',operator:'operator-1',reviewer:'reviewer-2',rows,sip};
  const first=rows.F.evidence[0],last=sip.evidence[31];
  first.ref=last.ref='shared-observation';
  let budget=65536-Buffer.byteLength(JSON.stringify(receipt));
  for(const r of [...Object.values(rows),sip])for(const item of r.evidence){
   if(item===first||item===last)continue;
   const n=Math.min(budget,127);item.ref+='x'.repeat(n);budget-=n;
  }
  assert.equal(budget,0);
  const check=()=>{const json=JSON.stringify(receipt);assert.equal(Buffer.byteLength(json),65536);return checkSessionReceipt(json)};
  assert.deepEqual(check(),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  last.observedAt=reverse?start:end;
  assert.deepEqual(check(),{consistent:false,allRowsReportedPass:false,errors:['SIP: conflicting observation time for evidence ref']});
  last.observedAt=observedAt;
  assert.deepEqual(check(),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
 }
});

test('conflicting observations never replace the first timestamp for the same reference',()=>{
 for(const name of rowNames)for(const status of ['PASS','FAIL'])for(const reverse of [false,true]){
  const [r,row]=receiptWithRow(name);
  row.status=status;
  const first=reverse?r.end:r.start,other=reverse?r.start:r.end;
  const item={...row.evidence[0],observedAt:first};
  row.evidence=[item,{...item,observedAt:other},{...item,observedAt:other},{...item}];
  const diagnostic=name+': conflicting observation time for evidence ref';
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic,diagnostic]});
  row.evidence[1].observedAt=first;
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic]});
  row.evidence[2].observedAt=first;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
 }
});

test('first observation remains authoritative across three different gates in canonical gate order',()=>{
 for(let a=0;a<rowNames.length-2;a++)for(let b=a+1;b<rowNames.length-1;b++)for(let c=b+1;c<rowNames.length;c++){
  for(const reverse of [false,true])for(const status of ['PASS','FAIL']){
   const [r]=receiptWithRow('SIP');
   const names=[rowNames[a],rowNames[b],rowNames[c]];
   const rows=names.map(name=>name==='SIP'?r.sip:r.rows[name]);
   const first=reverse?r.end:r.start,other=reverse?r.start:r.end;
   for(const [i,row] of rows.entries()){
    row.status=status;
    row.evidence=[{...row.evidence[0],ref:'shared-across-three',observedAt:i===0?first:other}];
   }
   // JSON key insertion order must not change the canonical gate traversal.
   r.rows=Object.fromEntries(Object.entries(r.rows).reverse());
   const diagnostic=name=>name+': conflicting observation time for evidence ref';
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic(names[1]),diagnostic(names[2])]});
   rows[2].evidence[0].observedAt=first;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic(names[1])]});
   rows[1].evidence[0].observedAt=first;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});


test('mixed PASS and FAIL gates preserve canonical observation conflict order',()=>{
 for(let a=0;a<rowNames.length-2;a++)for(let b=a+1;b<rowNames.length-1;b++)for(let c=b+1;c<rowNames.length;c++){
  for(const reverse of [false,true])for(let mask=1;mask<7;mask++){
   const [r]=receiptWithRow('SIP');
   const names=[rowNames[a],rowNames[b],rowNames[c]];
   const rows=names.map(name=>name==='SIP'?r.sip:r.rows[name]);
   const first=reverse?r.end:r.start,other=reverse?r.start:r.end;
   for(const [i,row] of rows.entries()){
    row.status=mask&(1<<i)?'FAIL':'PASS';
    row.evidence=[{...row.evidence[0],ref:'mixed-three-gates',observedAt:i===0?first:other}];
   }
   r.rows=Object.fromEntries(Object.entries(r.rows).reverse());
   const diagnostic=name=>name+': conflicting observation time for evidence ref';
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic(names[1]),diagnostic(names[2])]});
   rows[2].evidence[0].observedAt=first;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic(names[1])]});
   rows[1].evidence[0].observedAt=first;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]});
  }
 }
});

test('opaque observation refs remain case-sensitive and preserve complete identifier keys',()=>{
 for(const firstRef of ['shared','Shared','constructor','toString','hasOwnProperty']){
  for(const secondRef of [firstRef.toUpperCase(),firstRef+'-suffix']){
   for(let a=0;a<rowNames.length-1;a++)for(let b=a+1;b<rowNames.length;b++){
    const [r]=receiptWithRow('SIP');
    const row=name=>name==='SIP'?r.sip:r.rows[name];
    const first=row(rowNames[a]),second=row(rowNames[b]);
    first.evidence=[{...first.evidence[0],ref:firstRef,observedAt:r.start}];
    second.evidence=[{...second.evidence[0],ref:secondRef,observedAt:r.end}];
    assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
    second.evidence[0].ref=firstRef;
    assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[rowNames[b]+': conflicting observation time for evidence ref']});
    second.evidence[0].observedAt=r.start;
    assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
   }
  }
 }
});

test('numeric-looking and maximum-length observation references remain opaque',()=>{
 const prefix='a'.repeat(127);
 for(const [firstRef,secondRef] of [['1','01'],['1','1e0'],['1','1.0'],['0','00'],[prefix+'1',prefix+'2'],[prefix,prefix+'1']]){
  for(let a=0;a<rowNames.length-1;a++)for(let b=a+1;b<rowNames.length;b++){
   const [r]=receiptWithRow('SIP');
   const row=name=>name==='SIP'?r.sip:r.rows[name];
   const first=row(rowNames[a]),second=row(rowNames[b]);
   first.evidence=[{...first.evidence[0],ref:firstRef,observedAt:r.start}];
   second.evidence=[{...second.evidence[0],ref:secondRef,observedAt:r.end}];
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
   second.evidence[0].ref=firstRef;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[rowNames[b]+': conflicting observation time for evidence ref']});
   second.evidence[0].observedAt=r.start;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:true,errors:[]});
  }
 }
});

test('repeated observation conflicts within one gate retain the first time and diagnostic order',()=>{
 for(const name of rowNames)for(const status of ['PASS','FAIL'])for(const reverse of [false,true]){
  const [r,row]=receiptWithRow(name);
  const first=reverse?r.end:r.start,second=reverse?r.start:r.end;
  row.status=status;
  const original={...row.evidence[0],observedAt:first};
  row.evidence=[original,{...original,observedAt:second},{...original,observedAt:second},{...original}];
  const conflict=name+': conflicting observation time for evidence ref';
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[conflict,conflict]});
  row.evidence[1].observedAt=first;
  assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[conflict]});
  row.evidence[2].observedAt=first;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
 }
});

test('observation reference tracking is isolated to each receipt invocation',()=>{
 const pass={consistent:true,allRowsReportedPass:true,errors:[]};
 for(const name of rowNames){
  const [first,row]=receiptWithRow(name);
  row.evidence[0].ref='shared-'+name;
  assert.deepEqual(check(first),pass,name);
  const second=structuredClone(first);
  const rows=[...Object.values(second.rows),...(second.sip.required?[second.sip]:[])];
  second.session='run-2';
  for(const r of rows)for(const item of r.evidence){
   item.session=second.session;
   item.observedAt=second.end;
  }
  assert.deepEqual(check(second),pass,name);
  const bad=structuredClone(second);
  const badRow=name==='SIP'?bad.sip:bad.rows[name];
  badRow.evidence.push({...badRow.evidence[0],observedAt:bad.start});
  assert.deepEqual(check(bad),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']},name);
  assert.deepEqual(check(first),pass,name);
  assert.deepEqual(check(second),pass,name);
 }
});

test('observation tracking is fresh even when the session identifier is reused',()=>{
 const pass={consistent:true,allRowsReportedPass:true,errors:[]};
 for(const name of rowNames)for(const context of ['same','candidate','environment','workspace']){
  const [first,row]=receiptWithRow(name);
  row.evidence[0].ref='shared-reused-session';
  const second=structuredClone(first);
  if(context==='candidate')second.candidate='b'.repeat(40);
  else if(context!=='same')second[context]='other-'+context;
  for(const r of [...Object.values(second.rows),...(second.sip.required?[second.sip]:[])])for(const item of r.evidence){
   for(const key of ['candidate','environment','workspace','session'])item[key]=second[key];
   item.observedAt=second.end;
  }
  assert.deepEqual(check(first),pass,name+': '+context);
  assert.deepEqual(check(second),pass,name+': '+context);
  const bad=structuredClone(second);
  const badRow=name==='SIP'?bad.sip:bad.rows[name];
  badRow.evidence.push({...badRow.evidence[0],observedAt:bad.start});
  assert.deepEqual(check(bad),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']});
  assert.deepEqual(check(first),pass,name+': '+context);
  assert.deepEqual(check(second),pass,name+': '+context);
 }
});

test('partial and rejected receipt outcomes cannot affect later checks of the same session',()=>{
 const pass={consistent:true,allRowsReportedPass:true,errors:[]};
 const partial={consistent:true,allRowsReportedPass:false,errors:[]};
 for(const name of rowNames)for(const status of ['FAIL','NOT RUN']){
  const [first,row]=receiptWithRow(name);
  const [second,secondRow]=receiptWithRow(name);
  row.evidence[0].observedAt=first.end;
  row.status=status;
  if(status==='NOT RUN')row.evidence=[];
  secondRow.evidence[0].observedAt=second.start;
  const bad=structuredClone(second);
  const badRow=name==='SIP'?bad.sip:bad.rows[name];
  badRow.evidence.push({...badRow.evidence[0],observedAt:bad.end});
  assert.deepEqual(check(first),partial,name+': '+status);
  assert.deepEqual(check(second),pass,name+': '+status);
  assert.deepEqual(check(bad),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']});
  assert.deepEqual(check(first),partial,name+': '+status);
  assert.deepEqual(check(second),pass,name+': '+status);
 }
});

test('interleaved observation conflicts retain an independent first time for each reference',()=>{
 for(const reverse of [false,true])for(const status of ['PASS','FAIL'])for(const swapped of [false,true]){
  const r=make();
  const a=reverse?r.end:r.start,b=reverse?r.start:r.end;
  const item=r.rows.F.evidence[0];
  const first={...item,ref:'interleave-A',observedAt:a};
  const second={...item,ref:'interleave-B',observedAt:b};
  r.rows.F.evidence=swapped?[second,first]:[first,second];
  r.rows.T.evidence=[{...second},{...first}];
  r.rows.M={status,evidence:[{...first,observedAt:b},{...second}]};
  r.rows.G.evidence=[{...first},{...second,observedAt:a}];
  r.sip={required:true,status:'PASS',evidence:[{...second,observedAt:a},{...first,observedAt:b}]};
  const conflict=name=>name+': conflicting observation time for evidence ref';
  const bad=errors=>({consistent:false,allRowsReportedPass:false,errors});
  assert.deepEqual(check(r),bad([conflict('M'),conflict('G'),conflict('SIP'),conflict('SIP')]));
  r.rows.M.evidence[0].observedAt=a;
  r.sip.evidence[1].observedAt=a;
  assert.deepEqual(check(r),bad([conflict('G'),conflict('SIP')]));
  r.rows.G.evidence[1].observedAt=b;
  r.sip.evidence[0].observedAt=b;
  assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
 }
});

test('structurally invalid rows do not seed or conflict with valid observation refs',()=>{
 for(const invalidName of rowNames)for(const validName of rowNames){
  if(invalidName===validName)continue;
  for(const malformed of ['too many evidence items','extra row field'])for(const status of ['PASS','FAIL']){
   const [r]=receiptWithRow('SIP');
   const row=name=>name==='SIP'?r.sip:r.rows[name];
   const invalid=row(invalidName),valid=row(validName);
   const item={...valid.evidence[0],ref:'shared-with-invalid-row'};
   valid.status=status;
   valid.evidence=[{...item,observedAt:r.start}];
   invalid.evidence=[{...item,observedAt:r.end}];
   if(malformed==='too many evidence items')
    invalid.evidence=Array.from({length:33},()=>({...invalid.evidence[0]}));
   else invalid.unexpected=true;
   const diagnostic=invalidName==='SIP'&&malformed==='extra row field'
    ?'SIP: missing explicit scope decision':invalidName+': invalid row';
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[diagnostic]});
   delete invalid.unexpected;
   invalid.evidence=[{...item,observedAt:r.start}];
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('invalid status values cannot seed shared observation timestamps',()=>{
 for(const invalidName of rowNames)for(const validName of rowNames){
  if(invalidName===validName)continue;
  for(const invalidStatus of [null,0,['PASS'],'pass','OUT OF SCOPE'])for(const status of ['PASS','FAIL']){
   const [r]=receiptWithRow('SIP');
   const row=name=>name==='SIP'?r.sip:r.rows[name];
   const invalid=row(invalidName),valid=row(validName);
   const item={...valid.evidence[0],ref:'invalid-status-shared'};
   invalid.status=invalidStatus;
   invalid.evidence=[{...item,observedAt:r.end}];
   valid.status=status;
   valid.evidence=[{...item,observedAt:r.start}];
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[invalidName+': invalid row']});
   invalid.status='PASS';
   invalid.evidence[0].observedAt=r.start;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('malformed evidence shapes cannot seed or conflict with valid observation references',()=>{
 for(const malformedName of rowNames)for(const validName of rowNames){
  if(malformedName===validName)continue;
  for(const malformed of ['extra field','missing binding','invalid ref'])for(const status of ['PASS','FAIL']){
   const [r]=receiptWithRow('SIP');
   const row=name=>name==='SIP'?r.sip:r.rows[name];
   const bad=row(malformedName),valid=row(validName);
   const item={...valid.evidence[0],ref:'shared-malformed-evidence'};
   bad.evidence=[{...item,observedAt:r.end}];
   valid.status=status;
   valid.evidence=[{...item,observedAt:r.start}];
   if(malformed==='extra field')bad.evidence[0].unexpected=true;
   else if(malformed==='missing binding')delete bad.evidence[0].session;
   else bad.evidence[0].ref='invalid ref';
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[malformedName+': invalid evidence fields']});
   bad.evidence=[{...item,observedAt:r.start}];
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('malformed evidence does not suppress valid conflicts in the same row',()=>{
 for(const name of rowNames)for(const status of ['PASS','FAIL']){
  for(const badPosition of [0,1,2]){
   const [r,row]=receiptWithRow(name);
   row.status=status;
   const item={...row.evidence[0],ref:'mixed-shape-observation'};
   row.evidence=[{...item,observedAt:r.start},{...item,observedAt:r.end}];
   row.evidence.splice(badPosition,0,{...item,observedAt:r.end,unexpected:true});
   const invalid=name+': invalid evidence fields';
   const conflict=name+': conflicting observation time for evidence ref';
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:badPosition===2?[conflict,invalid]:[invalid,conflict]});
   row.evidence.splice(badPosition,1);
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[conflict]});
   row.evidence[1].observedAt=r.start;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('receipt-level references do not participate in evidence observation history',()=>{
 for(const name of rowNames.filter(name=>name!=='SIP'))for(const status of ['PASS','FAIL']){
  for(const field of ['environment','workspace','session','authorizationRef','operator','reviewer','scopeApprovalRef']){
   const [r,row]=receiptWithRow(name);
   row.status=status;
   const ref=field==='scopeApprovalRef'?r.sip.scopeApprovalRef:r[field];
   const item={...row.evidence[0],ref};
   row.evidence=[{...item,observedAt:r.end},{...item,observedAt:r.end}];
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
   row.evidence[1].observedAt=r.start;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']});
   row.evidence[1].observedAt=r.end;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('required SIP and ordinary gates keep candidate and receipt identifiers outside observation history',()=>{
 for(const name of rowNames)for(const status of ['PASS','FAIL']){
  for(const field of (name==='SIP'?['candidate','environment','workspace','session','authorizationRef','operator','reviewer']:['candidate'])){
   const [r,row]=receiptWithRow(name);
   row.status=status;
   const item={...row.evidence[0],ref:r[field],observedAt:r.end};
   row.evidence=[{...item},{...item}];
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
   row.evidence[1].observedAt=r.start;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[name+': conflicting observation time for evidence ref']});
   row.evidence[1].observedAt=r.end;
   assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:status==='PASS',errors:[]});
  }
 }
});

test('receipt identifier aliases still obey cross-row observation time consistency',()=>{
 for(const required of [false,true]){
  const names=required?rowNames:rowNames.filter(name=>name!=='SIP');
  const fields=['candidate','environment','workspace','session','authorizationRef','operator','reviewer'];
  if(!required)fields.push('scopeApprovalRef');
  for(const field of fields)for(let i=0;i<names.length;i++)for(let j=i+1;j<names.length;j++){
   for(const reverse of [false,true])for(const status of ['PASS','FAIL']){
    const [r]=required?receiptWithRow('SIP'):[make()];
    const row=name=>name==='SIP'?r.sip:r.rows[name];
    const first=row(names[i]),second=row(names[j]);
    const ref=field==='scopeApprovalRef'?r.sip.scopeApprovalRef:r[field];
    const start=reverse?r.end:r.start,end=reverse?r.start:r.end;
    const item={...first.evidence[0],ref,observedAt:start};
    first.evidence=[{...item}];
    second.status=status;
    second.evidence=[{...item}];
    const good={consistent:true,allRowsReportedPass:status==='PASS',errors:[]};
    assert.deepEqual(check(r),good);
    second.evidence[0].observedAt=end;
    assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[names[j]+': conflicting observation time for evidence ref']});
    second.evidence[0].observedAt=start;
    assert.deepEqual(check(r),good);
   }
  }
 }
});

test('evidence identity bindings reject string-equivalent arrays in every recorded gate',()=>{
 for(const name of rowNames)for(const status of ['PASS','FAIL'])for(const key of ['candidate','environment','workspace','session']){
  const [r,row]=receiptWithRow(name);
  row.status=status;
  const value=row.evidence[0][key];
  const good={consistent:true,allRowsReportedPass:status==='PASS',errors:[]};
  assert.deepEqual(check(r),good);
  for(const invalid of [[value],[[value]]]){
   row.evidence[0][key]=invalid;
   assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:[name+': mismatched '+key]});
  }
  row.evidence[0][key]=value;
  assert.deepEqual(check(r),good);
 }
});

test('duplicate member aliases at every receipt nesting level fail closed before semantics',()=>{
 for(const required of [false,true]){
  const [r]=receiptWithRow(required?'SIP':'F');
  const json=JSON.stringify(r);
  const cases=[
   ['"schemaVersion":1','"schemaVersion":2,"schemaVersion":1'],
   ['"F":'+JSON.stringify(r.rows.F),'"F":null,"F":'+JSON.stringify(r.rows.F)],
   ['"status":"PASS"','"status":"FAIL","status":"PASS"'],
   ['"ref":"synthetic-F"','"ref":"other","ref":"synthetic-F"'],
   ['"observedAt":"'+r.start+'"','"observedAt":null,"observedAt":"'+r.start+'"'],
   ['"required":'+required,'"required":'+!required+',"required":'+required],
   required
    ? ['"ref":"synthetic-SIP"','"ref":"different","ref":"synthetic-SIP"']
    : ['"scopeApprovalRef":"synthetic-scope"','"scopeApprovalRef":null,"scopeApprovalRef":"synthetic-scope"']
  ];
  for(const [from,to] of cases)for(const escaped of [false,true]){
   const replacement=escaped?to.replace(/,"([A-Za-z])/,(_,letter)=>',"'+String.fromCharCode(92)+'u00'+letter.charCodeAt(0).toString(16)):to;
   const alias=json.replace(from,replacement);
   assert.notEqual(alias,json);
   assert.equal(JSON.stringify(JSON.parse(alias)),json);
   assert.deepEqual(checkSessionReceipt(alias),{consistent:false,allRowsReportedPass:false,errors:['receipt must be compact JSON.stringify output']});
   assert.deepEqual(checkSessionReceipt(json),{consistent:true,allRowsReportedPass:true,errors:[]});
  }
 }
});
