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

test('CLI scopes decoded duplicate keys to each JSON object, including diagnostics',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-key-scope-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const prefix=JSON.stringify(record()).slice(0,-1)+',"diagnostics":';
 const duplicates=[
  "{\"nested\":{\"a\":1,\"\\u0061\":2}}",
  "{\"rows\":[{\"x\":1},{\"x\":2,\"x\":3}]}",
  "{\"nested\":{\"😀\":1,\"\\ud83d\\ude00\":2}}",
  "{\"nested\":{\"a\\\"b\":1,\"a\\u0022b\":2}}",
  "{\"nested\":{\"__proto__\":1,\"\\u005f_proto__\":2}}",
  "{\"nested\":{\"\":1,\"\":2}}"
];
 const distinct=[
  "{\"rows\":[{\"x\":1},{\"x\":2}],\"x\":{\"x\":3}}",
  "{\"note\":\"{\\\"x\\\":1,\\\"x\\\":2}\",\"rows\":[{\"x\":1},{\"x\":2}]}",
  "{\"nested\":{\"é\":1,\"e\\u0301\":2,\"😀\":3,\"a\\\"b\":4}}"
];
 for(const [inputs,accepted] of [[duplicates,false],[distinct,true]]){
  for(const fragment of inputs){
   const source=prefix+fragment+'}';
   assert.doesNotThrow(()=>JSON.parse(source));
   writeFileSync(file,source);
   const result=spawnSync(process.execPath,[cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.equal(result.status,accepted?0:1,result.stderr);
   if(accepted){
    assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7});
   }else{
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/duplicate report key/);
   }
   assert.deepEqual(readFileSync(file),Buffer.from(source));
  }
 }
});

test('CLI refuses a report or exit-code file replaced between lstat and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-replacement-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'replace.cjs');
 const valid=JSON.stringify(record());
 writeFileSync(hook,[
  "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
  "const target=process.env.EMERGMESH_TEST_REPLACE,original=fs.openSync;",
  "fs.openSync=function(path,...args){",
  " if(path===target){fs.openSync=original;syncBuiltinESMExports();fs.renameSync(path,path+'.old');fs.copyFileSync(path+'.old',path);}",
  " return original.call(this,path,...args);",
  "};syncBuiltinESMExports();"
 ].join('\n'));
 for(const [target,bytes] of [[file,valid],[side,'0\n']]){
  writeFileSync(file,valid);writeFileSync(side,'0\n');
  const result=spawnSync(process.execPath,['--require',hook,cli,file,side],{
   encoding:'utf8',windowsHide:true,timeout:5000,
   env:{...process.env,EMERGMESH_TEST_REPLACE:target}
  });
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/evidence file changed before reading/);
  assert.equal(readFileSync(target,'utf8'),bytes);
  assert.equal(readFileSync(target+'.old','utf8'),bytes);
  assert.equal(readFileSync(file,'utf8'),valid);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
 const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});
