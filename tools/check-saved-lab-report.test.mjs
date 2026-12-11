import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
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


test('CLI rejects replacement of report and status files between lstat and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-replacement-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),replacement=join(dir,'replacement'),preload=join(dir,'replace.cjs');
 const valid=JSON.stringify(record())+'\n';
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
 for(const target of [file,side]){
  const good=target===file?valid:'0\n';
  writeFileSync(target,'invalid');writeFileSync(replacement,good);
  writeFileSync(preload,[
   "const fs=require('node:fs');const original=fs.openSync;",
   "fs.openSync=(path,...args)=>{if(path==="+JSON.stringify(target)+"){",
   "fs.renameSync(path,path+'.old');fs.renameSync("+JSON.stringify(replacement)+",path);",
   "}return original(path,...args);};require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
  assert.equal(readFileSync(target,'utf8'),good);
  assert.equal(readFileSync(target+'.old','utf8'),'invalid');
 }
});


test('CLI rejects same-length swapped descriptors and mid-read mutation',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-metadata-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),replacement=join(dir,'replacement'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n';
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const refuse=result=>{
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
 };
 for(const target of [file,side]){
  const good=target===file?valid:'0\n';
  const bad=target===file?valid.replace('"exitCode":0','"exitCode":7'):'7\n';
  assert.notEqual(bad,good);assert.equal(Buffer.byteLength(bad),Buffer.byteLength(good));
  writeFileSync(file,valid);writeFileSync(side,'0\n');
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  writeFileSync(target,bad);writeFileSync(replacement,good);
  utimesSync(target,1000000000,1000000000);utimesSync(replacement,1100000000,1100000000);
  // Model a same-length swap at open followed by restoring the original path.
  // Redirect the actual descriptor rather than relying on renaming an open file on Windows.
  writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync;",
   "fs.openSync=(path,...args)=>open(path==="+JSON.stringify(target)+"?"+JSON.stringify(replacement)+":path,...args);",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  refuse(invoke('--require',preload));
  assert.equal(readFileSync(target,'utf8'),bad);assert.equal(readFileSync(replacement,'utf8'),good);
  // Modify the real opened file after its bytes have been read but before post-read fstat.
  writeFileSync(target,good);utimesSync(target,1000000000,1000000000);
  writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync;let watched;",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path==="+JSON.stringify(target)+")watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const n=read(fd,...args);if(fd===watched&&n>0){watched=undefined;fs.writeFileSync("+JSON.stringify(target)+","+JSON.stringify(bad)+");fs.utimesSync("+JSON.stringify(target)+",1100000000,1100000000);}return n;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  refuse(invoke('--require',preload));assert.equal(readFileSync(target,'utf8'),bad);
 }
});


test('POSIX descriptor identity is checked independently of size and timestamps',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-inode-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),replacement=join(dir,'replacement'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n',bad=valid.replace('"exitCode":0','"exitCode":7');
 assert.notEqual(bad,valid);assert.equal(Buffer.byteLength(bad),Buffer.byteLength(valid));
 writeFileSync(file,bad);writeFileSync(replacement,valid);
 // Keep real dev/ino values but mask timestamps to isolate the identity predicate.
 writeFileSync(preload,[
  "const fs=require('node:fs');const open=fs.openSync,fstat=fs.fstatSync;let watched;",
  "const target="+JSON.stringify(file)+",replacement="+JSON.stringify(replacement)+";",
  "fs.openSync=(path,...args)=>{if(path===target){watched=open(replacement,...args);return watched;}return open(path,...args);};",
  "fs.fstatSync=(fd,...args)=>{const stat=fstat(fd,...args);if(fd===watched){const original=fs.lstatSync(target);stat.mtimeMs=original.mtimeMs;stat.ctimeMs=original.ctimeMs;}return stat;};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const result=spawnSync(process.execPath,['--require',preload,cli,file],{encoding:'utf8',timeout:5000});
 assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
 assert.equal(readFileSync(file,'utf8'),bad);assert.equal(readFileSync(replacement,'utf8'),valid);
});

test('POSIX CLI refuses a FIFO substituted at open without waiting for a writer',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-fifo-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),fifo=join(dir,'fifo'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);
 const created=spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});
 assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
 writeFileSync(preload,[
  "const fs=require('node:fs');const open=fs.openSync;",
  "fs.openSync=(path,...args)=>open(path==="+JSON.stringify(file)+"?"+JSON.stringify(fifo)+":path,...args);",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const result=spawnSync(process.execPath,['--require',preload,cli,file],{encoding:'utf8',timeout:5000});
 assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
 assert.equal(readFileSync(file,'utf8'),valid);
});


