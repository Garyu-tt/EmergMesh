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


test('CLI resolves escaped field names before checking raw numeric tokens',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-escaped-fields-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const invoke=()=>spawnSync(process.execPath,[cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 const r=record();
 r.stages[0].durationMs=0;
 r.stages[0].timeoutMs=1;
 r.stages[0].futureDiagnostic={schemaVersion:2.5,exitCode:1.5,durationMs:0.5,timeoutMs:0.5};
 const valid=JSON.stringify(r);
 const fields=[
  ['schemaVersion','sch\\u0065maVersion',1,'1.0000000000000001','invalid report header literal'],
  ['exitCode','exit\\u0043ode',0,'1e-999','invalid report header literal'],
  ['durationMs','dur\\u0061tionMs',0,'-0','invalid stage timing literal'],
  ['timeoutMs','time\\u006futMs',1,'1e0','invalid stage timing literal'],
 ];
 for(const [key,escaped,value,bad,diagnostic] of fields){
  const token='"'+key+'":'+value;
  const canonical=valid.replace(token,'"'+escaped+'":'+value);
  assert.notEqual(canonical,valid);
  writeFileSync(file,canonical);
  assert.equal(invoke().status,0);
  for(const [source,message] of [
   [valid.replace(token,'"'+escaped+'":'+bad),diagnostic],
   [valid.replace(token,token+',"'+escaped+'":'+value),'duplicate report key'],
  ]){
   assert.notEqual(source,valid);
   writeFileSync(file,source);
   const refused=invoke();
   assert.equal(refused.status,1,refused.stderr);
   assert.equal(refused.stdout,'');
   assert.ok(refused.stderr.includes(message),refused.stderr);
   assert.equal(readFileSync(file,'utf8'),source);
  }
 }
});

test('CLI rejects evidence replaced between path inspection and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-replacement-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const original=join(dir,'original.json');
 const replacement=join(dir,'replacement.json');
 const hook=join(dir,'swap.cjs');
 const valid=JSON.stringify(record());
 const invalid=valid.replace('"exitCode":0','"exitCode":1');
 writeFileSync(file,invalid);
 writeFileSync(replacement,valid);
 // Force the precise interleaving without relying on a scheduler race.
 writeFileSync(hook,
  "const fs=require('node:fs');const {syncBuiltinESMExports}=require('node:module');"+
  "const open=fs.openSync;fs.openSync=function(path,...args){"+
  "if(path==="+JSON.stringify(file)+"){fs.renameSync(path,"+JSON.stringify(original)+");"+
  "fs.renameSync("+JSON.stringify(replacement)+",path);}return open.call(this,path,...args);};"+
  "syncBuiltinESMExports();");
 const refused=spawnSync(process.execPath,['--require',hook,cli,file],
  {encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(refused.status,1,refused.stderr||refused.stdout);
 assert.equal(refused.stdout,'');
 assert.match(refused.stderr,/evidence file changed/);
 assert.equal(readFileSync(original,'utf8'),invalid);
 assert.equal(readFileSync(file,'utf8'),valid);
 const accepted=spawnSync(process.execPath,[cli,file],
  {encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(accepted.status,0,accepted.stderr);
});

test('CLI rejects report or sidecar modified after the first descriptor read',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-read-mutation-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const side=join(dir,'exit-code.txt');
 const hook=join(dir,'mutate.cjs');
 const valid=JSON.stringify(record());
 for(const [target,initial] of [[file,valid],[side,'0']]){
  writeFileSync(file,valid);
  writeFileSync(side,'0');
  // Both the original and the newline-appended bytes are valid evidence.
  // Force the edit after the first successful read, before final fstat.
  writeFileSync(hook,
   "const fs=require('node:fs');const {syncBuiltinESMExports}=require('node:module');"+
   "const open=fs.openSync,read=fs.readSync;let watched;let mutated=false;"+
   "fs.openSync=function(path,...args){const fd=open.call(this,path,...args);"+
   "if(path==="+JSON.stringify(target)+")watched=fd;return fd;};"+
   "fs.readSync=function(fd,...args){const n=read.call(this,fd,...args);"+
   "if(fd===watched&&n>0&&!mutated){mutated=true;fs.appendFileSync("+JSON.stringify(target)+",'\\n');}return n;};"+
   "syncBuiltinESMExports();");
  const refused=spawnSync(process.execPath,['--require',hook,cli,file,side],
   {encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(refused.status,1,refused.stderr||refused.stdout);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/evidence file changed during read/);
  assert.equal(readFileSync(target,'utf8'),initial+'\n');
  const accepted=spawnSync(process.execPath,[cli,file,side],
   {encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(accepted.status,0,accepted.stderr);
 }
});
