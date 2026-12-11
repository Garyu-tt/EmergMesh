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

test('all six gates share one observation namespace at full evidence capacity',()=>{
 const [r]=receiptWithRow('SIP');
 for(const name of rowNames){
  const row=name==='SIP'?r.sip:r.rows[name];
  const item=row.evidence[0];
  row.evidence=Array.from({length:32},(_,i)=>({...item,ref:'full-'+name+'-'+i}));
 }
 const original=JSON.stringify(r);
 assert.ok(Buffer.byteLength(original)<65536);
 const pass={consistent:true,allRowsReportedPass:true,errors:[]};
 assert.deepEqual(checkSessionReceipt(original),pass);
 const first=r.rows.F.evidence[0],last=r.sip.evidence[31];
 const savedRef=last.ref;
 last.ref=first.ref;
 assert.deepEqual(check(r),pass);
 last.observedAt=r.end;
 assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['SIP: conflicting observation time for evidence ref']});
 r.sip.status='FAIL';
 assert.deepEqual(check(r),{consistent:false,allRowsReportedPass:false,errors:['SIP: conflicting observation time for evidence ref']});
 last.ref=savedRef;
 assert.deepEqual(check(r),{consistent:true,allRowsReportedPass:false,errors:[]});
 r.sip.status='PASS';
 assert.deepEqual(check(r),pass);
 assert.deepEqual(checkSessionReceipt(original),pass);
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

test('compact receipt member order is not a hidden schema requirement',()=>{
 const reverse=o=>Object.fromEntries(Object.entries(o).reverse());
 for(const required of [false,true]){
  const [r]=receiptWithRow(required?'SIP':'F');
  const original=JSON.stringify(r);
  const reversed=reverse(r);
  reversed.rows=reverse(r.rows);
  for(const name of Object.keys(reversed.rows)){
   const row=reverse(reversed.rows[name]);
   row.evidence=row.evidence.map(reverse);
   reversed.rows[name]=row;
  }
  reversed.sip=reverse(r.sip);
  if(required)reversed.sip.evidence=reversed.sip.evidence.map(reverse);
  assert.notEqual(JSON.stringify(reversed),original);
  assert.deepEqual(check(reversed),check(r));
  assert.equal(check(reversed).allRowsReportedPass,true);
  for(const key of ['0','4294967294','__proto__']){
   const bad={...reversed,[key]:'unexpected'};
   assert.deepEqual(check(bad),{consistent:false,allRowsReportedPass:false,errors:['invalid receipt fields']});
  }
 }
});

test('receipt envelope byte cap counts raw Unicode and escaped lone surrogates before field validation',()=>{
 for(const glyph of ['é','€','😀','\u2028','\ud800','\udfff']){
  const r=make();
  r.authorizationRef='';
  const base=Buffer.byteLength(JSON.stringify(r),'utf8');
  const width=Buffer.byteLength(JSON.stringify(glyph),'utf8')-2;
  for(const size of [65535,65536,65537]){
   const count=Math.floor((size-base)/width);
   r.authorizationRef=glyph.repeat(count)+'a'.repeat(size-base-count*width);
   const json=JSON.stringify(r);
   assert.equal(Buffer.byteLength(json,'utf8'),size);
   assert.deepEqual(checkSessionReceipt(json),{
    consistent:false,allRowsReportedPass:false,
    errors:[size>65536?'invalid receipt input':'invalid authorizationRef']
   },'serialized glyph width '+width+', size '+size);
  }
  assert.deepEqual(check(make()),{consistent:true,allRowsReportedPass:true,errors:[]});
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

test('parse-equivalent noncanonical string and number tokens cannot attest a receipt',()=>{
 for(const required of [false,true]){
  const [r]=receiptWithRow(required?'SIP':'F');
  const json=JSON.stringify(r);
  const aliases=[];
  // Each key and string value can have a different wire spelling but the same decoded value.
  for(const token of json.matchAll(/"([A-Za-z0-9][^"\\]*)"/g)){
   const at=token.index+1;
   const escaped='\\u'+json.charCodeAt(at).toString(16).padStart(4,'0');
   aliases.push(json.slice(0,at)+escaped+json.slice(at+1));
  }
  for(const version of ['1.0','1e0','1E+0','10e-1','0.1e1'])
   aliases.push(json.replace('"schemaVersion":1','"schemaVersion":'+version));
  assert.ok(aliases.length>50);
  for(const alias of aliases){
   assert.notEqual(alias,json);
   assert.equal(JSON.stringify(JSON.parse(alias)),json);
   assert.deepEqual(checkSessionReceipt(alias),{consistent:false,allRowsReportedPass:false,errors:['receipt must be compact JSON.stringify output']});
  }
  assert.deepEqual(checkSessionReceipt(json),{consistent:true,allRowsReportedPass:true,errors:[]});
 }
});

test('every structural whitespace insertion is noncanonical even when parsing preserves the receipt',()=>{
 for(const required of [false,true]){
  const [r]=receiptWithRow(required?'SIP':'F');
  const json=JSON.stringify(r);
  const offsets=new Set([0,json.length]);
  let quoted=false,escaped=false;
  for(let i=0;i<json.length;i++){
   const ch=json[i];
   if(quoted){
    if(escaped)escaped=false;
    else if(ch==='\\')escaped=true;
    else if(ch==='"')quoted=false;
   }else if(ch==='"')quoted=true;
   else if('{}[]:,'.includes(ch)){offsets.add(i);offsets.add(i+1);}
  }
  assert.ok(offsets.size>50);
  for(const at of offsets)for(const whitespace of [' ','\t','\n','\r',' \t\r\n']){
   const alternate=json.slice(0,at)+whitespace+json.slice(at);
   assert.equal(JSON.stringify(JSON.parse(alternate)),json);
   assert.deepEqual(checkSessionReceipt(alternate),{consistent:false,allRowsReportedPass:false,errors:['receipt must be compact JSON.stringify output']});
  }
  assert.deepEqual(checkSessionReceipt(json),{consistent:true,allRowsReportedPass:true,errors:[]});
 }
});
