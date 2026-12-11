import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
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

test('direct validation requires a canonical trusted Node version even when report agrees',()=>{
 const invalid=[undefined,null,0,{},[],new String(pin),'','22.16.0','v22.16','v22.16.0\n','v22.16.0-rc.1','v22.16.0 '];
 for(const value of invalid){
  const r=record();r.node=value;
  assert.throws(()=>checkReport(r,value),/invalid trusted Node version/);
 }
 const missing=record();delete missing.node;
 assert.throws(()=>checkReport(missing,undefined),/invalid trusted Node version/);
 assert.throws(()=>checkReport(missing,pin),/does not match/);
 assert.equal(checkReport(record(),pin).passedStages,7);
});

test('direct and CLI validation reject zero-padded Node version components',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-pin-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');
 writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json');
 for(const [version,valid] of [['022.16.0',false],['22.016.0',false],['22.16.00',false],['00.0.0',false],['0.00.0',false],['0.0.00',false],['0.0.0',true],['22.16.0',true],['102.103.104',true]]){
  const r=record();r.node='v'+version;
  if(valid)assert.equal(checkReport(r,r.node).passedStages,7);
  else assert.throws(()=>checkReport(r,r.node),/invalid trusted Node version/);
  const source=JSON.stringify(r)+'\n';writeFileSync(pinFile,version+'\n');writeFileSync(file,source);
  const result=spawnSync(process.execPath,[isolated,file],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,valid?0:1,result.stderr);
  if(valid)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:r.node,passedStages:7});
  else {assert.equal(result.stdout,'');assert.match(result.stderr,/invalid trusted Node pin/);}
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(pinFile,'utf8'),version+'\n');
 }
});

test('known optional stage diagnostics must not contradict success or execute accessors',()=>{
 let calls=0;
 for(let i=0;i<7;i++){
  for(const [key,values] of [
   ['failureKind',['timeout','exit','launch','signal',null,undefined]],
   ['durationMs',[-1,0.5,'1',null,undefined,Number.MAX_SAFE_INTEGER+1]],
   ['timeoutMs',[0,-1,0.5,'60000',null,undefined,Number.MAX_SAFE_INTEGER+1]],
  ]){
   for(const value of values){const r=record();r.stages[i][key]=value;assert.throws(()=>checkReport(r,pin),/passed stage contains failureKind|invalid stage duration|invalid stage timeout/);}
   const r=record();Object.defineProperty(r.stages[i],key,{get(){calls++;return 1;}});
   assert.throws(()=>checkReport(r,pin),/passed stage contains failureKind|invalid stage duration|invalid stage timeout/);
  }
  const r=record(),entry=r.stages[i];delete entry.durationMs;delete entry.timeoutMs;
  Object.setPrototypeOf(entry,{get failureKind(){calls++;return 'timeout';},get durationMs(){calls++;return -1;}});
  Object.defineProperty(entry,'futureDiagnostic',{get(){calls++;return 'ignored';}});
  assert.equal(checkReport(r,pin).passedStages,7);
  Object.defineProperty(entry,'durationMs',{value:0});entry.timeoutMs=Number.MAX_SAFE_INTEGER;
  assert.equal(checkReport(r,pin).passedStages,7);
 }
 assert.equal(calls,0);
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

test('CLI rejects premature EOF on either evidence file but accepts short reads',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-saved-short-read-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'preload.mjs');
 const valid=JSON.stringify(record())+'\n';
 // Inject only the reads of the chosen evidence descriptor, not module loading.
 writeFileSync(preload,`import fs from 'node:fs';
 import {syncBuiltinESMExports} from 'node:module';
 const open=fs.openSync,read=fs.readSync;
 let target=-1;
 fs.openSync=function(path,...args){const fd=open.call(this,path,...args);if(path===process.env.EM_TEST_PATH)target=fd;return fd};
 fs.readSync=function(fd,data,offset,length,position){
  if(fd!==target)return read.call(this,fd,data,offset,length,position);
  if(process.env.EM_TEST_READ==='short')return read.call(this,fd,data,offset,Math.min(3,length),position);
  if(offset)return 0;
  return read.call(this,fd,data,offset,Math.min(length,Number(process.env.EM_TEST_PREFIX)),position);
 };
 syncBuiltinESMExports();
 `);
 const invoke=(path,mode,prefix)=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,file,side],{
  encoding:'utf8',windowsHide:true,timeout:5000,
  env:{...process.env,EM_TEST_PATH:path,EM_TEST_READ:mode,EM_TEST_PREFIX:String(prefix)}
 });
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 for(const path of [file,side]){
  const result=invoke(path,'short',0);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).processExitVerified,true);
 }
 for(const [path,prefix,invalid] of [[file,valid,valid+'INVALID'],[side,'0\n','0\n7\n']]){
  writeFileSync(path,invalid);
  const result=invoke(path,'eof',Buffer.byteLength(prefix));
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/incompletely read/);
  assert.equal(readFileSync(path,'utf8'),invalid);
  writeFileSync(path,prefix);
  assert.equal(invoke(path,'short',0).status,0);
 }
});

test('CLI checks descriptor and path identities independently after reads',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-post-read-identity-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 for(const target of [file,side])for(const field of ['ino','dev'])for(const kind of ['fstatSync','lstatSync']){
  writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync,fn=fs["+JSON.stringify(kind)+"];let watched,count=0;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs["+JSON.stringify(kind)+"]=(arg,...args)=>{const s=fn(arg,...args);if(arg==="+(kind==='fstatSync'?'watched':'target')+"&&++count===2)s["+JSON.stringify(field)+"]+=1;return s;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  assert.match(result.stderr,/evidence file changed/);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 }
});
