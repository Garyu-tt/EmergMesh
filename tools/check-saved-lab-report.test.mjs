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
 // A raw report may contain more precision than the Number parsed by JS.
 const timings=record();
 timings.stages[0].durationMs=1;
 timings.stages[0].timeoutMs=60000;
 timings.stages[0].futureDiagnostic={durationMs:0.25};
 const canonical=JSON.stringify(timings);
 const badTimings=[
  canonical.replace('"durationMs":1','"durationMs":1.0000000000000001'),
  canonical.replace('"timeoutMs":60000','"timeoutMs":6e4'),
 ];
 for(const raw of badTimings){
  assert.notEqual(raw,canonical);
  writeFileSync(file,raw);
  const result=invoke(file);
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/stage timing must use decimal integer notation/);
  assert.equal(readFileSync(file,'utf8'),raw);
 }
 writeFileSync(file,canonical);
 assert.equal(invoke(file).status,0,'unknown nested diagnostics retain their format');
 const deep='['.repeat(4500)+'{"durationMs":0.25}'+']'.repeat(4500);
 const nested=canonical.replace('"futureDiagnostic":{"durationMs":0.25}','"futureDiagnostic":'+deep);
 assert.notEqual(nested,canonical);
 writeFileSync(file,nested);
 const acceptedNested=invoke(file);
 assert.equal(acceptedNested.status,0,acceptedNested.stderr);
 assert.equal(readFileSync(file,'utf8'),nested);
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

test('every gate rejects contradictory diagnostics in a report from the clock-checked runner',()=>{
 for(let i=0;i<7;i++){
  for(const [key,values] of [
   ['durationMs',[-1,0.5,'1',null,Number.MAX_SAFE_INTEGER+1]],
   ['timeoutMs',[0,-1,0.5,'60000',null,Number.MAX_SAFE_INTEGER+1]],
   ['failureKind',['timeout',null]]
  ])for(const value of values){
   const r=record();r.stages[i][key]=value;
   assert.throws(()=>checkReport(r,pin));
  }
  const r=record();r.stages[i].futureDiagnostic={durationMs:0.5};
  assert.equal(checkReport(r,pin).passedStages,7);
 }
});
