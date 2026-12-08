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
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-limit-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'), side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\r\n');
 const report=record();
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
  assert.equal(result.status,length<=16_384?0:1,result.stderr);
  if(length<=16_384)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else {assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file within 16384 bytes/);}
  assert.deepEqual(readFileSync(file),bytes);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});

test('CLI accepts only a single initial report BOM and preserves evidence with embedded BOM data',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-bom-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const valid=Buffer.from(JSON.stringify({...record(),diagnostic:'\ufeff'}));
 const bom=Buffer.from([0xef,0xbb,0xbf]);
 const status=Buffer.from('0\r\n');
 writeFileSync(side,status);
 const cases=[
  [valid,true],[Buffer.concat([bom,valid]),true],
  [Buffer.concat([bom,bom,valid]),false],
  [Buffer.concat([Buffer.from(' '),bom,valid]),false],
  [Buffer.concat([valid,bom]),false],
  [Buffer.concat([bom.subarray(0,1),valid]),false],
  [Buffer.concat([bom.subarray(0,2),valid]),false],
  [Buffer.concat([valid,bom.subarray(0,2)]),false],
  [Buffer.concat([bom,valid]),true],
 ];
 for(const [bytes,pass] of cases){
  writeFileSync(file,bytes);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else {assert.equal(result.stdout,'');assert.match(result.stderr,/Saved lab report not accepted:/);}
  assert.deepEqual(readFileSync(file),bytes);assert.deepEqual(readFileSync(side),status);
 }
});
