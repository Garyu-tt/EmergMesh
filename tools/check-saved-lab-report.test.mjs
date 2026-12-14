import test from 'node:test';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,lstatSync,readdirSync,readlinkSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {checkReport,checkSavedReport} from './check-saved-lab-report.mjs';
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


test('CLI scopes duplicate keys to objects even inside additive diagnostic arrays',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-nested-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 const diagnosticCases=[
  ['[{"key":1},{"key":2}]',true],
  ['{"key":1,"child":{"key":2}}',true],
  [JSON.stringify({message:'{"key":1,"key":2}',key:'a\\"}:['}),true],
  ['[{"key":1,"key":1}]',false],
  ['[{"key":1,"k\\u0065y":2}]',false],
  ['{"key":1,"child":[{"key":2,"key":3}]}',false],
  ['[{"child":{"key":1,"key":2}},{"key":3}]',false],
  ['[{"key":1},{"key":2,"key":3}]',false],
 ];
 for(const [diagnostics,pass] of diagnosticCases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/duplicate report key/);
  }
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});

test('CLI accepts only canonical zero sidecar octets and preserves both files',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-sidecar-octets-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const source=Buffer.from(JSON.stringify(record())+'\n');
 writeFileSync(file,source);
 const cases=[
  ['0',true],['0\n',true],['0\r\n',true],
  ['',false],['0\r',false],[' 0',false],['0 ',false],['0\t',false],
  ['+0',false],['-0',false],['０',false],['0\0',false],['0\n\r',false],
  [Buffer.from([0xef,0xbb,0xbf,0x30]),false],
  [Buffer.from([0x30,0xff]),false],
  ['0'+' '.repeat(31),false],['0'+' '.repeat(32),false],
 ];
 for(const [value,pass] of cases){
  const bytes=Buffer.from(value);
  writeFileSync(side,bytes);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,pass?0:1,bytes.toString('hex')+': '+result.stderr);
  if(pass){
   assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  }else{
   assert.equal(result.stdout,'');
   const diagnostic=bytes.length>32?/evidence file within 32 bytes/:bytes.includes(255)?/UTF-8/i:/saved process exit code is not canonical zero/;
   assert.match(result.stderr,diagnostic);
  }
  assert.deepEqual(readFileSync(file),source);
  assert.deepEqual(readFileSync(side),bytes);
 }
});

test('CLI counts raw BOM and multibyte characters in exact report limits',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-bom-matrix-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const report=record();
 writeFileSync(side,'0\r\n');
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
  assert.ifError(result.error);
  assert.equal(result.status,length<=16_384?0:1,result.stderr);
  if(length<=16_384)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file within 16384 bytes/)}
  assert.deepEqual(readFileSync(file),bytes);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});

test('CLI rejects invalid UTF-8 embedded in otherwise acceptable JSON',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-utf8-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const report={...record(),diagnostics:{note:'PLACEHOLDER'}};
 const [prefix,suffix]=JSON.stringify(report).split('PLACEHOLDER');
 assert.ok(prefix&&suffix);
 const invoke=()=>spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 writeFileSync(side,'0\n');
 writeFileSync(file,JSON.stringify({...report,diagnostics:{note:'\ufffd'}}));
 const control=invoke();
 assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 for(const octets of [[0xff],[0xc0,0xaf],[0xe2,0x82],[0xed,0xa0,0x80]]){
  const bytes=Buffer.concat([Buffer.from(prefix),Buffer.from(octets),Buffer.from(suffix)]);
  assert.doesNotThrow(()=>JSON.parse(bytes.toString('utf8')));
  writeFileSync(file,bytes);
  const refused=invoke();
  assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/UTF-8/i);
  assert.deepEqual(readFileSync(file),bytes);
  assert.equal(readFileSync(side,'utf8'),'0\n');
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

test('CLI closes either evidence descriptor when a final metadata check throws',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-final-stat-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),marker=join(dir,'closed.txt');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 for(const target of [file,side])for(const method of ['lstat','fstat']){
  writeFileSync(marker,'');
  writeFileSync(preload,[
   "const fs=require('node:fs');const {openSync,readSync,closeSync,lstatSync,fstatSync}=fs;",
   "const target="+JSON.stringify(target)+",marker="+JSON.stringify(marker)+",method="+JSON.stringify(method)+";",
   "let fd=-1,paths=0,stats=0,bytes=0,injected=false;",
   "fs.openSync=(path,...args)=>{const n=openSync(path,...args);if(path===target)fd=n;return n};",
   "fs.readSync=(n,...args)=>{const count=readSync(n,...args);if(n===fd)bytes+=count;return count};",
   "function inject(){if(fd<0||!bytes)throw Error('invalid final stat probe');injected=true;throw Error('injected final '+method)}",
   "fs.lstatSync=(path,...args)=>{if(path===target&&++paths===2&&method==='lstat')inject();return lstatSync(path,...args)};",
   "fs.fstatSync=(n,...args)=>{if(n===fd&&++stats===2&&method==='fstat')inject();return fstatSync(n,...args)};",
   "fs.closeSync=(n)=>{closeSync(n);if(n===fd){fd=-1;fs.appendFileSync(marker,injected?'closed after injection\\n':'closed early\\n')}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.match(refused.stderr,new RegExp('injected final '+method));
  assert.equal(readFileSync(marker,'utf8'),'closed after injection\n');
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
 }
});


test('CLI closes the evidence descriptor when a partial read is followed by an error',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-read-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 for(const target of [file,side]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched,reads=0;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,buffer,offset,length,position)=>{if(fd!==watched)return read(fd,buffer,offset,length,position);if(++reads===1){const n=read(fd,buffer,offset,1,position);if(n!==1)throw Error('unexpected partial read');return n;}throw Error('synthetic evidence read failure');};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('synthetic evidence descriptor closed\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/^synthetic evidence descriptor closed\r?\nSaved lab report not accepted: synthetic evidence read failure\r?\n$/);
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI closes the evidence descriptor when initial fstat fails',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-fstat-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 for(const target of [file,side]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,stat=fs.fstatSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched)throw Error('synthetic evidence fstat failure');return stat(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('synthetic evidence descriptor closed\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/^synthetic evidence descriptor closed\r?\nSaved lab report not accepted: synthetic evidence fstat failure\r?\n$/);
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI closes the evidence descriptor when a file grows beyond its limit during read',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-growth-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const [target,original,limit] of [[file,report,16384],[side,status,32]]){
  writeFileSync(file,report);writeFileSync(side,status);
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  const padding=' '.repeat(limit+1-original.length);
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched,grown=false;",
   "const target="+JSON.stringify(target)+", padding="+JSON.stringify(padding)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&!grown){grown=true;const writer=open(target,'a');try{fs.writeFileSync(writer,padding);}finally{close(writer);}}return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('synthetic evidence descriptor closed\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'synthetic evidence descriptor closed\nSaved lab report not accepted: evidence file exceeds '+limit+' bytes\n');
  const grown=Buffer.concat([original,Buffer.from(padding)]);
  assert.deepEqual(readFileSync(file),target===file?grown:report);
  assert.deepEqual(readFileSync(side),target===side?grown:status);
  writeFileSync(target,original);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI retains evidence read and close diagnostics on simultaneous failure',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-dual-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side])for(const dual of [true,false]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+",dual="+dual+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&dual)throw Error('synthetic evidence read failure');return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');throw Error('synthetic evidence close failure');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'), 'descriptor closed\nSaved lab report not accepted: '+(dual?'synthetic evidence read failure; evidence descriptor cleanup failed: ':'')+'synthetic evidence close failure\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('CLI refuses primitive read and cleanup throws without losing diagnostics',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-primitive-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const values=[['null','null'],['undefined','undefined'],['false','false'],['0','0'],['"read failure"','read failure'],['Symbol("fault")','Symbol(fault)']];
 for(const target of [file,side])for(const [expr,message] of values)for(const mode of ['read','close','both']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+",mode="+JSON.stringify(mode)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&mode!=='close')throw "+expr+";return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');if(mode!=='read')throw "+expr+";}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'descriptor closed\nSaved lab report not accepted: '+message+(mode==='both'?'; evidence descriptor cleanup failed: '+message:'')+'\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});