test('CLI completes short reads but rejects premature EOF even for a valid prefix',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-short-read-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'read.cjs');
 const valid=JSON.stringify(record())+'\n';
 const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  const good=target===file?valid:'0\n';
  const hook=cap=>writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync;let watched,remaining="+cap+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path==="+JSON.stringify(target)+")watched=fd;else if(fd===watched)watched=undefined;return fd;};",
   "fs.readSync=(fd,buf,off,len,pos)=>{if(fd!==watched)return read(fd,buf,off,len,pos);if(remaining===0)return 0;const n=read(fd,buf,off,Math.min(len,3,remaining),pos);remaining-=n;return n;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  writeFileSync(file,valid);writeFileSync(side,'0\n');
  hook('Infinity');const ok=invoke();assert.ifError(ok.error);assert.equal(ok.status,0,ok.stderr);
  assert.equal(JSON.parse(ok.stdout).processExitVerified,true);
  const bad=good+'x';writeFileSync(target,bad);hook(String(Buffer.byteLength(good)));
  const refused=invoke();assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.match(refused.stderr,/evidence file changed/);
  assert.equal(readFileSync(target,'utf8'),bad);
 }
});


test('CLI assembles UTF-8 across short reads and rejects malformed diagnostic bytes',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-utf8-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'read.cjs');
 const r=record();r.stages[0].futureDiagnostic={note:'é漢😀'};
 const valid=Buffer.from(JSON.stringify(r)+'\n');
 const broken=Buffer.from(valid),offset=valid.indexOf(Buffer.from('é'));
 assert.ok(offset>=0);broken[offset]=0xff;
 writeFileSync(side,'0\n');
 writeFileSync(preload,[
  "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync;let watched;",
  "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path==="+JSON.stringify(file)+")watched=fd;else if(fd===watched)watched=undefined;return fd;};",
  "fs.readSync=(fd,buf,off,len,pos)=>read(fd,buf,off,fd===watched?Math.min(len,1):len,pos);",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 writeFileSync(file,valid);const ok=invoke();assert.ifError(ok.error);assert.equal(ok.status,0,ok.stderr);
 assert.equal(JSON.parse(ok.stdout).processExitVerified,true);assert.deepEqual(readFileSync(file),valid);
 writeFileSync(file,broken);const refused=invoke();assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
 assert.equal(refused.stdout,'');assert.deepEqual(readFileSync(file),broken);assert.equal(readFileSync(side,'utf8'),'0\n');
});

test('saved report byte boundary survives fragmented reads and refusal recovery',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-fragmented-budget-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'read.cjs');
 const report=record(),empty=JSON.stringify({...report,diagnostic:''});
 writeFileSync(side,'0\r\n');
 writeFileSync(preload,[
  "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync;let watched;",
  "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path==="+JSON.stringify(file)+")watched=fd;else if(fd===watched)watched=undefined;return fd;};",
  "fs.readSync=(fd,buf,off,len,pos)=>read(fd,buf,off,fd===watched?Math.min(len,127):len,pos);",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 for(const fragmented of [false,true])for(const unit of ['x','é','😀']){
  // Start with a refusal and then replace it with fresh valid evidence.
  for(const length of [16_385,16_384,16_383]){
   const budget=length-Buffer.byteLength(empty),width=Buffer.byteLength(unit);
   assert.ok(budget>0);
   const diagnostic=unit.repeat(Math.floor(budget/width))+'x'.repeat(budget%width);
   const bytes=Buffer.from(JSON.stringify({...report,diagnostic}));
   assert.equal(bytes.length,length);
   writeFileSync(file,bytes);
   const args=fragmented?['--require',preload,cli,file,side]:[cli,file,side];
   const result=spawnSync(process.execPath,args,{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.ifError(result.error);
   assert.equal(result.status,length<=16_384?0:1,result.stderr);
   if(length<=16_384)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   else {assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file within 16384 bytes/);}
   assert.deepEqual(readFileSync(file),bytes);
   assert.equal(readFileSync(side,'utf8'),'0\r\n');
  }
 }
});
