import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkReport} from './check-saved-lab-report.mjs';
import {runAcceptance} from './run-lab-checks.mjs';

const pin='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
function record(){
 let report;
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
 return {...report,node:pin};
}

test('matches the actual runner profile and accepts additive diagnostics',()=>{
 const r=record();
 assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7});
 assert.equal(checkReport({...r,stages:r.stages.map(({name,status})=>({name,status}))},pin).passedStages,7);
});

test('rejects failed, incomplete, duplicated, reordered or wrong-runtime evidence',()=>{
 for(const alter of [
  r=>{r.exitCode=7},r=>{r.stages[1].status='fail'},r=>{r.stages[6].status='not_run'},
  r=>{r.stages.pop()},r=>{r.stages.push(r.stages[0])},r=>{r.stages[1]=r.stages[0]},
  r=>{r.stages.reverse()},r=>{r.node='v0.0.0'},r=>{r.schemaVersion=2},r=>{r.mode='other'},
 ]) {
  const r=record(); alter(r); assert.throws(()=>checkReport(r,pin));
 }
});

test('CLI refuses malformed, oversized, non-report, or missing files without writing them',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-saved-report-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(invoke().status,2);
 assert.equal(invoke(dir).status,1);
 assert.equal(invoke(file).status,1);
 assert.equal(existsSync(file),false,'missing report must stay absent');
 const valid=JSON.stringify(record())+'\n';
 for(const bytes of ['{',valid+valid,' '.repeat(16_385),Buffer.from([255])]){
  writeFileSync(file,bytes);
  const result=invoke(file);
  assert.equal(result.status,1);
  assert.equal(result.stdout,'');
  assert.deepEqual(readFileSync(file),Buffer.from(bytes),'rejected report must stay byte-identical');
 }
 for(const ambiguous of [
  valid.replace('"exitCode":0','"exitCode":7,"exitCode":0'),
  valid.replace('"status":"pass"','"status":"fail","st\\u0061tus":"pass"'),
 ]){
  assert.notEqual(ambiguous,valid);
  writeFileSync(file,ambiguous);
  const result=invoke(file);
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/duplicate report key/);
  assert.deepEqual(readFileSync(file),Buffer.from(ambiguous),'ambiguous report must stay byte-identical');
 }
 writeFileSync(file,valid);
 const ok=invoke(file);
 assert.equal(ok.status,0,ok.stderr);
 assert.deepEqual(JSON.parse(ok.stdout),{ok:true,node:pin,passedStages:7});
 assert.equal(readFileSync(file,'utf8'),valid);
 const side=join(dir,'exit-code.txt');
 assert.equal(invoke(file,side).status,1);
 assert.equal(existsSync(side),false);
 assert.equal(invoke(file,dir).status,1);
 assert.equal(invoke(file,side,'unexpected').status,2);
 for(const value of ['7\n','00','0\n7\n','0\n\n','\ufeff0','0'.repeat(33)]){
  writeFileSync(side,value);
  const refused=invoke(file,side);
  assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(readFileSync(side,'utf8'),value);
  assert.equal(readFileSync(file,'utf8'),valid);
 }
 for(const value of ['0','0\n','0\r\n']){
  writeFileSync(side,value);
  const checked=invoke(file,side);
  assert.equal(checked.status,0,checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(side,'utf8'),value);
 }
});

test('CLI bounds a valid UTF-8 report by bytes without changing saved evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-byte-limit-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'), side=join(dir,'exit-code.txt');
 const report={...record(),diagnostics:{note:'é'}};
 const emptyPadding=Buffer.byteLength(JSON.stringify(report)+'\n');
 assert.ok(emptyPadding<16_384);
 report.diagnostics.note+='x'.repeat(16_384-emptyPadding);
 const exact=JSON.stringify(report)+'\n';
 assert.equal(Buffer.byteLength(exact),16_384);
 assert.equal(exact.length,16_383);
 writeFileSync(side,'0\r\n');
 for(const [source,pass] of [[exact,true],[exact+' ',false]]){
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass){
   assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  }else{
   assert.equal(source.length,16_384);
   assert.equal(Buffer.byteLength(source),16_385);
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/evidence file within 16384 bytes/);
  }
  assert.deepEqual(readFileSync(file),Buffer.from(source));
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});


test('CLI scopes duplicate keys to objects even inside additive diagnostic arrays',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-nested-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 const diagnosticCases=[
  ['[{"key":1},{"key":2}]',true],
  ['{"key":1,"child":{"key":2}}',true],
  [JSON.stringify({message:'{"key":1,"key":2}',key:'a\\"}:['}),true],
  ['[{"key":1,"key":1}]',false],
  ['[{"key":1,"k\\u0065y":2}]',false],
  ['{"key":1,"child":[{"key":2,"key":3}]}',false],
  ['[{"child":{"key":1,"key":2}},{"key":3}]',false],
  ['[{"key":1},{"key":2,"key":3}]',false],
 ];
 for(const [diagnostics,pass] of diagnosticCases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/duplicate report key/);
  }
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});