test('CLI reads a thrown diagnostic accessor once and preserves distinct cleanup failure',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-diagnostic-accessor-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side])for(const mode of ['read','close','both']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+",mode="+JSON.stringify(mode)+";",
   "const fault=(name)=>{let reads=0;return {get message(){return ++reads===1?name:Symbol('second read')}}};",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&mode!=='close')throw fault('read fault');return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');if(mode!=='read')throw fault('close fault');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  const expected=mode==='close'?'close fault':mode==='read'?'read fault':'read fault; evidence descriptor cleanup failed: close fault';
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'descriptor closed\nSaved lab report not accepted: '+expected+'\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});


test('CLI retains metadata and cleanup diagnostics for either evidence descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-metadata-dual-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side])for(const phase of ['initial fstat','final fstat','final lstat']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,fstat=fs.fstatSync,lstat=fs.lstatSync,close=fs.closeSync;let watched,stats=0;",
   "const target="+JSON.stringify(target)+",phase="+JSON.stringify(phase)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched&&++stats===(phase==='initial fstat'?1:phase==='final fstat'?2:0))throw Error(phase+' fault');return fstat(fd,...args);};",
   "fs.lstatSync=(path,...args)=>{if(path===target&&watched!==undefined&&phase==='final lstat')throw Error(phase+' fault');return lstat(path,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');throw Error('close fault');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'descriptor closed\nSaved lab report not accepted: '+phase+' fault; evidence descriptor cleanup failed: close fault\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});


test('CLI retains UTF-8 decoding and descriptor cleanup diagnostics together',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-utf8-close-dual-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify({...record(),note:'placeholder'})+'\n'),status=Buffer.from('0\n');
 const badReport=Buffer.from(report);badReport[report.indexOf('placeholder')]=255;
 const badStatus=Buffer.from([0x30,0xff]);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  const expectedReport=target===file?badReport:report,expectedStatus=target===side?badStatus:status;
  writeFileSync(file,expectedReport);writeFileSync(side,expectedStatus);
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');throw Error('close fault');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.match(refused.stderr.replace(/\r\n/g,'\n'),/^descriptor closed\nSaved lab report not accepted: [^\n]*UTF-8[^\n]*; evidence descriptor cleanup failed: close fault\n$/i);
  assert.deepEqual(readFileSync(file),expectedReport);assert.deepEqual(readFileSync(side),expectedStatus);
  writeFileSync(file,report);writeFileSync(side,status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('CLI retains printable diagnostics when the other thrown value cannot be formatted',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-unprintable-fault-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const fallback='<unprintable thrown value>';
 for(const target of [file,side])for(const shape of ['getter','coercion'])for(const mode of ['read','close','both']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+",shape="+JSON.stringify(shape)+",mode="+JSON.stringify(mode)+";",
   "const fault=()=>shape==='getter'?{get message(){throw Error('getter failure')}}:{[Symbol.toPrimitive](){throw Error('coercion failure')}};",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)throw mode==='close'?Error('read fault'):fault();return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');throw mode==='read'?Error('close fault'):fault();}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'descriptor closed\nSaved lab report not accepted: '+(mode==='close'?'read fault':fallback)+'; evidence descriptor cleanup failed: '+(mode==='read'?'close fault':fallback)+'\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});

test('CLI refuses unprintable initial metadata and open failures before obtaining a descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-preopen-fault-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side])for(const phase of ['lstat','open'])for(const shape of ['getter','coercion']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),lstat=fs.lstatSync,open=fs.openSync;",
   "const target="+JSON.stringify(target)+",phase="+JSON.stringify(phase)+",shape="+JSON.stringify(shape)+";",
   "const fault=()=>shape==='getter'?{get message(){throw Error('getter failure')}}:{[Symbol.toPrimitive](){throw Error('coercion failure')}};",
   "fs.lstatSync=(path,...args)=>{if(path===target&&phase==='lstat'){process.stderr.write('initial metadata fault\\n');throw fault();}return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{if(path===target){process.stderr.write('open attempted\\n');if(phase==='open')throw fault();const fd=open(path,...args);process.stderr.write('unexpected descriptor\\n');return fd;}return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),(phase==='lstat'?'initial metadata fault':'open attempted')+'\nSaved lab report not accepted: <unprintable thrown value>\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI refuses unavailable or malformed trusted pin before inspecting saved evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-fault-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const pinURL=new URL('../.node-version',import.meta.url).href;
 for(const [mode,expected] of [['missing','pin unavailable'],['getter','<unprintable thrown value>'],['invalid','invalid trusted Node pin'],['empty','invalid trusted Node pin']]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),read=fs.readFileSync,lstat=fs.lstatSync,open=fs.openSync;",
   "const pinURL="+JSON.stringify(pinURL)+",mode="+JSON.stringify(mode)+",targets="+JSON.stringify([file,side])+";",
   "fs.readFileSync=(path,...args)=>{if(path?.href===pinURL){process.stderr.write('trusted pin read\\n');if(mode==='missing')throw Error('pin unavailable');if(mode==='getter')throw {get message(){throw Error('getter fault')}};return mode==='empty'?'':'not-a-version';}return read(path,...args);};",
   "for(const [name,original] of [['lstatSync',lstat],['openSync',open]])fs[name]=(path,...args)=>{if(targets.includes(path))process.stderr.write('unexpected evidence access\\n');return original(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'trusted pin read\nSaved lab report not accepted: '+expected+'\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI compares decoded diagnostic keys without Unicode normalization or prototype lookup',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-key-equivalence-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const base=JSON.stringify(record());
 writeFileSync(side,'0\n');
 const cases=[
  ['{"😀":1,"\\ud83d\\ude00":2}',false],
  ['{"\\u0000":1,"\\u0000":2}',false],
  ['{"__proto__":1,"\\u005f_proto__":2}',false],
  ['{"a\\"b":1,"a\\u0022b":2}',false],
  ['{"a\\\\b":1,"a\\u005cb":2}',false],
  ['{"é":1,"e\\u0301":2}',true],
  ['{"__proto__":1,"constructor":2,"toString":3}',true],
  ['[{"😀":1},{"\\ud83d\\ude00":2}]',true],
 ];
 for(const [diagnostics,pass] of cases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{assert.equal(result.stdout,'');assert.match(result.stderr,/duplicate report key/);}
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});

