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

test('direct report validation refuses inherited and accessor evidence without executing user code',()=>{
 let calls=0;
 const getter=value=>({get(){calls++;return value;},configurable:true});
 for(const key of ['schemaVersion','mode','node','exitCode','stages']){
  const r=record(),v=r[key];delete r[key];Object.setPrototypeOf(r,{[key]:v});
  assert.throws(()=>checkReport(r,pin));
  Object.defineProperty(r,key,getter(v));assert.throws(()=>checkReport(r,pin));
 }
 for(const key of ['name','status']){
  const r=record(),entry=r.stages[0],v=entry[key];delete entry[key];Object.setPrototypeOf(entry,{[key]:v});
  assert.throws(()=>checkReport(r,pin));
  Object.defineProperty(entry,key,getter(v));assert.throws(()=>checkReport(r,pin));
 }
 const r=record(),entry=r.stages[0];delete r.stages[0];
 const prototype=Object.create(Array.prototype);prototype[0]=entry;Object.setPrototypeOf(r.stages,prototype);
 assert.throws(()=>checkReport(r,pin));
 Object.defineProperty(r.stages,'0',getter(entry));assert.throws(()=>checkReport(r,pin));
 for(const level of ['report','stages','entry']){
  const candidate=record();const proxy=value=>new Proxy(value,{get(target,key){calls++;return Reflect.get(target,key);},getOwnPropertyDescriptor(target,key){calls++;return Reflect.getOwnPropertyDescriptor(target,key);}});
  const wrap=level==='report'?proxy(candidate):candidate;
  if(level==='stages')candidate.stages=proxy(candidate.stages);
  if(level==='entry')candidate.stages[0]=proxy(candidate.stages[0]);
  assert.throws(()=>checkReport(wrap,pin));
 }
 const revoked=Proxy.revocable(record(),{});revoked.revoke();assert.throws(()=>checkReport(revoked.proxy,pin));
 const valid=record();Object.defineProperty(valid,'diagnostics',getter('ignored'));
 assert.equal(checkReport(valid,pin).passedStages,7);
 assert.equal(calls,0);
});

test('direct report validation requires a canonical trusted Node version',()=>{
 let calls=0;
 const coercible={toString(){calls++;return pin;}};
 for(const invalid of [undefined,null,0,false,'','22.16.0','v22.16','v22.16.0\n','v22.16.0-beta',coercible]){
  const r=record();r.node=invalid;
  assert.throws(()=>checkReport(r,invalid),/invalid trusted Node version/);
 }
 const missing=record();delete missing.node;
 assert.throws(()=>checkReport(missing,undefined),/invalid trusted Node version/);
 assert.equal(checkReport(record(),pin).passedStages,7);
 assert.equal(calls,0);
});

test('CLI rejects replacement of a regular report between lstat and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-saved-report-replace-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),replacement=join(dir,'replacement.json'),preload=join(dir,'replace.cjs');
 const valid=JSON.stringify(record())+'\n';
 // A different size ensures detection even on Windows, where inode identity
 // from path and handle stat is not reliably comparable.
 writeFileSync(file,'invalid');
 writeFileSync(replacement,valid);
 const control=spawnSync(process.execPath,[cli,replacement],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.ifError(control.error);
 assert.equal(control.status,0,control.stderr);
 assert.equal(JSON.parse(control.stdout).ok,true);
 writeFileSync(preload,`const fs=require('node:fs');
 const original=fs.openSync;
 fs.openSync=(path,...args)=>{
  if(path===${JSON.stringify(file)}){
   fs.renameSync(path,path+'.old');
   fs.renameSync(${JSON.stringify(replacement)},path);
  }
  return original(path,...args);
 };
 require('node:module').syncBuiltinESMExports();
 `);
 const result=spawnSync(process.execPath,['--require',preload,cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.ifError(result.error);
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/evidence file changed/);
 assert.equal(readFileSync(file,'utf8'),valid);
 assert.equal(readFileSync(file+'.old','utf8'),'invalid');
});

test('CLI rejects replacement of the saved exit-code sidecar between lstat and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-saved-report-replace-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),replacement=join(dir,'replacement.json'),preload=join(dir,'replace.cjs');
 const valid='0\r\n',reportFile=join(dir,'report.json');
 writeFileSync(reportFile,JSON.stringify(record())+'\n');
 // A different size ensures detection even on Windows, where inode identity
 // from path and handle stat is not reliably comparable.
 writeFileSync(file,'invalid');
 writeFileSync(replacement,valid);
 const control=spawnSync(process.execPath,[cli,reportFile,replacement],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.ifError(control.error);
 assert.equal(control.status,0,control.stderr);
 assert.equal(JSON.parse(control.stdout).ok,true);
 writeFileSync(preload,`const fs=require('node:fs');
 const original=fs.openSync;
 fs.openSync=(path,...args)=>{
  if(path===${JSON.stringify(file)}){
   fs.renameSync(path,path+'.old');
   fs.renameSync(${JSON.stringify(replacement)},path);
  }
  return original(path,...args);
 };
 require('node:module').syncBuiltinESMExports();
 `);
 const result=spawnSync(process.execPath,['--require',preload,cli,reportFile,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.ifError(result.error);
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/evidence file changed/);
 assert.equal(readFileSync(file,'utf8'),valid);
 assert.equal(readFileSync(file+'.old','utf8'),'invalid');
});