test('CLI accepts only canonical zero sidecar octets and preserves both files',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-sidecar-octets-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const source=Buffer.from(JSON.stringify(record())+'\n');
 writeFileSync(file,source);
 const cases=[
  ['0',true],['0\n',true],['0\r\n',true],
  ['',false],['0\r',false],[' 0',false],['0 ',false],['0\t',false],
  ['+0',false],['-0',false],['０',false],['0\0',false],['0\n\r',false],
  [Buffer.from([0xef,0xbb,0xbf,0x30]),false],
  [Buffer.from([0x30,0xff]),false],
  ['0'+' '.repeat(31),false],['0'+' '.repeat(32),false],
 ];
 for(const [value,pass] of cases){
  const bytes=Buffer.from(value);
  writeFileSync(side,bytes);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,pass?0:1,bytes.toString('hex')+': '+result.stderr);
  if(pass){
   assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  }else{
   assert.equal(result.stdout,'');
   const diagnostic=bytes.length>32?/evidence file within 32 bytes/:bytes.includes(255)?/UTF-8/i:/saved process exit code is not canonical zero/;
   assert.match(result.stderr,diagnostic);
  }
  assert.deepEqual(readFileSync(file),source);
  assert.deepEqual(readFileSync(side),bytes);
 }
});

test('CLI counts raw BOM and multibyte characters in exact report limits',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-bom-matrix-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const report=record();
 writeFileSync(side,'0\r\n');
 const empty=JSON.stringify({...report,diagnostic:''});
 for(const bom of [Buffer.alloc(0),Buffer.from([0xef,0xbb,0xbf])])
 for(const unit of ['x','é','😀'])for(const length of [16_383,16_384,16_385]){
  const budget=length-bom.length-Buffer.byteLength(empty);
  const width=Buffer.byteLength(unit);
  const diagnostic=unit.repeat(Math.floor(budget/width))+'x'.repeat(budget%width);
  const bytes=Buffer.concat([bom,Buffer.from(JSON.stringify({...report,diagnostic}))]);
  assert.equal(bytes.length,length);
  writeFileSync(file,bytes);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);
  assert.equal(result.status,length<=16_384?0:1,result.stderr);
  if(length<=16_384)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file within 16384 bytes/)}
  assert.deepEqual(readFileSync(file),bytes);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});

test('CLI rejects invalid UTF-8 embedded in otherwise acceptable JSON',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-utf8-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const report={...record(),diagnostics:{note:'PLACEHOLDER'}};
 const [prefix,suffix]=JSON.stringify(report).split('PLACEHOLDER');
 assert.ok(prefix&&suffix);
 const invoke=()=>spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 writeFileSync(side,'0\n');
 writeFileSync(file,JSON.stringify({...report,diagnostics:{note:'\ufffd'}}));
 const control=invoke();
 assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 for(const octets of [[0xff],[0xc0,0xaf],[0xe2,0x82],[0xed,0xa0,0x80]]){
  const bytes=Buffer.concat([Buffer.from(prefix),Buffer.from(octets),Buffer.from(suffix)]);
  assert.doesNotThrow(()=>JSON.parse(bytes.toString('utf8')));
  writeFileSync(file,bytes);
  const refused=invoke();
  assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/UTF-8/i);
  assert.deepEqual(readFileSync(file),bytes);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});

test('CLI validates deeply nested diagnostics without recursive traversal',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-depth-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 for(const [open,close,depth] of [['[',']',7000],['{"child":','}',1400]]){
  for(const [leaf,pass] of [['{"key":1}',true],['{"key":1,"k\\u0065y":2}',false]]){
   const source=base.slice(0,-1)+',"diagnostics":'+open.repeat(depth)+leaf+close.repeat(depth)+'}\n';
   assert.ok(Buffer.byteLength(source)<=16_384);
   assert.doesNotThrow(()=>JSON.parse(source));
   writeFileSync(file,source);
   const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.equal(result.status,pass?0:1,result.stderr);
   if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   else{assert.equal(result.stdout,'');assert.match(result.stderr,/duplicate report key/);}
   assert.equal(readFileSync(file,'utf8'),source);
   assert.equal(readFileSync(side,'utf8'),'0\n');
  }
 }
});


test('CLI compares decoded JSON keys exactly without Unicode normalization',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-unicode-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 const cases=[
  ['{"é":1,"e\\u0301":2}',true],
  ['{"😀":1,"\\ud83d\\ude00":2}',false],
  ['{"é":1,"\\u00e9":2}',false],
  ['{"\\ud800":1,"\\uD800":2}',false],
  ['{"\\ud800":1,"\\ud801":2}',true],
  ['{"\\u0000":1,"\\u0000":2}',false],
  ['{"\\u0000":1,"":2}',true],
  ['{"/":1,"\\/":2}',false],
  ['{"__proto__":1,"constructor":2,"toString":3}',true],
  ['{"__proto__":1,"\\u005f_proto__":2}',false],
  ['{"😀":1,"child":{"\\ud83d\\ude00":2}}',true],
  ['{"key" \t\r\n :1,"k\\u0065y":2}',false],
 ];
 for(const [diagnostics,pass] of cases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
  assert.ok(Buffer.byteLength(source)<=16_384);
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{assert.equal(result.stdout,'');assert.match(result.stderr,/duplicate report key/);}
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});