test('CLI refuses malformed UTF-8 even across traced one-byte reads',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-fragmented-invalid-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const trace=join(dir,'reads.jsonl'),status=Buffer.from('0\r\n');
 const source=JSON.stringify({...record(),diagnostics:{note:'UTF8_MARKER'}})+'\n';
 const [prefix,suffix]=source.split('UTF8_MARKER');
 assert.equal(source.split('UTF8_MARKER').length,2);
 writeFileSync(side,status);
 writeFileSync(preload,[
  "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync,tracked=new Map();",
  "fs.openSync=(path,...args)=>{if(path===process.argv[3]){fs.appendFileSync(process.env.EVIDENCE_READ_TRACE,'sidecar-open\\n');throw Error('unexpected sidecar open');}const fd=open(path,...args);if(path===process.argv[2])tracked.set(fd,[]);return fd;};",
  "fs.readSync=(fd,buffer,offset,length,position)=>{const counts=tracked.get(fd),n=read(fd,buffer,offset,counts?Math.min(length,1):length,position);if(counts)counts.push(n);return n;};",
  "fs.closeSync=fd=>{const counts=tracked.get(fd);close(fd);tracked.delete(fd);if(counts)fs.appendFileSync(process.env.EVIDENCE_READ_TRACE,JSON.stringify(counts)+'\\n');};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 // Positive control: a valid report reaches the sidecar hook, which must record the attempt.
 writeFileSync(file,source);writeFileSync(trace,'');
 const control=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EVIDENCE_READ_TRACE:trace}});
 assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,1,control.stderr);
 assert.equal(control.stdout,'');assert.equal(control.stderr,'Saved lab report not accepted: unexpected sidecar open\n');
 assert.equal(readFileSync(trace,'utf8'),JSON.stringify([...Array(Buffer.byteLength(source)).fill(1),0])+'\nsidecar-open\n');
 assert.deepEqual(readFileSync(file),Buffer.from(source));assert.deepEqual(readFileSync(side),status);
 for(const invalid of [[0xc0,0xaf],[0xe2,0x82],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80]]){
  const report=Buffer.concat([Buffer.from(prefix),Buffer.from(invalid),Buffer.from(suffix)]);
  writeFileSync(file,report);writeFileSync(trace,'');
  const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EVIDENCE_READ_TRACE:trace}});
  assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.equal(result.stderr,'Saved lab report not accepted: The encoded data was not valid for encoding utf-8\n');
  assert.deepEqual(readFileSync(trace,'utf8'),JSON.stringify([...Array(report.length).fill(1),0])+'\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
});

test('CLI decodes multibyte UTF-8 only after assembling one-byte evidence reads',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-fragmented-utf8-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'read.cjs'),trace=join(dir,'reads.jsonl');
 const report=Buffer.from(JSON.stringify({...record(),diagnostics:{note:'é😀'}})+'\n');
 const status=Buffer.from('0\r\n');
 writeFileSync(file,report);writeFileSync(side,status);
 writeFileSync(preload,[
  "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync,tracked=new Map();",
  "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(process.argv.slice(2,4).includes(path))tracked.set(fd,{path,counts:[]});return fd;};",
  "fs.readSync=(fd,buffer,offset,length,position)=>{const entry=tracked.get(fd),count=read(fd,buffer,offset,entry?Math.min(length,1):length,position);if(entry)entry.counts.push(count);return count;};",
  "fs.closeSync=fd=>{const entry=tracked.get(fd);close(fd);tracked.delete(fd);if(entry)fs.appendFileSync(process.env.EVIDENCE_READ_TRACE,JSON.stringify(entry)+'\\n');};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EVIDENCE_READ_TRACE:trace}});
 assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,0,result.stderr);
 assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 assert.deepEqual(readFileSync(trace,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line)),[
  {path:file,counts:[...Array(report.length).fill(1),0]},
  {path:side,counts:[...Array(status.length).fill(1),0]},
 ]);
 assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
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

test('direct report and stage records cannot be arrays with named properties',()=>{
 const root=record();
 assert.throws(()=>checkReport(Object.assign([],root),pin),/expected a version-1/);
 assert.equal(checkReport(Object.assign(Object.create(null),root),pin).passedStages,7);
 for(let i=0;i<7;i++){
  const r=record(),entry=r.stages[i];
  r.stages[i]=Object.assign([],entry);
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  r.stages[i]=Object.assign(Object.create(null),entry);
  assert.equal(checkReport(r,pin).passedStages,7);
 }
});


test('CLI scopes escaped canonical header literals and preserves duplicate precedence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-escaped-root-literals-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const valid=JSON.stringify(record());
 for(const [key,escaped,canonical,invalid] of [
  ['schemaVersion','sch\\u0065maVersion','1',['1.0','1e0','1.0000000000000001']],
  ['exitCode','exitC\\u006fde','0',['-0','0e0','1e-999']],
 ]) for(const gap of ['',' \t\r\n']) for(const literal of invalid){
  const header='"'+escaped+'"'+gap+':'+gap;
  const replace=value=>valid.replace('"'+key+'":'+canonical,header+value);
  assert.notEqual(replace(canonical),valid);
  const nested=replace(canonical).slice(0,-1)+',"diagnostics":{'+header+literal+'}}\n';
  const bad=replace(literal);
  const duplicate=bad.slice(0,-1)+',"'+key+'":'+canonical+'}\n';
  for(const [source,diagnostic] of [[nested,null],[bad,'invalid report header literal'],[duplicate,'duplicate report key']]){
   writeFileSync(file,source);
   const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.equal(result.status,diagnostic?1:0,result.stderr);
   if(diagnostic){assert.equal(result.stdout,'');assert.ok(result.stderr.includes(diagnostic),result.stderr);}
   else assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   assert.equal(readFileSync(file,'utf8'),source);
   assert.equal(readFileSync(side,'utf8'),'0\n');
  }
 }
});


test('direct validation rejects negative zero but accepts canonical positive zero',()=>{
 for(const exitCode of [-0,JSON.parse('-0'),-1e-999,JSON.parse('-1e-999')]){
  assert.ok(Object.is(exitCode,-0));
  assert.throws(()=>checkReport({...record(),exitCode},pin),/report exit code is not zero/);
 }
 for(const exitCode of [0,JSON.parse('0')]){
  assert.equal(checkReport({...record(),exitCode},pin).passedStages,7);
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
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  for(const proto of [Object.prototype,null]){
   Object.setPrototypeOf(entry,proto);
   assert.equal(checkReport(r,pin).passedStages,7);
  }
  Object.defineProperty(entry,'durationMs',{value:0});entry.timeoutMs=Number.MAX_SAFE_INTEGER;
  assert.equal(checkReport(r,pin).passedStages,7);
 }
 assert.equal(calls,0);
});

