import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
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


test('passed stages reject contradictory known diagnostics but permit older v1 reports',()=>{
 for(const [key,values] of [
  ['failureKind',['timeout','exit','launch','signal',null]],
  ['durationMs',[-1,0.5,'1',null,Number.MAX_SAFE_INTEGER+1]],
  ['timeoutMs',[0,-1,0.5,'60000',null,Number.MAX_SAFE_INTEGER+1]],
 ]) for(const value of values){
  const r=record();r.stages[3][key]=value;
  assert.throws(()=>checkReport(r,pin),/passed stage contains failureKind|invalid stage duration|invalid stage timeout/);
 }
 const r=record();
 r.stages[0].durationMs=0;
 r.stages[0].timeoutMs=1;
 r.stages[0].futureDiagnostic={note:'accepted'};
 assert.equal(checkReport(r,pin).passedStages,7);
});

test('CLI refuses noncanonical raw timing tokens without rejecting unrelated diagnostics',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-timing-source-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const invoke=()=>spawnSync(process.execPath,[cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const key of ['durationMs','timeoutMs']){
  const r=record();r.stages[0][key]=123456789;
  const valid=JSON.stringify(r);
  for(const raw of ['1.0000000000000001','1e-999','1.0','1e0','-0','0.00000000000000001']){
   const source=valid.replace('"'+key+'":123456789','"'+key+'":'+raw);
   assert.notEqual(source,valid);
   writeFileSync(file,source);
   const result=invoke();
   assert.equal(result.status,1,result.stderr);
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/invalid stage timing literal/);
   assert.equal(readFileSync(file,'utf8'),source);
  }
 }
 const r=record();r.stages[0].durationMs=0;r.stages[0].timeoutMs=1;
 r.stages[0].futureDiagnostic={durationMs:1.5};
 writeFileSync(file,JSON.stringify(r));
 const result=invoke();assert.equal(result.status,0,result.stderr);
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


test('CLI requires exact root version and exit-code literals',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-root-literals-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const invoke=()=>spawnSync(process.execPath,[cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 const valid=JSON.stringify(record());
 for(const [key,raws] of [
  ['schemaVersion',['1.0000000000000001','1.0','1e0']],
  ['exitCode',['1e-999','-1e-999','-0','0.0','0e0']],
 ]) for(const raw of raws){
  const source=valid.replace('"'+key+'":'+(key==='schemaVersion'?1:0),'"'+key+'":'+raw);
  assert.notEqual(source,valid);
  writeFileSync(file,source);
  const refused=invoke();
  assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/invalid report header literal/);
  assert.equal(readFileSync(file,'utf8'),source);
 }
 const r=record();
 r.stages[0].futureDiagnostic={exitCode:1.5,schemaVersion:2};
 for(const source of [valid,JSON.stringify(r)]){
  writeFileSync(file,source);
  const accepted=invoke();assert.equal(accepted.status,0,accepted.stderr);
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

test('Linux CLI refuses a FIFO substituted at open without waiting for a writer',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-fifo-race-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,killSignal:'SIGKILL'});
 for(const [target,original] of [[file,report],[side,status]]){
  writeFileSync(file,report);writeFileSync(side,status);
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync,exec=require('node:child_process').execFileSync;let watched;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{if(path!==target)return open(path,...args);fs.renameSync(path,path+'.old');exec('mkfifo',[path]);const fd=open(path,...args);watched=fd;process.stderr.write('opened fifo\\n');return fd;};",
   "fs.closeSync=fd=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('closed fifo\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.equal(refused.stderr,'opened fifo\nclosed fifo\nSaved lab report not accepted: evidence file changed\n');
  assert.equal(lstatSync(target).isFIFO(),true);
  assert.deepEqual(readFileSync(target+'.old'),original);
  assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  rmSync(target);rmSync(target+'.old');
 }
});
