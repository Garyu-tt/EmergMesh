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

test('requires trusted pin and own data fields without invoking accessors or proxies',()=>{
 const valid=record();
 assert.equal(checkReport(valid,pin).passedStages,7);
 for(const bad of [undefined,null,'22.16.0','v22.16','v22.16.0\n',{}]){
  assert.throws(()=>checkReport({...valid,node:bad},bad),/invalid trusted Node version/);
 }
 let calls=0;
 const trap=()=>{calls++;throw Error('unexpected property access')};
 for(const key of ['schemaVersion','mode','node','exitCode','stages']){
  const inherited=Object.create(valid);Object.assign(inherited,valid);delete inherited[key];
  assert.throws(()=>checkReport(inherited,pin));
  const accessor={...valid};Object.defineProperty(accessor,key,{get:trap});
  assert.throws(()=>checkReport(accessor,pin));
 }
 const inheritedEntries=[...valid.stages];delete inheritedEntries[0];
 Object.setPrototypeOf(inheritedEntries,Object.assign(Object.create(Array.prototype),{0:valid.stages[0]}));
 for(const stages of [inheritedEntries,new Proxy(valid.stages,{get:trap}),
  [Object.create(valid.stages[0]),...valid.stages.slice(1)],
  [new Proxy(valid.stages[0],{getOwnPropertyDescriptor:trap}),...valid.stages.slice(1)]]){
  assert.throws(()=>checkReport({...valid,stages},pin));
 }
 assert.throws(()=>checkReport(new Proxy(valid,{getOwnPropertyDescriptor:trap}),pin));
 assert.equal(calls,0);
});

test('CLI refuses an evidence file replaced between path inspection and open',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-replacement-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'), preload=join(dir,'replace.mjs');
 const valid=JSON.stringify(record())+'\n';
 // Interpose only the target's open in a disposable child. Both old and new
 // files contain valid identical reports, so a content-only check would pass.
 writeFileSync(preload,`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const target=process.argv[2];
const open=fs.openSync;
fs.openSync=function(path,...args){
 if(path===target){
  fs.renameSync(target,target+'.previous');
  fs.renameSync(target+'.replacement',target);
 }
 return open.call(this,path,...args);
};
syncBuiltinESMExports();
`);
 writeFileSync(file,valid);
 writeFileSync(file+'.replacement',valid);
 const result=spawnSync(process.execPath,['--import',preload,cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/evidence file changed/);
 assert.equal(readFileSync(file,'utf8'),valid);
 assert.equal(readFileSync(file+'.previous','utf8'),valid);
 assert.equal(existsSync(file+'.replacement'),false);
});

test('passed stages cannot contain contradictory failure metadata',()=>{
 for(let index=0;index<7;index++){
  for(const value of ['timeout','launch','signal','exit',null,undefined]){
   const r=record();r.stages[index].failureKind=value;
   assert.throws(()=>checkReport(r,pin),/passed stage contains failure metadata/);
  }
  const r=record();let reads=0;
  Object.defineProperty(r.stages[index],'failureKind',{get(){reads++;throw Error('unexpected getter')}});
  assert.throws(()=>checkReport(r,pin),/passed stage contains failure metadata/);
  assert.equal(reads,0);
  const control=record();
  control.stages[index].diagnostics={failureKind:'historical'};
  assert.equal(checkReport(control,pin).passedStages,7);
 }
});