test('CLI scopes canonical timing literals to direct root stage records',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-timing-scope-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json');
 const invoke=()=>spawnSync(process.execPath,[cli,file],{encoding:'utf8',windowsHide:true,timeout:5000});
 const check=(source,diagnostic)=>{
  writeFileSync(file,source);
  const result=invoke();
  assert.equal(result.status,diagnostic?1:0,result.stderr);
  if(diagnostic){assert.equal(result.stdout,'');assert.ok(result.stderr.includes(diagnostic),result.stderr);}
  assert.equal(readFileSync(file,'utf8'),source);
 };
 for(const [key,escaped] of [['durationMs','dur\\u0061tionMs'],['timeoutMs','time\\u006futMs']]){
  const r=record();r.stages[0][key]=123456789;
  const valid=JSON.stringify(r);
  for(const name of [key,escaped])for(const gap of ['',' \t\r\n'])for(const raw of ['1.0000000000000001','1e-999','1.0','1e0','-0','0.00000000000000001']){
   const source=valid.replace('"'+key+'":123456789','"'+name+'"'+gap+':'+gap+raw);
   assert.notEqual(source,valid);
   check(source,'invalid stage timing literal');
  }
  check(valid.replace('"'+key+'":123456789','"'+key+'":1e0,"'+escaped+'":1'),'duplicate report key');
  check(valid,null);
 }
 const r=record();r.stages[0].durationMs=0;r.stages[0].timeoutMs=1;
 const valid=JSON.stringify(r);
 check(valid.slice(0,-1)+',"diagnostics":{"stages":[{"durationMs":1.0}],"exitCode":0e0}}',null);
 const stageNested=valid.replace('"durationMs":0','"durationMs":0,"futureDiagnostic":[{"durationMs":1e0}]');
 assert.notEqual(stageNested,valid);
 check(stageNested,null);
 check(valid.slice(0,-1)+',"deep":'+'['.repeat(7000)+'{"durationMs":1.0}'+']'.repeat(7000)+'}',null);
});

test('direct stage duration rejects signed zero while preserving canonical boundary values',()=>{
 for(let i=0;i<7;i++){
  const r=record();
  r.stages[i].durationMs=-0;
  assert.throws(()=>checkReport(r,pin),/invalid stage duration/);
  for(const durationMs of [0,1,Number.MAX_SAFE_INTEGER]){
   r.stages[i].durationMs=durationMs;
   assert.equal(checkReport(r,pin).passedStages,7);
  }
  r.stages[i].timeoutMs=-0;
  assert.throws(()=>checkReport(r,pin),/invalid stage timeout/);
  r.stages[i].timeoutMs=1;
  assert.equal(checkReport(r,pin).passedStages,7);
 }
});

test('direct report and stage records require a plain or null prototype',()=>{
 class Custom {}
 const factories=[()=>new Date(0),()=>new Map(),()=>new Set(),()=>new Uint8Array(1),()=>new Custom(),()=>Object.create({})];
 for(const make of factories){
  assert.throws(()=>checkReport(Object.assign(make(),record()),pin),/expected a version-1/);
  for(let i=0;i<7;i++){
   const r=record();
   r.stages[i]=Object.assign(make(),r.stages[i]);
   assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  }
 }
 for(const make of [()=>({}),()=>Object.create(null)]){
  assert.equal(checkReport(Object.assign(make(),record()),pin).passedStages,7);
  for(let i=0;i<7;i++){
   const r=record();
   r.stages[i]=Object.assign(make(),r.stages[i]);
   assert.equal(checkReport(r,pin).passedStages,7);
  }
 }
 let calls=0;
 const trap={getPrototypeOf(){calls++;throw Error('unexpected trap');}};
 const revoked=value=>{const {proxy,revoke}=Proxy.revocable(value,{});revoke();return proxy;};
 for(const wrap of [value=>new Proxy(value,trap),revoked]){
  assert.throws(()=>checkReport(wrap(record()),pin),/expected a version-1/);
  const wrapped=record();wrapped.stages=wrap(wrapped.stages);
  assert.throws(()=>checkReport(wrapped,pin),/exactly seven stages/);
  for(let i=0;i<7;i++){
   const r=record();r.stages[i]=wrap(r.stages[i]);
   assert.throws(()=>checkReport(r,pin),/expected passed stage/);
   assert.equal(checkReport(record(),pin).passedStages,7);
  }
 }
 assert.equal(calls,0);
});

test('direct report and stage records distinguish foreign prototypes from null prototypes',()=>{
 const foreign=runInNewContext('({plain:()=>({}),nil:()=>Object.create(null)})');
 assert.throws(()=>checkReport(Object.assign(foreign.plain(),record()),pin),/expected a version-1/);
 assert.equal(checkReport(Object.assign(foreign.nil(),record()),pin).passedStages,7);
 for(let i=0;i<7;i++){
  const r=record();
  r.stages[i]=Object.assign(foreign.plain(),r.stages[i]);
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  r.stages[i]=Object.assign(foreign.nil(),r.stages[i]);
  assert.equal(checkReport(r,pin).passedStages,7);
 }
 assert.equal(checkReport(JSON.parse(JSON.stringify(Object.assign(foreign.plain(),record()))),pin).passedStages,7);
});

test('CLI scopes timing to every stage of an escaped root stages key',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-escaped-stages-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const check=(source,diagnostic)=>{
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,diagnostic?1:0,result.stderr);
  if(diagnostic){assert.equal(result.stdout,'');assert.ok(result.stderr.includes(diagnostic),result.stderr);}
  else assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 };
 for(let i=0;i<7;i++)for(const [key,escaped] of [['durationMs','dur\\u0061tionMs'],['timeoutMs','time\\u006futMs']]){
  const r=record();
  r.stages[i][key]=123456789;
  const valid=JSON.stringify(r).replace('"stages":[','"st\\u0061ges" \t:\r\n[');
  assert.notEqual(valid,JSON.stringify(r));
  const field='"'+key+'":123456789';
  const bad=valid.replace(field,'"'+escaped+'":1e0');
  assert.notEqual(bad,valid);
  check(valid,null);
  check(bad,'invalid stage timing literal');
  check(bad.slice(0,-1)+',"stages":[]}', 'duplicate report key');
  check(valid.replace(field,field+',"futureDiagnostic":{"'+escaped+'":1e0}'),null);
 }
});

test('all seven stage slots require own data without invoking inherited or own getters',()=>{
 let calls=0;
 for(let i=0;i<7;i++){
  const r=record(),entry=r.stages[i];
  delete r.stages[i];
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  const proto=Object.create(Array.prototype);
  Object.defineProperty(proto,String(i),{get(){calls++;return entry}});
  Object.setPrototypeOf(r.stages,proto);
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  Object.defineProperty(r.stages,String(i),{get(){calls++;return entry},configurable:true});
  assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  Object.defineProperty(r.stages,String(i),{value:entry});
  assert.equal(checkReport(r,pin).passedStages,7);
 }
 assert.equal(calls,0);
});


