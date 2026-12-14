import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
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

test('POSIX refuses FIFO and symlink substitution at open for both saved inputs',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-safe-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),fifo=join(dir,'fifo'),link=join(dir,'link'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 const created=spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});
 assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
 symlinkSync(file,link);
 writeFileSync(preload,[
  "const fs=require('node:fs');const open=fs.openSync;",
  "fs.openSync=(path,...args)=>open(path===process.env.EM_TEST_PATH?process.env.EM_TEST_REPLACEMENT:path,...args);",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(path,replacement)=>spawnSync(process.execPath,['--require',preload,cli,file,side],{
  encoding:'utf8',timeout:5000,env:{...process.env,EM_TEST_PATH:path,EM_TEST_REPLACEMENT:replacement}
 });
 for(const target of [file,side])for(const replacement of [fifo,link]){
  const result=invoke(target,replacement);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,replacement===fifo?/evidence file changed/:/ELOOP|too many symbolic links/i);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=invoke('','');assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
 }
});

test('CLI rejects late descriptor or path metadata changes without losing evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-late-stat-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.mjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 // Only the second stat for the chosen input changes; initial metadata and bytes are real.
 writeFileSync(preload,[
 "import fs from 'node:fs';",
 "import {syncBuiltinESMExports} from 'node:module';",
 "const open=fs.openSync,lstat=fs.lstatSync,fstat=fs.fstatSync;",
 "let targetFd=-1,pathCalls=0,fdCalls=0;",
 // Windows inode numbers may exceed Number.MAX_SAFE_INTEGER: adding one can be a no-op.
 "const field=process.env.EM_TEST_FIELD;",
 "const sample=stat=>{if(field==='ino')stat.ino=2**60;return stat};",
 "const change=stat=>{stat[field]=stat[field]===0?1:0;return stat};",
 "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===process.env.EM_TEST_PATH)targetFd=fd;return fd};",
 "fs.lstatSync=(path,...args)=>{const stat=lstat(path,...args);if(path===process.env.EM_TEST_PATH){sample(stat);if(++pathCalls===2&&process.env.EM_TEST_STAT==='path')return change(stat)}return stat};",
 "fs.fstatSync=(fd,...args)=>{const stat=fstat(fd,...args);if(fd===targetFd){sample(stat);if(++fdCalls===2&&process.env.EM_TEST_STAT==='descriptor')return change(stat)}return stat};",
 "syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(path,kind,field)=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,file,side],{
  encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EM_TEST_PATH:path,EM_TEST_STAT:kind,EM_TEST_FIELD:field}
 });
 for(const path of [file,side])for(const kind of ['path','descriptor'])for(const field of ['size','mtimeMs','ctimeMs','dev','ino']){
  const result=invoke(path,kind,field);
  assert.ifError(result.error);assert.equal(result.status,1,`${kind}/${field}: ${result.stderr}`);
  assert.equal(result.stdout,'');assert.match(result.stderr,/changed or was incompletely read/);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=invoke('','','');assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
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

test('CLI closes the evidence descriptor once after injected I/O failures',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 writeFileSync(file,JSON.stringify(record())+'\n');writeFileSync(side,'0\n');
 for(const target of [file,side])for(const stage of ['first-fstat','read','second-fstat','final-lstat']){
  writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync,fstat=fs.fstatSync,lstat=fs.lstatSync,close=fs.closeSync;",
   "const target="+JSON.stringify(target)+",stage="+JSON.stringify(stage)+";let watched,stats=0;",
   "const fail=()=>{throw Error('injected evidence I/O failure')};",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched){++stats;if((stats===1&&stage==='first-fstat')||(stats===2&&stage==='second-fstat'))fail();}return fstat(fd,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&stage==='read')fail();return read(fd,...args);};",
   "fs.lstatSync=(path,...args)=>{if(path===target&&watched!==undefined&&stage==='final-lstat')fail();return lstat(path,...args);};",
   "fs.closeSync=fd=>{close(fd);if(fd===watched){try{fstat(fd);throw Error('descriptor still open');}catch(e){if(e.code!=='EBADF')throw e;}process.stderr.write('descriptor closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  assert.match(result.stderr,/injected evidence I\/O failure/);
  assert.equal((result.stderr.match(/descriptor closed/g)||[]).length,1,result.stderr);
 }
 const control=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',timeout:5000});
 assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
});

test('CLI closes evidence descriptors after partial reads followed by an I/O error',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-read-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'error.cjs'),trace=join(dir,'trace.json');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  writeFileSync(preload,[
   "const fs=require('node:fs');const open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched,opened=0,reads=0,closed=0;",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path==="+JSON.stringify(target)+"){watched=fd;opened++;}return fd;};",
   "fs.readSync=(fd,buf,off,len,pos)=>{if(fd!==watched)return read(fd,buf,off,len,pos);if(++reads===1)return read(fd,buf,off,1,pos);throw Object.assign(Error('injected evidence read error'),{code:'EIO'});};",
   "fs.closeSync=fd=>{close(fd);if(fd===watched){closed++;watched=undefined;}};",
   "process.on('exit',()=>fs.writeFileSync("+JSON.stringify(trace)+",JSON.stringify({opened,reads,closed})));",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: injected evidence read error\n');
  assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),{opened:1,reads:2,closed:1});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const recovered=invoke();assert.ifError(recovered.error);assert.equal(recovered.status,0,recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).processExitVerified,true);
 }
});