test('CLI refuses metadata-only changes after either evidence read and closes the descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-metadata-change-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),marker=join(dir,'trace.txt');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  writeFileSync(marker,'');
  writeFileSync(preload,[
   "const fs=require('node:fs'),{openSync,readSync,closeSync,lstatSync,utimesSync}=fs;",
   "const target="+JSON.stringify(target)+",marker="+JSON.stringify(marker)+";let watched=-1,changed=false,bytes=0;",
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target)watched=fd;return fd};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched){bytes+=count;if(!count&&!changed){const before=lstatSync(target);if(bytes!==before.size)throw Error('incomplete metadata probe');utimesSync(target,before.atime,new Date(before.mtimeMs-60000));const after=lstatSync(target);if(after.size!==before.size||after.mtimeMs===before.mtimeMs)throw Error('metadata probe did not change mtime');changed=true;fs.appendFileSync(marker,'changed after EOF\\n')}}return count};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=-1;fs.appendFileSync(marker,changed?'closed after change\\n':'closed early\\n')}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.match(refused.stderr,/evidence file changed or was incompletely read/);
  assert.equal(readFileSync(marker,'utf8'),'changed after EOF\nclosed after change\n');
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
 }
});


test('POSIX CLI rejects evidence pathname replacement after descriptor validation',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-final-path-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),replacement=join(dir,'replacement'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify(record())+'\n';
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',timeout:5000});
 for(const target of [file,side]){
  const good=target===file?valid:'0\n';
  const bad=target===file?valid.replace('"exitCode":0','"exitCode":7'):'7\n';
  assert.notEqual(good,bad);assert.equal(Buffer.byteLength(good),Buffer.byteLength(bad));
  writeFileSync(file,valid);writeFileSync(side,'0\n');
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  writeFileSync(replacement,bad);
  // Swap only on the final pathname check, after the descriptor read.
  writeFileSync(preload,[
   "const fs=require('node:fs');const lstat=fs.lstatSync;let checks=0;",
   "const target="+JSON.stringify(target)+",replacement="+JSON.stringify(replacement)+";",
   "fs.lstatSync=(path,...args)=>{if(path===target&&++checks===2){fs.renameSync(path,path+'.old');fs.renameSync(replacement,path);}return lstat(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
  assert.equal(readFileSync(target,'utf8'),bad);assert.equal(readFileSync(target+'.old','utf8'),good);
  writeFileSync(target,good);const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
 }
});


test('CLI refuses metadata changes between initial pathname stat and open without reading',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-preopen-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched,reads=0;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{if(path===target){const before=fs.statSync(path);fs.utimesSync(path,before.atime,new Date(before.mtimeMs-60000));}const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)reads++;return read(fd,...args);};",
   "fs.closeSync=fd=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed; reads='+reads+'\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'descriptor closed; reads=0\nSaved lab report not accepted: evidence file changed before reading\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI refuses already oversized regular evidence before opening it',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-existing-oversize-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'open.trace');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 for(const [target,limit] of [[file,16384],[side,32]]){
  writeFileSync(file,report);writeFileSync(side,status);writeFileSync(trace,'');
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync;const target="+JSON.stringify(target)+",trace="+JSON.stringify(trace)+";",
   "fs.openSync=(path,...args)=>{if(path===target)fs.appendFileSync(trace,'open\\n');return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:15000});
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),'open\n');
  for(const size of [limit+1,limit*2]){
   const oversized=Buffer.alloc(size,0x20);
   writeFileSync(target,oversized);writeFileSync(trace,'');
   const refused=invoke();assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
   assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
   assert.equal(readFileSync(trace,'utf8'),'');
   assert.deepEqual(readFileSync(target),oversized);
   assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  }
  rmSync(target);mkdirSync(target);
  const sentinel=join(target,'sentinel.txt'),marker=Buffer.from('directory contents must survive\n');
  writeFileSync(sentinel,marker);writeFileSync(trace,'');
  const directory=invoke();assert.ifError(directory.error);assert.equal(directory.signal,null);assert.equal(directory.status,1,directory.stderr);
  assert.equal(directory.stdout,'');assert.equal(directory.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
  assert.equal(readFileSync(trace,'utf8'),'');
  assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  assert.equal(lstatSync(target).isDirectory(),true);
  assert.deepEqual(readdirSync(target),['sentinel.txt']);
  assert.deepEqual(readFileSync(sentinel),marker);
  rmSync(target,{recursive:true});writeFileSync(trace,'');
  const missing=invoke();assert.ifError(missing.error);assert.equal(missing.signal,null);assert.equal(missing.status,1,missing.stderr);
  assert.equal(missing.stdout,'');assert.match(missing.stderr,/^Saved lab report not accepted: ENOENT:/);
  assert.equal(readFileSync(trace,'utf8'),'');assert.equal(existsSync(target),false);
  assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  writeFileSync(target,target===file?report:status);writeFileSync(trace,'');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.signal,null);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),'open\n');
 }
});

test('Linux CLI refuses existing symlink evidence without any target open',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-existing-link-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'open.trace');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 for(const [target,original,limit] of [[file,report,16384],[side,status,32]]){
  const destination=target+'.destination';
  writeFileSync(file,report);writeFileSync(side,status);writeFileSync(trace,'');
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync;const watched=new Set("+JSON.stringify([target,destination])+"),trace="+JSON.stringify(trace)+";",
   "fs.openSync=(path,...args)=>{if(watched.has(path))fs.appendFileSync(trace,path+'\\n');return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:15000,killSignal:'SIGKILL'});
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),target+'\n');
  rmSync(target);
  for(const kind of ['regular','missing']){
   if(kind==='regular')writeFileSync(destination,original);
   symlinkSync(destination,target,'file');writeFileSync(trace,'');
   const refused=invoke();assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
   assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
   assert.equal(readFileSync(trace,'utf8'),'');assert.equal(lstatSync(target).isSymbolicLink(),true);assert.equal(readlinkSync(target),destination);
   if(kind==='regular')assert.deepEqual(readFileSync(destination),original);
   if(kind==='missing')assert.equal(existsSync(destination),false);
   assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
   rmSync(target);if(kind!=='missing')rmSync(destination);
  }
  writeFileSync(target,original);writeFileSync(trace,'');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.signal,null);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),target+'\n');
 }
});

test('Linux CLI refuses an existing FIFO before open',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-preexisting-fifo-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'open.log');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 for(const [target,other,targetBytes,otherBytes,limit] of [[file,side,report,status,16384],[side,file,status,report,32]]){
  writeFileSync(other,otherBytes);writeFileSync(target,targetBytes);
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync;const target="+JSON.stringify(target)+",trace="+JSON.stringify(trace)+";",
   "fs.openSync=(path,...args)=>{if(path===target){fs.appendFileSync(trace,'attempt\\n');if(fs.lstatSync(path).isFIFO())throw Error('unexpected FIFO open');}return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,killSignal:'SIGKILL'});
  writeFileSync(trace,'');
  const accepted=invoke();
  assert.ifError(accepted.error);assert.equal(accepted.status,0,accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),'attempt\n');
  assert.deepEqual(readFileSync(target),targetBytes);assert.deepEqual(readFileSync(other),otherBytes);
  rmSync(target);writeFileSync(trace,'');
  const created=spawnSync('mkfifo',[target],{encoding:'utf8',timeout:5000});
  assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
  const refused=invoke();
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
  assert.equal(readFileSync(trace,'utf8'),'','FIFO open attempted');
  assert.equal(lstatSync(target).isFIFO(),true);assert.deepEqual(readFileSync(other),otherBytes);
  rmSync(target);writeFileSync(target,targetBytes);writeFileSync(trace,'');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.signal,null);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(trace,'utf8'),'attempt\n');
  assert.deepEqual(readFileSync(target),targetBytes);assert.deepEqual(readFileSync(other),otherBytes);
 }
});

test('saved report CLI refuses contradictory diagnostics even with canonical process exit evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-diagnostics-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\r\n');
 const invoke=()=>spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(let i=0;i<7;i++){
  for(const [key,value,reason,stageSpecific=true] of [
   ['failureKind',null,/passed stage contains failureKind/],
   ['failureKind','exit',/passed stage contains failureKind/],
   ['durationMs',-1,/invalid stage timing literal/,false],
   ['durationMs',{},/invalid stage duration/],
   ['timeoutMs',0,/invalid stage timeout/],
   ['timeoutMs',[],/invalid stage timeout/],
  ]){
   const r=record();r.stages[i][key]=value;
   const source=JSON.stringify(r)+'\n';writeFileSync(file,source);
   const result=invoke();assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,1,result.stderr);
   assert.equal(result.stdout,'');assert.match(result.stderr,reason);
   if(stageSpecific)assert.ok(result.stderr.includes(r.stages[i].name));
   assert.equal(readFileSync(file,'utf8'),source);
   assert.equal(readFileSync(side,'utf8'),'0\r\n');
  }
  const r=record();const entry=r.stages[i];
  delete entry.durationMs;delete entry.timeoutMs;
  entry.futureDiagnostic={failureKind:null,durationMs:-1,timeoutMs:0};
  const source=JSON.stringify(r)+'\n';writeFileSync(file,source);
  const result=invoke();assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(result.stderr,'');assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});

test('saved report CLI enforces safe integer timing boundaries in every stage',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-timing-safe-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\r\n');
 for(let i=0;i<7;i++)for(const [key,label] of [['durationMs','duration'],['timeoutMs','timeout']]){
  const r=record();r.stages[i][key]=123456789;
  const template=JSON.stringify(r);
  for(const [raw,ok] of [['9007199254740991',true],['9007199254740992',false],['9007199254740993',false],['99999999999999999999999999999999999999',false]]){
   const source=template.replace('"'+key+'":123456789','"'+key+'":'+raw);
   assert.notEqual(source,template);writeFileSync(file,source);
   // Exercise the same complete file-reading/parser/sidecar path for all cases.
   // Run the process boundary for MAX_SAFE_INTEGER and its immediate successor
   // in every stage and field; avoid 28 redundant subprocess startups.
   if(ok)assert.deepEqual(checkSavedReport(file,side,pin),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   else assert.throws(()=>checkSavedReport(file,side,pin),{message:'invalid stage '+label+': '+r.stages[i].name});
   assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
   if(!ok&&raw!=='9007199254740992')continue;
   const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,ok?0:1,result.stderr);
   if(ok){
    assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
    assert.equal(result.stderr,'');
   }else{
    assert.equal(result.stdout,'');
    assert.ok(result.stderr.includes('invalid stage '+label+': '+r.stages[i].name),result.stderr);
   }
   assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
  }
 }
});

test('local Object.prototype accessors cannot supply report evidence or contradict success',()=>{
 const exercise=(r,target,key,inherited,expected)=>{
  const saved=Object.getOwnPropertyDescriptor(Object.prototype,key);
  assert.equal(saved,undefined,'test must not overwrite an existing prototype property');
  delete target[key];
  let calls=0,result,error;
  // Install only around the synchronous verifier call; restore before assertions.
  Object.defineProperty(Object.prototype,key,{configurable:true,get(){calls++;return inherited;}});
  try{result=checkReport(r,pin)}catch(caught){error=caught}
  finally{delete Object.prototype[key]}
  assert.equal(calls,0,'inherited getter invoked: '+key);
  if(expected){assert.ok(error instanceof Error,key);assert.match(error.message,expected);}
  else{assert.equal(error,undefined);assert.deepEqual(result,{ok:true,node:pin,passedStages:7});}
 };
 for(const [key,reason] of [['schemaVersion',/expected a version-1/],['mode',/expected a version-1/],['node',/does not match/],['exitCode',/exit code is not zero/],['stages',/exactly seven stages/]]){
  const r=record();exercise(r,r,key,r[key],reason);
 }
 for(let i=0;i<7;i++){
  for(const key of ['name','status']){
   const r=record(),entry=r.stages[i];exercise(r,entry,key,entry[key],/expected passed stage/);
  }
  for(const [key,value] of [['failureKind','timeout'],['durationMs',-1],['timeoutMs',0]]){
   const r=record();exercise(r,r.stages[i],key,value,null);
  }
 }
 assert.equal(checkReport(record(),pin).passedStages,7);
});


test('required direct report fields must survive JSON serialization',()=>{
 const hide=(object,key)=>Object.defineProperty(object,key,{enumerable:false});
 const reject=(r,target,key,reason)=>{
  hide(target,key);
  assert.throws(()=>checkReport(r,pin),reason);
  assert.throws(()=>checkReport(JSON.parse(JSON.stringify(r)),pin),reason);
 };
 for(const [key,reason] of [['schemaVersion',/version-1/],['mode',/version-1/],['node',/trusted pin/],['exitCode',/exit code is not zero/],['stages',/exactly seven stages/]]){
  const r=record();reject(r,r,key,reason);
 }
 for(let i=0;i<7;i++){
  for(const key of ['name','status']){
   const r=record();reject(r,r.stages[i],key,/expected passed stage/);
  }
  // Array indices serialize even when nonenumerable; optional diagnostics
  // continue to obey their own descriptor contract.
  const valid=record();hide(valid.stages,String(i));hide(valid.stages[i],'durationMs');
  assert.equal(checkReport(valid,pin).passedStages,7);
  assert.equal(checkReport(JSON.parse(JSON.stringify(valid)),pin).passedStages,7);
 }
});

test('shared saved-report API refuses invalid trusted pins before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-shared-pin-first-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 for(const source of [undefined,'{',JSON.stringify(record())]){
  if(source!==undefined)writeFileSync(file,source);
  for(const invalid of [undefined,null,0,{},'','22.16.0','v22.016.0','v22.16.0-rc.1']){
   assert.throws(()=>checkSavedReport(file,side,invalid),{message:'invalid trusted Node version'});
   assert.equal(existsSync(side),false);
   if(source===undefined)assert.equal(existsSync(file),false);
   else assert.equal(readFileSync(file,'utf8'),source);
  }
 }
 writeFileSync(side,'0\r\n');
 assert.deepEqual(checkSavedReport(file,side,pin),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 assert.throws(()=>checkSavedReport(file,side,pin==='v0.0.0'?'v1.0.0':'v0.0.0'),/does not match/);
});


test('invalid trusted pins never stat or open either existing evidence path',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-shared-pin-trace-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const source=JSON.stringify(record());
 writeFileSync(file,source);writeFileSync(side,'0\r\n');
 const trace=[];
 const originals={lstatSync:fs.lstatSync,openSync:fs.openSync};
 // Hook only the two fixture paths, synchronously, and restore before assertions.
 const observe=fn=>{
  trace.length=0;
  for(const [name,original] of Object.entries(originals))fs[name]=function(path,...args){
   if(path===file||path===side)trace.push([name,path]);
   return Reflect.apply(original,this,[path,...args]);
  };
  syncBuiltinESMExports();
  try{return fn()}finally{Object.assign(fs,originals);syncBuiltinESMExports()}
 };
 for(const invalid of [undefined,null,0,{},'','22.16.0','v22.016.0','v22.16.0-rc.1','v22.16.0\n']){
  assert.throws(()=>observe(()=>checkSavedReport(file,side,invalid)),{message:'invalid trusted Node version'});
  assert.deepEqual(trace,[]);
 }
 assert.deepEqual(observe(()=>checkSavedReport(file,side,pin)),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 // A real positive control proves that the ESM hooks observe both input paths.
 for(const path of [file,side])for(const name of ['lstatSync','openSync'])
  assert.ok(trace.some(call=>call[0]===name&&call[1]===path));
 assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
});

test('direct validation never traverses unknown diagnostic values or serialization hooks',()=>{
 let calls=0;
 const trap=()=>{calls++;throw Error('unexpected diagnostic traversal');};
 for(let i=-1;i<7;i++){
  const r=record(),target=i===-1?r:r.stages[i];
  const live=new Proxy({},{get:trap,ownKeys:trap,getPrototypeOf:trap,getOwnPropertyDescriptor:trap});
  const revoked=Proxy.revocable({},{});revoked.revoke();
  target.futureDiagnostic=live;target.opaqueDiagnostic=revoked.proxy;
  Object.defineProperty(target,'toJSON',{get:trap});
  Object.defineProperty(target,Symbol('future diagnostic'),{get:trap,enumerable:true});
  assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7});
  assert.equal(calls,0,'unexpected traversal at report/stage index '+i);
  assert.ok(target.futureDiagnostic===live);
  assert.ok(target.opaqueDiagnostic===revoked.proxy);
 }
});


test('CLI refuses otherwise valid evidence if closing either descriptor fails',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'trace.json');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 for(const short of [false,true]){
  const invoke=(inject,...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EMERGMESH_TEST_CLOSE_FAILURE:inject===true?'1':inject||'0',EMERGMESH_TEST_SHORT_READ:short?'1':'0'}});
  const expected=paths=>paths.flatMap(path=>{const size=path===file?report.length:status.length;return [['stat',path],['open',path],['fstat',path],...(short?Array.from({length:size},()=>['read',path,1]):[['read',path,size]]),['eof',path],['stat',path],['fstat',path],['close',path]];});
  for(const target of [file,side]){
   writeFileSync(preload,[
    "const fs=require('node:fs'),stat=fs.lstatSync,fstat=fs.fstatSync,open=fs.openSync,read=fs.readSync,close=fs.closeSync;const descriptors=new Map(),stats=new Map(),fstats=new Map();",
    "const target="+JSON.stringify(target)+",paths="+JSON.stringify([file,side])+",trace="+JSON.stringify(trace)+";const events=[];const mode=process.env.EMERGMESH_TEST_CLOSE_FAILURE,inject=mode!=='0',short=process.env.EMERGMESH_TEST_SHORT_READ==='1';let targetRead=false;",
    "fs.lstatSync=(path,...args)=>{if(paths.includes(path)){events.push(['stat',path]);const count=(stats.get(path)||0)+1;stats.set(path,count);if(path===target&&mode==='final-lstat'&&count===2)throw Error('synthetic evidence '+mode+' failure');}return stat(path,...args);};",
    "fs.openSync=(path,...args)=>{if(paths.includes(path))events.push(['open',path]);const fd=open(path,...args);if(paths.includes(path))descriptors.set(fd,path);return fd;};",
    "fs.fstatSync=(fd,...args)=>{const path=descriptors.get(fd);if(path!==undefined){events.push(['fstat',path]);const count=(fstats.get(path)||0)+1;fstats.set(path,count);if(path===target&&((mode==='initial-fstat'&&count===1)||(mode==='final-fstat'&&count===2)))throw Error('synthetic evidence '+mode+' failure');}return fstat(fd,...args);};",
    // Coalesce ordinary reads, but explicitly observe every forced one-byte read.
    "fs.readSync=(fd,...args)=>{const path=descriptors.get(fd);if(mode==='read'&&path===target){if(targetRead){events.push(['read-error',path]);throw Error('synthetic evidence read failure');}args[2]=Math.min(args[2],1);targetRead=true;}if(short&&path!==undefined)args[2]=Math.min(args[2],1);const count=mode==='eof'&&path===target?0:read(fd,...args);if(path!==undefined){const last=events.at(-1);if(count===0)events.push(['eof',path]);else if(!short&&last?.[0]==='read'&&last[1]===path)last[2]+=count;else events.push(['read',path,count]);}return count;};",
    "fs.closeSync=(fd)=>{const result=close(fd);const path=descriptors.get(fd);if(path!==undefined){descriptors.delete(fd);events.push(['close',path]);if(inject&&path===target)throw Error('synthetic evidence close failure');}return result;};",
    "process.on('exit',()=>fs.writeFileSync(trace,JSON.stringify(events)));",
    "require('node:module').syncBuiltinESMExports();",
   ].join('\n'));
   rmSync(trace,{force:true});
   const control=invoke(false,'--require',preload);assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
   assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),expected([file,side]));
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   rmSync(trace,{force:true});
   const recover=()=>{
    rmSync(trace,{force:true});
    const recovered=invoke(false,'--require',preload);
    assert.ifError(recovered.error);assert.equal(recovered.signal,null);assert.equal(recovered.status,0,recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
    assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),expected([file,side]));
    assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
    rmSync(trace,{force:true});
   };
   const refused=invoke(true,'--require',preload);
   assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
   assert.equal(refused.stdout,'');assert.match(refused.stderr,/Saved lab report not accepted: synthetic evidence close failure/);
   const accessed=target===file?[file]:[file,side];
   assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),expected(accessed));
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   recover();
   const incomplete=invoke('eof','--require',preload);
   assert.ifError(incomplete.error);assert.equal(incomplete.signal,null);assert.equal(incomplete.status,1,incomplete.stderr);
   assert.equal(incomplete.stdout,'');assert.match(incomplete.stderr,/Saved lab report not accepted: evidence file changed or was incompletely read; evidence descriptor cleanup failed: synthetic evidence close failure/);
   assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),[...expected(target===file?[]:[file]),['stat',target],['open',target],['fstat',target],['eof',target],['stat',target],['close',target]]);
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   recover();
   const partial=invoke('read','--require',preload);
   assert.ifError(partial.error);assert.equal(partial.signal,null);assert.equal(partial.status,1,partial.stderr);
   assert.equal(partial.stdout,'');assert.match(partial.stderr,/Saved lab report not accepted: synthetic evidence read failure; evidence descriptor cleanup failed: synthetic evidence close failure/);
   assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),[...expected(target===file?[]:[file]),['stat',target],['open',target],['fstat',target],['read',target,1],['read-error',target],['close',target]]);
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   recover();
   for(const phase of ['initial-fstat','final-lstat','final-fstat']){
    const metadata=invoke(phase,'--require',preload);
    assert.ifError(metadata.error);assert.equal(metadata.signal,null);assert.equal(metadata.status,1,metadata.stderr);
    assert.equal(metadata.stdout,'');assert.equal(metadata.stderr.trimEnd(),'Saved lab report not accepted: synthetic evidence '+phase+' failure; evidence descriptor cleanup failed: synthetic evidence close failure');
    const full=expected([target]);
    const prefix=phase==='initial-fstat'?full.slice(0,3):phase==='final-lstat'?full.slice(0,-2):full.slice(0,-1);
    assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),[...expected(target===file?[]:[file]),...prefix,['close',target]]);
    assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
    recover();
   }

  }
 }
});

test('CLI traces pre-descriptor faults and immediately retries with the same observer',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-preopen-trace-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'trace.json');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 writeFileSync(preload,[
  "const fs=require('node:fs'),stat=fs.lstatSync,open=fs.openSync,fstat=fs.fstatSync,read=fs.readSync,close=fs.closeSync;",
  "const paths="+JSON.stringify([file,side])+",trace="+JSON.stringify(trace)+";const events=[],descriptors=new Map();",
  "const target=paths[Number(process.env.EMERGMESH_TEST_TARGET)],phase=process.env.EMERGMESH_TEST_PHASE,short=process.env.EMERGMESH_TEST_SHORT==='1';",
  "fs.lstatSync=(path,...args)=>{if(paths.includes(path)){events.push(['stat',path]);if(path===target&&phase==='stat')throw Error('synthetic preopen stat failure');}return stat(path,...args);};",
  "fs.openSync=(path,...args)=>{if(paths.includes(path)){events.push(['open',path]);if(path===target&&phase==='open')throw Error('synthetic preopen open failure');}const fd=open(path,...args);if(paths.includes(path))descriptors.set(fd,path);return fd;};",
  "fs.fstatSync=(fd,...args)=>{if(descriptors.has(fd))events.push(['fstat',descriptors.get(fd)]);return fstat(fd,...args);};",
  "fs.readSync=(fd,...args)=>{const path=descriptors.get(fd);if(short&&path!==undefined)args[2]=Math.min(args[2],1);const count=read(fd,...args);if(path!==undefined){const last=events.at(-1);if(count===0)events.push(['eof',path]);else if(!short&&last?.[0]==='read'&&last[1]===path)last[2]+=count;else events.push(['read',path,count]);}return count;};",
  "fs.closeSync=(fd)=>{if(descriptors.has(fd)){events.push(['close',descriptors.get(fd)]);descriptors.delete(fd);}return close(fd);};",
  "process.on('exit',()=>fs.writeFileSync(trace,JSON.stringify(events)));",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 for(const short of [false,true])for(const [index,target] of [file,side].entries())for(const phase of ['stat','open']){
  const expected=path=>{const size=path===file?report.length:status.length;return [['stat',path],['open',path],['fstat',path],...(short?Array.from({length:size},()=>['read',path,1]):[['read',path,size]]),['eof',path],['stat',path],['fstat',path],['close',path]];};
  const invoke=mode=>{
   rmSync(trace,{force:true});
   const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EMERGMESH_TEST_TARGET:String(index),EMERGMESH_TEST_PHASE:mode,EMERGMESH_TEST_SHORT:short?'1':'0'}});
   assert.ifError(result.error);assert.equal(result.signal,null);
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   return result;
  };
  const refused=invoke(phase);
  assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.trimEnd(),'Saved lab report not accepted: synthetic preopen '+phase+' failure');
  assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),[...(index?expected(file):[]),['stat',target],...(phase==='open'?[['open',target]]:[])]);
  const recovered=invoke('none');
  assert.equal(recovered.status,0,recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),[...expected(file),...expected(side)]);
 }
});

test('required report containers reject live and revoked proxies without invoking traps',()=>{
 let calls=0;
 const trap=()=>{calls++;throw Error('unexpected proxy trap');};
 const handler={get:trap,getPrototypeOf:trap,getOwnPropertyDescriptor:trap,ownKeys:trap,has:trap};
 for(const kind of ['transparent','trapped','revoked']){
  const wrap=value=>{
   if(kind==='transparent')return new Proxy(value,{});
   if(kind==='trapped')return new Proxy(value,handler);
   const revoked=Proxy.revocable(value,handler);revoked.revoke();return revoked.proxy;
  };
  assert.throws(()=>checkReport(wrap(record()),pin),/expected a version-1/);
  const array=record();array.stages=wrap(array.stages);
  assert.throws(()=>checkReport(array,pin),/exactly seven stages/);
  for(let i=0;i<7;i++){
   const r=record();r.stages[i]=wrap(r.stages[i]);
   assert.throws(()=>checkReport(r,pin),/expected passed stage/);
  }
  assert.equal(calls,0,kind);
  assert.deepEqual(checkReport(record(),pin),{ok:true,node:pin,passedStages:7});
 }
});

test('CLI refuses isolated final pathname type and identity contradictions for either evidence file',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-final-path-type-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'trace.json');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side])for(const mode of ['type','identity']){
  const run=inject=>{
   rmSync(trace,{force:true});
   writeFileSync(preload,`const fs=require('node:fs');
    const {lstatSync,openSync,closeSync,writeFileSync}=fs;
    const target=${JSON.stringify(target)},trace=${JSON.stringify(trace)},mode=${JSON.stringify(mode)},inject=${inject};
    let checks=0,fd=-1;const events=[];
    fs.lstatSync=(path,...args)=>{
     const stat=lstatSync(path,...args);
     if(path===target){checks++;events.push('stat'+checks);
      if(checks===2&&inject){
       if(mode==='type')Object.defineProperty(stat,'isFile',{value:()=>false});
       else stat.ino=stat.ino===0?1:0;
       events.push(mode);
      }
     }return stat;
    };
    fs.openSync=(path,...args)=>{const value=openSync(path,...args);if(path===target){fd=value;events.push('open')}return value};
    fs.closeSync=value=>{closeSync(value);if(value===fd){fd=-1;events.push('close');writeFileSync(trace,JSON.stringify(events))}};
    require('node:module').syncBuiltinESMExports();`);
   const result=invoke();assert.ifError(result.error);assert.equal(result.signal,null);
   assert.deepEqual(JSON.parse(readFileSync(trace,'utf8')),['stat1','open','stat2',...(inject?[mode]:[]),'close']);
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   return result;
  };
  const refused=run(true);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/evidence file changed or was incompletely read/);
  const recovered=run(false);assert.equal(recovered.status,0,recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});
