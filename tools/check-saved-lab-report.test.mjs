import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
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

test('CLI rejects early or late descriptor and path metadata changes without losing evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-late-stat-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.mjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 // Inject one mismatch in the chosen stat; the evidence bytes remain real.
 writeFileSync(preload,[
 "import fs from 'node:fs';",
 "import {syncBuiltinESMExports} from 'node:module';",
 "const open=fs.openSync,lstat=fs.lstatSync,fstat=fs.fstatSync,read=fs.readSync;",
 "let targetFd=-1,pathCalls=0,fdCalls=0;",
 // Exercise adjacent 64-bit identities and nanosecond changes without Number rounding.
 "const field=process.env.EM_TEST_FIELD;",
 "const sample=stat=>{if(field==='ino'||field==='dev')stat[field]=2n**60n;return stat};",
 "const change=stat=>{stat[field]+=1n;return stat};",
 "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===process.env.EM_TEST_PATH)targetFd=fd;return fd};",
 "fs.lstatSync=(path,...args)=>{const stat=lstat(path,...args);if(path===process.env.EM_TEST_PATH){sample(stat);if(++pathCalls===2&&process.env.EM_TEST_STAT==='path')return change(stat)}return stat};",
 "fs.fstatSync=(fd,...args)=>{const stat=fstat(fd,...args);if(fd===targetFd){sample(stat);++fdCalls;if((fdCalls===1&&process.env.EM_TEST_STAT==='opened')||(fdCalls===2&&process.env.EM_TEST_STAT==='descriptor'))return change(stat)}return stat};",
 "fs.readSync=(fd,...args)=>{if(fd===targetFd&&process.env.EM_TEST_STAT==='opened')throw Error('unexpected read before metadata agreement');return read(fd,...args)};",
 "syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(path,kind,field)=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,file,side],{
  encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EM_TEST_PATH:path,EM_TEST_STAT:kind,EM_TEST_FIELD:field}
 });
 for(const path of [file,side])for(const kind of ['path','descriptor','opened'])for(const field of ['size','mtimeNs','ctimeNs','dev','ino','nlink','mode','uid','gid']){
  // Windows path and handle identities are not comparable; late same-kind checks still are.
  if(kind==='opened'&&process.platform==='win32'&&(field==='dev'||field==='ino'||field==='nlink'||field==='mode'||field==='uid'||field==='gid'))continue;
  const result=invoke(path,kind,field);
  assert.ifError(result.error);assert.equal(result.status,1,`${kind}/${field}: ${result.stderr}`);
  assert.equal(result.stdout,'');assert.match(result.stderr,kind==='opened'?/changed before reading/:/changed or was incompletely read/);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
  const retry=invoke('','','');assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(retry.stdout).processExitVerified,true);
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
 for(const source of [valid,JSON.stringify(r),valid.replace('"schemaVersion"','"\\u0073chemaVersion"')]){
  writeFileSync(file,source);
  const accepted=invoke();assert.equal(accepted.status,0,accepted.stderr);
 }
 const escaped=valid.replace('"schemaVersion":1','"\\u0073chemaVersion":1e0');
 writeFileSync(file,escaped);
 assert.equal(invoke().status,1);
});

test('CLI closes evidence descriptors on successful reads and injected I/O errors',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.mjs');
 const valid=JSON.stringify(record())+'\n';
 writeFileSync(file,valid);writeFileSync(side,'0\n');
 writeFileSync(preload,[
  "import fs from 'node:fs';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "const open=fs.openSync,close=fs.closeSync,fstat=fs.fstatSync,read=fs.readSync,lstat=fs.lstatSync;",
  "const target=process.env.EM_CLOSE_PATH,mode=process.env.EM_CLOSE_MODE;",
  "let fd=-1,stats=0,paths=0,reads=0;",
  "const fault=()=>{throw Error('injected evidence I/O error')};",
  "fs.openSync=(path,...args)=>{const value=open(path,...args);if(path===target)fd=value;return value};",
  "fs.fstatSync=(value,...args)=>{if(value===fd&&((++stats===1&&mode==='first-stat')||(stats===2&&mode==='last-stat')))fault();return fstat(value,...args)};",
  "fs.readSync=(value,...args)=>{if(value===fd){if(mode==='read')fault();if(mode==='partial'){if(++reads===1)return read(value,args[0],args[1],1,args[3]);fault()}}return read(value,...args)};",
  "fs.lstatSync=(path,...args)=>{if(path===target&&++paths===2&&mode==='path')fault();return lstat(path,...args)};",
  "fs.closeSync=value=>{close(value);if(value===fd){try{fstat(value);throw Error('descriptor still open')}catch(e){if(e.code!=='EBADF')throw e}process.stderr.write('evidence descriptor closed\\n');fd=-1}};",
  "syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(path,mode)=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,file,side],{
  encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,EM_CLOSE_PATH:path,EM_CLOSE_MODE:mode}
 });
 for(const path of [file,side])for(const mode of ['first-stat','read','partial','path','last-stat','clean']){
  const result=invoke(path,mode);
  assert.ifError(result.error);
  assert.equal(result.status,mode==='clean'?0:1,result.stderr);
  assert.equal((result.stderr.match(/evidence descriptor closed/g)||[]).length,1,result.stderr);
  if(mode==='clean')assert.equal(JSON.parse(result.stdout).processExitVerified,true);
  else{assert.equal(result.stdout,'');assert.match(result.stderr,/injected evidence I\/O error/)}
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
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
  assert.equal(checkReport(r,pin).passedStages,7);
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

test('CLI compares decoded JSON keys exactly without Unicode normalization',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-unicode-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 const cases=[
  ['{"é":1,"e\\u0301":2}',true],
  ['{"😀":1,"\\ud83d\\ude00":2}',false],
  ['{"é":1,"\\u00e9":2}',false],
  ['{"\\ud800":1,"\\uD800":2}',false],
  ['{"\\ud800":1,"\\ud801":2}',true],
  ['{"\\u0000":1,"\\u0000":2}',false],
  ['{"\\u0000":1,"":2}',true],
  ['{"/":1,"\\/":2}',false],
  ['{"__proto__":1,"constructor":2,"toString":3}',true],
  ['{"__proto__":1,"\\u005f_proto__":2}',false],
  ['{"😀":1,"child":{"\\ud83d\\ude00":2}}',true],
  ['{"key" \t\r\n :1,"k\\u0065y":2}',false],
 ];
 for(const [diagnostics,pass] of cases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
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
});


test('direct stage timing rejects signed zero while retaining positive boundaries',()=>{
 for(let i=0;i<7;i++){
  const r=record();r.stages[i].durationMs=-0;
  assert.throws(()=>checkReport(r,pin),/invalid stage duration/);
  for(const value of [0,Number.MAX_SAFE_INTEGER]){
   r.stages[i].durationMs=value;
   assert.equal(checkReport(r,pin).passedStages,7);
  }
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

test('direct validation binds each report to the supplied canonical pin',()=>{
 const versions=['v0.0.0','v1.2.3','v22.16.0','v22.16.1','v123.456.789'];
 for(const expected of versions){
  for(const actual of versions){
   const r={...record(),node:actual};
   if(actual===expected){
    assert.deepEqual(checkReport(r,expected),{ok:true,node:expected,passedStages:7});
   }else{
    assert.throws(()=>checkReport(r,expected),/does not match the trusted pin/);
   }
  }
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

test('CLI bounds the trusted pin and refuses nonregular pin files before reading evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-bounded-pin-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');
 writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),preload=join(dir,'hook.cjs');
 const side=join(dir,'exit-code.txt');
 const source=JSON.stringify(record())+'\n';writeFileSync(file,source);writeFileSync(side,'0\r\n');
 writeFileSync(preload,[
  "const fs=require('node:fs'),lstat=fs.lstatSync,open=fs.openSync;",
  "const targets="+JSON.stringify([file,side])+";",
  "for(const name of ['lstatSync','openSync']){const original=name==='lstatSync'?lstat:open;fs[name]=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');return original(path,...args);};}",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const canonical=pin.slice(1);
 for(const [bytes,valid] of [[Buffer.from(canonical+'\n'),true],[Buffer.from(canonical+'\r\n'),true],[Buffer.from(canonical.padEnd(128,' ')),true],[Buffer.from(canonical.padEnd(129,' ')),false],[Buffer.concat([Buffer.from([255]),Buffer.from(canonical)]),false]]){
  writeFileSync(pinFile,bytes);
  const result=valid?invoke():invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,valid?0:1,result.stderr);
  if(valid)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else {assert.equal(result.stdout,'');assert.match(result.stderr,/invalid trusted Node pin/);assert.doesNotMatch(result.stderr,/unexpected evidence access/);}
  assert.deepEqual(readFileSync(pinFile),bytes);assert.equal(readFileSync(file,'utf8'),source);
 }
 // Distinguish the byte limit from a character/code-unit limit.
 const padding=128-Buffer.byteLength(canonical);
 const atLimit=canonical+'\u00a0'.repeat(Math.floor(padding/2))+' '.repeat(padding%2);
 for(const [raw,valid] of [[atLimit,true],[atLimit+' ',false]]){
  const bytes=Buffer.from(raw);assert.equal(bytes.length,valid?128:129);assert.ok(raw.length<128);
  writeFileSync(pinFile,bytes);
  const result=valid?invoke():invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,valid?0:1,result.stderr);
  if(valid)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else {assert.equal(result.stdout,'');assert.match(result.stderr,/invalid trusted Node pin:.*within 128 bytes/);assert.doesNotMatch(result.stderr,/unexpected evidence access/);}
  assert.deepEqual(readFileSync(pinFile),bytes);assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
 // The fatal decoder must reject malformed UTF-8, not merely let the syntax guard
 // reject a replacement character. Keep both evidence files byte-identical.
 for(const invalid of [[0xff],[0xc0,0xaf],[0xe2,0x82],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0x80]]){
  const bytes=Buffer.concat([Buffer.from(canonical),Buffer.from(invalid)]);
  writeFileSync(pinFile,bytes);
  const result=invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/invalid trusted Node pin:.*UTF-8/i);
  assert.doesNotMatch(result.stderr,/unexpected evidence access/);
  assert.deepEqual(readFileSync(pinFile),bytes);assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
 // Valid UTF-8 regular pins with invalid syntax must fail before either evidence input.
 for(const malformed of ['', ' \r\n', 'v'+canonical,canonical+'-rc.1',canonical+'.0',canonical.replace('.',' .'),canonical+'\0','２２.16.0','0'+canonical]){
  const bytes=Buffer.from(malformed);writeFileSync(pinFile,bytes);
  const result=invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  assert.match(result.stderr,/invalid trusted Node pin/);assert.doesNotMatch(result.stderr,/unexpected evidence access/);
  assert.deepEqual(readFileSync(pinFile),bytes);assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
 rmSync(pinFile);mkdirSync(pinFile);
 const directory=invoke('--require',preload);
 assert.ifError(directory.error);assert.equal(directory.status,1,directory.stderr);
 assert.match(directory.stderr,/invalid trusted Node pin/);assert.equal(directory.stdout,'');
 assert.doesNotMatch(directory.stderr,/unexpected evidence access/);
 rmSync(pinFile,{recursive:true});
 const rejectPin=()=>{
  const result=invoke('--require',preload);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/invalid trusted Node pin/);
  assert.doesNotMatch(result.stderr,/unexpected evidence access/);
 };
 rejectPin();assert.equal(existsSync(pinFile),false);
 if(process.platform!=='win32'){
  const created=spawnSync('mkfifo',[pinFile],{encoding:'utf8',timeout:5000});
  assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
  rejectPin();assert.equal(lstatSync(pinFile).isFIFO(),true);rmSync(pinFile);
  const target=join(dir,'real-pin');writeFileSync(target,canonical+'\n');
  symlinkSync(target,pinFile);
  const linked=invoke('--require',preload);
  assert.ifError(linked.error);assert.equal(linked.status,1,linked.stderr);
  assert.match(linked.stderr,/invalid trusted Node pin/);assert.equal(linked.stdout,'');
  assert.doesNotMatch(linked.stderr,/unexpected evidence access/);
  assert.equal(readFileSync(target,'utf8'),canonical+'\n');rmSync(pinFile);
 }
 writeFileSync(pinFile,canonical+'\n');
 // Positive controls: both evidence paths must really be trapped when the pin is valid.
 const sidePreload=join(dir,'side-hook.cjs');
 const hookSource=readFileSync(preload,'utf8');
 const sideHook=hookSource.replace(JSON.stringify([file,side]),JSON.stringify([side]));
 assert.notEqual(sideHook,hookSource);writeFileSync(sidePreload,sideHook);
 for(const hook of [preload,sidePreload]){
  const control=invoke('--require',hook);assert.ifError(control.error);assert.equal(control.status,1,control.stderr);
  assert.equal(control.stdout,'');assert.match(control.stderr,/unexpected evidence access/);
 }
 // A syntactically valid pin growing between lstat and open must fail preflight.
 const changedPin=canonical+'\n ';
 const changeHook=join(dir,'change-pin.cjs');
 writeFileSync(changeHook,[
  "const fs=require('node:fs'),open=fs.openSync,lstat=fs.lstatSync,append=fs.appendFileSync;",
  "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+";",
  "let changed=false;",
  "fs.lstatSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');return lstat(path,...args);};",
  "fs.openSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');if(path===pin&&!changed){changed=true;append(pin,' ');}return open(path,...args);};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 writeFileSync(pinFile,canonical+'\n');
 const changed=invoke('--require',changeHook);
 assert.ifError(changed.error);assert.equal(changed.status,1,changed.stderr);assert.equal(changed.stdout,'');
 assert.match(changed.stderr,/invalid trusted Node pin: evidence file changed before reading/);
 assert.doesNotMatch(changed.stderr,/unexpected evidence access/);
 assert.equal(readFileSync(pinFile,'utf8'),changedPin);
 assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
 writeFileSync(pinFile,canonical+'\n');
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
});

test('CLI refuses metadata-only trusted pin change during read before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-metadata-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,pinBytes);writeFileSync(file,source);writeFileSync(side,'0\r\n');
 const prior=lstatSync(pinFile,{bigint:true});
 writeFileSync(hook,[
  "const fs=require('node:fs'),open=fs.openSync,lstat=fs.lstatSync,read=fs.readSync,close=fs.closeSync;",
  "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+";let fd,changed=false;",
  "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
  "fs.lstatSync=(path,...args)=>{guard(path);return lstat(path,...args);};",
  "fs.openSync=(path,...args)=>{guard(path);const result=open(path,...args);if(path===pin)fd=result;return result;};",
  "fs.readSync=(handle,...args)=>{const count=read(handle,...args);if(handle===fd&&count>0&&!changed){changed=true;const prior=lstat(pin);fs.utimesSync(pin,prior.atime,new Date(prior.mtimeMs-10000));}return count;};",
  "fs.closeSync=handle=>{close(handle);if(handle===fd){fd=undefined;process.stderr.write('pin closed\\n');}};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const result=invoke('--require',hook);
 assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
 assert.match(result.stderr,/invalid trusted Node pin: evidence file changed or was incompletely read/);
 assert.doesNotMatch(result.stderr,/unexpected evidence access/);
 assert.equal((result.stderr.match(/pin closed/g)||[]).length,1);
 const after=lstatSync(pinFile,{bigint:true});
 assert.notEqual(after.mtimeNs,prior.mtimeNs);assert.equal(after.size,prior.size);
 assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
 assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});

test('CLI completes short trusted pin reads and refuses premature EOF before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-short-read-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,pinBytes);writeFileSync(file,source);writeFileSync(side,'0\r\n');
 for(const mode of ['partial','eof']){
  writeFileSync(hook,[
   "const fs=require('node:fs'),open=fs.openSync,lstat=fs.lstatSync,read=fs.readSync,close=fs.closeSync;",
   "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+",mode="+JSON.stringify(mode)+";let fd,reads=0;",
   "const guard=path=>{if(mode==='eof'&&targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const result=open(path,...args);if(path===pin)fd=result;return result;};",
   "fs.readSync=(handle,buffer,offset,length,position)=>{if(handle!==fd)return read(handle,buffer,offset,length,position);reads++;if(mode==='eof'&&reads===2)return 0;return read(handle,buffer,offset,Math.min(2,length),position);};",
   "fs.closeSync=handle=>{close(handle);if(handle===fd){fd=undefined;process.stderr.write('pin closed after '+reads+' reads\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=spawnSync(process.execPath,['--require',hook,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.equal(result.status,mode==='partial'?0:1,result.stderr);
  if(mode==='partial'){
   assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   assert.match(result.stderr,new RegExp('pin closed after '+(Math.ceil(Buffer.byteLength(pinBytes)/2)+1)+' reads'));
  }else{
   assert.equal(result.stdout,'');assert.match(result.stderr,/pin closed after 2 reads/);
   assert.match(result.stderr,/invalid trusted Node pin: evidence file changed or was incompletely read/);
   assert.doesNotMatch(result.stderr,/unexpected evidence access/);
  }
  assert.equal((result.stderr.match(/pin closed after/g)||[]).length,1);
  assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
 const retry=spawnSync(process.execPath,[isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});

test('CLI preserves trusted pin read and cleanup failures before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-cleanup-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const version=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,version);writeFileSync(file,source);writeFileSync(side,'0\r\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const [mode,thrown,description] of [['read',"Error('pin read fault')",'pin read fault'],['close','undefined','undefined'],['both',"Error('pin read fault')",'pin read fault'],...['undefined','null','false','0',"''",'NaN'].map(value=>['both',value,value==="''"?'':value])]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync,lstat=fs.lstatSync;let watched;",
   "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+",mode="+JSON.stringify(mode)+";",
   "fs.lstatSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');const fd=open(path,...args);if(path===pin)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&mode!=='close')throw "+thrown+";return read(fd,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('pin descriptor closed\\n');if(mode!=='read')throw Error('pin close fault');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  const expected=mode==='read'?description:mode==='close'?'pin close fault':description+'; evidence descriptor cleanup failed: pin close fault';
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'pin descriptor closed\nSaved lab report not accepted: invalid trusted Node pin: '+expected+'\n');
  assert.equal(readFileSync(pinFile,'utf8'),version);assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI closes the trusted pin descriptor after metadata lookup faults',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-stat-faults-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const version=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,version);writeFileSync(file,source);writeFileSync(side,'0\r\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const mode of ['initial-fstat','final-lstat','final-fstat']){
  writeFileSync(hook,[
   "const fs=require('node:fs'),open=fs.openSync,fstat=fs.fstatSync,lstat=fs.lstatSync,close=fs.closeSync;let watched,fdStats=0,pathStats=0;",
   "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+",mode="+JSON.stringify(mode)+";",
   "fs.lstatSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');if(path===pin&&++pathStats===2&&mode==='final-lstat')throw Error(mode);return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');const fd=open(path,...args);if(path===pin)watched=fd;return fd;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched){fdStats++;if((fdStats===1&&mode==='initial-fstat')||(fdStats===2&&mode==='final-fstat'))throw Error(mode);}return fstat(fd,...args);};",
   "fs.closeSync=fd=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('pin descriptor closed\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();"
  ].join('\n'));
  const refused=invoke('--require',hook);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),'pin descriptor closed\nSaved lab report not accepted: invalid trusted Node pin: '+mode+'\n');
  assert.equal(readFileSync(pinFile,'utf8'),version);assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('CLI refuses trusted pin lookup and open faults before acquiring a descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-preopen-faults-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const version=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,version);writeFileSync(file,source);writeFileSync(side,'0\r\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const mode of ['lstat','open']){
  writeFileSync(hook,[
   "const fs=require('node:fs'),lstat=fs.lstatSync,open=fs.openSync,close=fs.closeSync;let failed=false;",
   "const pin="+JSON.stringify(pinFile)+",targets="+JSON.stringify([file,side])+",mode="+JSON.stringify(mode)+";",
   "fs.lstatSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');if(path===pin){process.stderr.write('pin lstat\\n');if(mode==='lstat'){failed=true;throw Error('pin lstat fault');}}return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');if(path===pin){process.stderr.write('pin open\\n');if(mode==='open'){failed=true;throw Error('pin open fault');}}return open(path,...args);};",
   "fs.closeSync=(fd)=>{if(failed)process.stderr.write('unexpected close after failed acquisition\\n');return close(fd);};",
   "require('node:module').syncBuiltinESMExports();"
  ].join('\n'));
  const refused=invoke('--require',hook);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  const trace=mode==='lstat'?'pin lstat\n':'pin lstat\npin open\n';
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),trace+'Saved lab report not accepted: invalid trusted Node pin: pin '+mode+' fault\n');
  assert.equal(readFileSync(pinFile,'utf8'),version);assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\r\n');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('POSIX refuses trusted pin FIFO and symlink substitution at open before evidence access',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-safe-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),fifo=join(dir,'fifo'),link=join(dir,'link'),hook=join(dir,'hook.cjs');
 const version=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,version);writeFileSync(file,source);writeFileSync(side,'0\n');
 const created=spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});
 assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
 symlinkSync(pinFile,link);
 for(const replacement of [fifo,link]){
  writeFileSync(hook,[
   "const fs=require('node:fs'),lstat=fs.lstatSync,open=fs.openSync;",
   "const pin="+JSON.stringify(pinFile)+",replacement="+JSON.stringify(replacement)+",targets="+JSON.stringify([file,side])+";",
   "fs.lstatSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');return lstat(path,...args);};",
   "fs.openSync=(path,...args)=>{if(targets.includes(path))throw Error('unexpected evidence access');return open(path===pin?replacement:path,...args);};",
   "require('node:module').syncBuiltinESMExports();"
  ].join('\n'));
  const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',timeout:5000});
  const refused=invoke('--require',hook);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.match(refused.stderr,replacement===fifo?/^Saved lab report not accepted: invalid trusted Node pin: evidence file changed before reading\r?\n$/:/^Saved lab report not accepted: invalid trusted Node pin: .*?(ELOOP|too many symbolic links)/i);
  assert.equal(readFileSync(pinFile,'utf8'),version);assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  assert.equal(lstatSync(fifo).isFIFO(),true);assert.equal(lstatSync(link).isSymbolicLink(),true);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('direct validation refuses transparent, hostile and revoked proxies without traps',()=>{
 for(const location of ['report','stages',...Array.from({length:7},(_,i)=>i)]){
  for(const mode of ['transparent','hostile','revoked']){
   const r=record();let calls=0;
   const trap=()=>{calls++;throw Error('unexpected proxy trap')};
   const handler=mode==='hostile'?{get:trap,getOwnPropertyDescriptor:trap,has:trap,ownKeys:trap,getPrototypeOf:trap}:{};
   const target=location==='report'?r:location==='stages'?r.stages:r.stages[location];
   const {proxy,revoke}=Proxy.revocable(target,handler);
   if(mode==='revoked')revoke();
   let candidate=r;
   if(location==='report')candidate=proxy;
   else if(location==='stages')r.stages=proxy;
   else r.stages[location]=proxy;
   const expected=location==='report'?/expected a version-1 synthetic offline report/:location==='stages'?/report does not cover exactly seven stages/:/expected passed stage:/;
   assert.throws(()=>checkReport(candidate,pin),expected);
   assert.equal(calls,0);
   assert.deepEqual(checkReport(record(),pin),{ok:true,node:pin,passedStages:7});
  }
 }
});

test('direct validation never inspects unknown diagnostic values or accessors',()=>{
 for(const location of ['report','stages',...Array.from({length:7},(_,i)=>i)]){
  const r=record();let calls=0;
  const trap=()=>{calls++;throw Error('unexpected diagnostic access')};
  const target=location==='report'?r:location==='stages'?r.stages:r.stages[location];
  const {proxy,revoke}=Proxy.revocable({},{});revoke();
  const hostile=new Proxy({},{get:trap,getOwnPropertyDescriptor:trap,has:trap,ownKeys:trap,getPrototypeOf:trap});
  Object.defineProperties(target,{
   futureGetter:{get:trap,enumerable:true},
   futureHidden:{get:trap},
   futureProxy:{value:hostile,enumerable:true},
   futureRevoked:{value:proxy,enumerable:true},
   [Symbol('future diagnostic')]:{get:trap,enumerable:true},
  });
  assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7},String(location));
  assert.equal(calls,0);
  r.exitCode=1;
  assert.throws(()=>checkReport(r,pin),/report exit code is not zero/);
  assert.equal(calls,0);
 }
});

test('direct validation requires own non-executable data at every mandatory evidence location',()=>{
 const roots=[['schemaVersion','expected a version-1 synthetic offline report'],['mode','expected a version-1 synthetic offline report'],['node','report Node version does not match the trusted pin'],['exitCode','report exit code is not zero'],['stages','report does not cover exactly seven stages']];
 const cases=roots.map(([key,message])=>[r=>r,key,()=>message]);
 for(let i=0;i<7;i++){
  const message=r=>'expected passed stage: '+r.stages[i].name;
  cases.push([r=>r.stages,String(i),message]);
  for(const key of ['name','status'])cases.push([r=>r.stages[i],key,message]);
 }
 for(const [locate,key,message] of cases)for(const mode of ['inherited-data','inherited-accessor','own-accessor']){
  const r=record(),target=locate(r),value=target[key],expected=message(r);
  let calls=0;
  const getter=()=>{calls++;return value};
  delete target[key];
  if(mode==='own-accessor')Object.defineProperty(target,key,{get:getter,configurable:true});
  else {
   const prototype=Object.create(Object.getPrototypeOf(target));
   Object.defineProperty(prototype,key,mode==='inherited-data'?{value}:{get:getter});
   Object.setPrototypeOf(target,prototype);
  }
  assert.throws(()=>checkReport(r,pin),error=>error.message===expected,`${key}: ${mode}`);
  assert.equal(calls,0);
  Object.defineProperty(target,key,{value,writable:true,enumerable:true,configurable:true});
  assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7});
  assert.equal(calls,0);
 }
});

test('direct validation rejects coercible evidence values without executing conversion hooks',()=>{
 const cases=[['schemaVersion','expected a version-1 synthetic offline report'],['mode','expected a version-1 synthetic offline report'],['node','report Node version does not match the trusted pin'],['exitCode','report exit code is not zero']].map(([key,message])=>[r=>r,key,()=>message]);
 for(let i=0;i<7;i++)for(const [key,prefix] of [['name','expected passed stage: '],['status','expected passed stage: '],['durationMs','invalid stage duration: '],['timeoutMs','invalid stage timeout: ']])cases.push([r=>r.stages[i],key,r=>prefix+r.stages[i].name]);
 for(const [locate,key,message] of cases){
  const r=record(),target=locate(r),original=target[key],expected=message(r);
  let calls=0;
  const convert=()=>{calls++;return original};
  target[key]={[Symbol.toPrimitive]:convert,valueOf:convert,toString:convert};
  assert.throws(()=>checkReport(r,pin),error=>error.message===expected,key);
  assert.equal(calls,0,key);
  target[key]=original;
  assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7});
 }
});

test('direct validation refuses invalid trust pins before examining report evidence',()=>{
 let calls=0;
 const trap=()=>{calls++;throw Error('unexpected access or conversion')};
 const coercible={[Symbol.toPrimitive]:trap,valueOf:trap,toString:trap};
 const hostile=new Proxy({},{get:trap,getOwnPropertyDescriptor:trap,has:trap,ownKeys:trap,getPrototypeOf:trap});
 const {proxy:revoked,revoke}=Proxy.revocable({},{});revoke();
 const values=[coercible,hostile,revoked,Symbol('pin'),1n,()=>pin];
 const accessor=record();Object.defineProperty(accessor,'schemaVersion',{get:trap});
 for(const value of values)for(const report of [accessor,hostile,revoked,record()]){
  assert.throws(()=>checkReport(report,value),error=>error.message==='invalid trusted Node version');
  assert.equal(calls,0);
 }
 for(const report of [accessor,hostile,revoked]){
  assert.throws(()=>checkReport(report,pin),error=>error.message==='expected a version-1 synthetic offline report');
  assert.equal(calls,0);
 }
 assert.deepEqual(checkReport(record(),pin),{ok:true,node:pin,passedStages:7});
});

test('CLI completes report validation before touching the process exit sidecar',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-before-sidecar-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='7\n';
 writeFileSync(side,status);
 writeFileSync(hook,[
  "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
  "const side="+JSON.stringify(side)+",lstat=fs.lstatSync,open=fs.openSync;",
  "fs.lstatSync=(path,...args)=>{if(path===side)process.stderr.write('sidecar lstat\\n');return lstat(path,...args);};",
  "fs.openSync=(path,...args)=>{if(path===side)process.stderr.write('sidecar open\\n');return open(path,...args);};",
  'syncBuiltinESMExports();',
 ].join('\n'));
 const invoke=()=>spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const failed=record();failed.exitCode='1';
 const wrongStage=record();wrongStage.stages[6].status='fail';
 const wrongNode=record();wrongNode.node=pin==='v0.0.0'?'v1.0.0':'v0.0.0';
 for(const [source,diagnostic] of [
  [valid.slice(0,-1)+',"exitCode":0}','duplicate report key'],
  [valid.replace('"exitCode":0','"exitCode":0e0'),'invalid report header literal'],
  [valid.replace(/"durationMs":\d+/,'"durationMs":1e0'),'invalid stage timing literal'],
  [valid.replace('"schemaVersion":1','"schemaVersion":1e0'),'invalid report header literal'],
  [valid.replace(/"timeoutMs":\d+/,'"timeoutMs":1e0'),'invalid stage timing literal'],
  [valid.replace('"schemaVersion":1','"schemaVersion":1e0').replace(/"timeoutMs":\d+/,'"timeoutMs":1e0'),'invalid report header literal'],
  [' '.repeat(16385),'expected a regular evidence file within 16384 bytes'],
  [JSON.stringify(failed),'report exit code is not zero'],
  [JSON.stringify(wrongStage),'expected passed stage: candidate evidence'],
  [JSON.stringify(wrongNode),'report Node version does not match the trusted pin'],
 ]){
  writeFileSync(file,source);
  const result=invoke();assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'Saved lab report not accepted: '+diagnostic+'\n');
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),status);
 }
 writeFileSync(file,valid);
 const refusal=invoke();assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
 assert.equal(refusal.stdout,'');
 assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'sidecar lstat\nsidecar open\nsidecar lstat\nSaved lab report not accepted: saved process exit code is not canonical zero\n');
 assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 writeFileSync(side,'0\n');
 const recovery=invoke();assert.ifError(recovery.error);assert.equal(recovery.status,0,recovery.stderr);
 assert.equal(recovery.stderr.replace(/\r\n/g,'\n'),'sidecar lstat\nsidecar open\nsidecar lstat\n');
 assert.deepEqual(JSON.parse(recovery.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
});

test('direct validation preserves stage diagnostic precedence without invoking hidden getters',()=>{
 let calls=0;
 const trap=()=>{calls++;throw Error('unexpected diagnostic getter')};
 for(let i=0;i<7;i++){
  const r=record(),entry=r.stages[i],name=entry.name;
  for(const key of ['failureKind','durationMs','timeoutMs'])
   Object.defineProperty(entry,key,{get:trap,configurable:true,enumerable:false});
  entry.status='fail';
  assert.throws(()=>checkReport(r,pin),e=>e.message==='expected passed stage: '+name);
  entry.status='pass';
  assert.throws(()=>checkReport(r,pin),e=>e.message==='passed stage contains failureKind: '+name);
  delete entry.failureKind;
  assert.throws(()=>checkReport(r,pin),e=>e.message==='invalid stage duration: '+name);
  Object.defineProperty(entry,'durationMs',{value:0});
  assert.throws(()=>checkReport(r,pin),e=>e.message==='invalid stage timeout: '+name);
  Object.defineProperty(entry,'timeoutMs',{value:1});
  assert.deepEqual(checkReport(r,pin),{ok:true,node:pin,passedStages:7});
  assert.equal(calls,0);
 }
});

test('CLI closes the report successfully before acquiring the exit sidecar',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-close-before-sidecar-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 const invoke=mode=>{
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const file='+JSON.stringify(file)+',side='+JSON.stringify(side)+',mode='+JSON.stringify(mode)+';',
   'const {lstatSync,openSync,readSync,closeSync}=fs;let watched;',
   "fs.lstatSync=(path,...args)=>{if(path===side)process.stderr.write('sidecar lookup\\n');return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===file)watched=fd;if(path===side)process.stderr.write('sidecar open\\n');return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&(mode==='read'||mode==='both'))throw Error('report read fault');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('report closed\\n');if(mode==='close'||mode==='both')throw Error('report close fault');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  return spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 };
 for(const [mode,message] of [['read','report read fault'],['close','report close fault'],['both','report read fault; evidence descriptor cleanup failed: report close fault']]){
  const refusal=invoke(mode);assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'report closed\nSaved lab report not accepted: '+message+'\n');
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const recovery=invoke('none');assert.ifError(recovery.error);assert.equal(recovery.status,0,recovery.stderr);
  assert.equal(recovery.stderr.replace(/\r\n/g,'\n'),'report closed\nsidecar lookup\nsidecar open\nsidecar lookup\n');
  assert.deepEqual(JSON.parse(recovery.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});

test('direct report validation ignores hostile and revoked prototype chains',()=>{
 let calls=0;
 const trap=()=>{calls++;throw Error('prototype trap');};
 const hostile=new Proxy({}, {get:trap,has:trap,getOwnPropertyDescriptor:trap,getPrototypeOf:trap,ownKeys:trap});
 const {proxy:revoked,revoke}=Proxy.revocable({},{});revoke();
 const expected={ok:true,node:pin,passedStages:7};
 for(const prototype of [hostile,revoked]){
  for(let index=-2;index<7;index++){
   const r=record();
   const target=index===-2?r:index===-1?r.stages:r.stages[index];
   const key=index===-2?'schemaVersion':index===-1?'0':'status';
   const diagnostic=index===-2?'expected a version-1 synthetic offline report':
    'expected passed stage: '+r.stages[Math.max(0,index)].name;
   const descriptor=Object.getOwnPropertyDescriptor(target,key);
   if(index>=0){delete target.durationMs;delete target.timeoutMs;}
   Object.setPrototypeOf(target,prototype);
   assert.deepEqual(checkReport(r,pin),expected);
   delete target[key];
   assert.throws(()=>checkReport(r,pin),error=>error.message===diagnostic);
   Object.defineProperty(target,key,descriptor);
   assert.deepEqual(checkReport(r,pin),expected);
   assert.equal(calls,0);
  }
 }
});


test('CLI keeps token-like content inside escaped diagnostic strings opaque',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-string-tokens-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify(record());
 const strings=[
  '{"schemaVersion":1e0,"exitCode":-0}',
  '["durationMs", {"timeoutMs":1e0,"timeoutMs":2}]',
  'a\\\\"b \\" } ] : { [',
  'quote: " and backslash: \\ and newline:\n\t\u0000',
 ];
 const cases=[];
 for(const value of strings){
  const withString=base.slice(0,-1)+',"lexicalWitness":'+JSON.stringify(value)+'}';
  cases.push([withString,null]);
  cases.push([withString.replace('"exitCode":0','"exitCode":0e0'),'invalid report header literal']);
  cases.push([withString.slice(0,-1)+',"lexical\\u0057itness":null}','duplicate report key']);
 }
 for(const [source,diagnostic] of cases){
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.status,diagnostic?1:0,result.stderr);
  if(diagnostic){assert.equal(result.stdout,'');assert.ok(result.stderr.includes(diagnostic),result.stderr);}
  else assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});


test('CLI binds escaped root stages keys to canonical timing validation',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-escaped-stages-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const r=record();r.stages[0].durationMs=123456789;
 const base=JSON.stringify(r);
 for(const key of ['"st\\u0061ges"','"\\u0073tages"'])for(const gap of ['', ' \t\r\n']){
  const valid='{"diagnostics":{"stages":[{"durationMs":1e0}]},'+base.slice(1).replace('"stages":',key+gap+':'+gap);
  assert.notEqual(valid,base);
  const bad=valid.replace('"durationMs":123456789','"durationMs":1e0');
  assert.notEqual(bad,valid);
  const duplicate=bad.slice(0,-1)+',"stages":[]}';
  for(const [source,diagnostic] of [[valid,null],[bad,'invalid stage timing literal'],[duplicate,'duplicate report key']]){
   writeFileSync(file,source);
   const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.ifError(result.error);assert.equal(result.status,diagnostic?1:0,result.stderr);
   if(diagnostic){assert.equal(result.stdout,'');assert.ok(result.stderr.includes(diagnostic),result.stderr);}
   else assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  }
 }
});


test('CLI prioritizes decoded duplicate keys over header and stage timing literals',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-header-timing-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 for(const key of ['schemaVersion','exitCode'])for(const reverse of [false,true])for(const duplicate of [false,true]){
  const r=record();r.stages[0].durationMs=123456789;
  const rest=Object.fromEntries(Object.entries(r).filter(([name])=>name!==key&&name!=='stages'));
  const header=JSON.stringify(key)+':'+(key==='schemaVersion'?'1e0':'0e0');
  const stage='"stages":'+JSON.stringify(r.stages).replace('"durationMs":123456789','"durationMs":1e0');
  assert.ok(stage.includes('"durationMs":1e0'));
  const fields=reverse?[stage,header]:[header,stage];
  if(duplicate)fields.push('"diagnostics":{"x":1,"\\u0078":2}');
  const source=JSON.stringify(rest).slice(0,-1)+','+fields.join(',')+'}';
  writeFileSync(file,source);
  const refused=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.ok(refused.stderr.includes(duplicate?'duplicate report key':'invalid report header literal'),refused.stderr);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  const valid=JSON.stringify(r);
  writeFileSync(file,valid);
  const accepted=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(accepted.error);assert.equal(accepted.status,0,accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});


test('CLI keeps numeric diagnostics scoped and refuses earlier nested duplicates',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-early-duplicate-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const invoke=()=>spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const r=record();r.stages[0].durationMs=123456789;
 // The same names in different diagnostic objects are not duplicates or evidence fields.
 const diagnostics='{"schemaVersion":1.0,"exitCode":1e-999,"items":[{"durationMs":-0,"timeoutMs":1e999},{"durationMs":1.0,"timeoutMs":-0}]}';
 const valid='{"diagnostic":'+diagnostics+','+JSON.stringify(r).slice(1);
 const invalid=[
  [valid.replace('"schemaVersion":1,','"schemaVersion":1e0,'),'invalid report header literal'],
  [valid.replace('"durationMs":123456789','"durationMs":1e0'),'invalid stage timing literal'],
 ];
 for(const [source,reason] of invalid){
  assert.notEqual(source,valid);
  for(const duplicate of [false,true]){
   const candidate=duplicate?source.replace('"durationMs":-0','"durationMs":-0,"duration\\u004ds":0'):source;
   assert.ok(!duplicate||candidate!==source);
   writeFileSync(file,candidate);
   const result=invoke();
   assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
   assert.equal(result.stdout,'');
   assert.ok(result.stderr.includes(duplicate?'duplicate report key':reason),result.stderr);
   assert.equal(readFileSync(file,'utf8'),candidate);
   assert.equal(readFileSync(side,'utf8'),'0\n');
  }
 }
 writeFileSync(file,valid);
 const accepted=invoke();
 assert.ifError(accepted.error);assert.equal(accepted.status,0,accepted.stderr);
 assert.deepEqual(JSON.parse(accepted.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 assert.equal(readFileSync(file,'utf8'),valid);
 assert.equal(readFileSync(side,'utf8'),'0\n');
});

test('CLI refuses process-exit sidecar read and close faults without publishing success',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-sidecar-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 const invoke=mode=>{
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const file='+JSON.stringify(file)+',side='+JSON.stringify(side)+',mode='+JSON.stringify(mode)+';',
   'const {openSync,readSync,closeSync}=fs;let report,watched;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===file)report=fd;if(path===side){if(report!==undefined)throw Error('report still open');watched=fd;process.stderr.write('sidecar opened\\n');}return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched&&(mode==='read'||mode==='both'))throw Error('sidecar read fault');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===report){report=undefined;process.stderr.write('report closed\\n');}if(fd===watched){watched=undefined;process.stderr.write('sidecar closed\\n');if(mode==='close'||mode==='both')throw Error('sidecar close fault');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  return spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 };
 const trace='report closed\nsidecar opened\nsidecar closed\n';
 for(const [mode,message] of [['read','sidecar read fault'],['close','sidecar close fault'],['both','sidecar read fault; evidence descriptor cleanup failed: sidecar close fault']]){
  const refusal=invoke(mode);assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),trace+'Saved lab report not accepted: '+message+'\n');
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const recovery=invoke('none');assert.ifError(recovery.error);assert.equal(recovery.status,0,recovery.stderr);
  assert.equal(recovery.stderr.replace(/\r\n/g,'\n'),trace);
  assert.deepEqual(JSON.parse(recovery.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});

test('CLI refuses sidecar lookup and open faults before acquiring its descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-sidecar-acquire-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 const invoke=mode=>{
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const file='+JSON.stringify(file)+',side='+JSON.stringify(side)+',mode='+JSON.stringify(mode)+';',
   'const {lstatSync,openSync,closeSync}=fs;let report,watched;',
   "fs.lstatSync=(path,...args)=>{if(path===side){if(report!==undefined)throw Error('report still open');process.stderr.write('sidecar lookup\\n');if(mode==='lookup')throw Error('sidecar lookup fault');}return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{if(path===side){process.stderr.write('sidecar open attempted\\n');if(mode==='open')throw Error('sidecar open fault');}const fd=openSync(path,...args);if(path===file)report=fd;if(path===side)watched=fd;return fd;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===report){report=undefined;process.stderr.write('report closed\\n');}if(fd===watched){watched=undefined;process.stderr.write('sidecar closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  return spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 };
 const trace='report closed\nsidecar lookup\n';
 for(const mode of ['lookup','open']){
  const refused=invoke(mode);assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr.replace(/\r\n/g,'\n'),trace+(mode==='open'?'sidecar open attempted\n':'')+'Saved lab report not accepted: sidecar '+mode+' fault\n');
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const retry=invoke('none');assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.equal(retry.stderr.replace(/\r\n/g,'\n'),trace+'sidecar open attempted\nsidecar lookup\nsidecar closed\n');
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});


test('CLI closes the exit sidecar on handle metadata faults before and after reading',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-sidecar-stat-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 const invoke=failAt=>{
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const side='+JSON.stringify(side)+',failAt='+failAt+';',
   'const {openSync,fstatSync,readSync,closeSync}=fs;let watched,count=0;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===side){watched=fd;process.stderr.write('opened\\n');}return fd;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched){process.stderr.write('stat '+(++count)+'\\n');if(count===failAt)throw Error('sidecar stat fault');}return fstatSync(fd,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)process.stderr.write('read\\n');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  return spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 };
 for(const failAt of [1,2]){
  const refused=invoke(failAt);assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  const trace=refused.stderr.replace(/\r\n/g,'\n');
  assert.match(trace,/^opened\nstat 1\n/);
  assert.equal(trace.includes('read\n'),failAt===2);
  assert.equal(trace.includes('stat 2\n'),failAt===2);
  assert.ok(trace.endsWith('closed\nSaved lab report not accepted: sidecar stat fault\n'),trace);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const retry=invoke(0);assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stderr.replace(/\r\n/g,'\n'),/^opened\nstat 1\n(?:read\n)+stat 2\nclosed\n$/);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});

test('CLI rejects actual metadata-only changes while reading either saved input and retries cleanly',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-touch-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const before=lstatSync(target,{bigint:true});
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+';',
   'const {openSync,readSync,closeSync,lstatSync,utimesSync}=fs;let watched,changed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;const old=lstatSync(target);utimesSync(target,old.atime,new Date(old.mtimeMs-10000));process.stderr.write('metadata changed\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'metadata changed\ndescriptor closed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  const after=lstatSync(target,{bigint:true});
  assert.equal(after.size,before.size);assert.notEqual(after.mtimeNs,before.mtimeNs);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX rejects identical-byte replacement of a saved input during reading',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-replace-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const backup=target+'.original',replacement=target+'.replacement';
  const before=lstatSync(target,{bigint:true});
  writeFileSync(replacement,readFileSync(target));
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+',backup='+JSON.stringify(backup)+',replacement='+JSON.stringify(replacement)+';',
   'const {openSync,readSync,closeSync,renameSync}=fs;let watched,changed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;renameSync(target,backup);renameSync(replacement,target);process.stderr.write('replaced\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr,'replaced\nclosed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  assert.notEqual(lstatSync(target,{bigint:true}).ino,before.ino);
  assert.equal(lstatSync(backup,{bigint:true}).ino,before.ino);
  assert.deepEqual(readFileSync(target),readFileSync(backup));
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('CLI rejects actual growth past the evidence byte budget during either read and retries',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-growth-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const [target,limit] of [[file,16384],[side,32]]){
  const original=readFileSync(target);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+',limit='+limit+';',
   'const {openSync,readSync,closeSync,appendFileSync}=fs;let watched,changed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;appendFileSync(target,Buffer.alloc(limit+1,32));process.stderr.write('grew\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'grew\nclosed\nSaved lab report not accepted: evidence file exceeds '+limit+' bytes\n');
  assert.deepEqual(readFileSync(target),Buffer.concat([original,Buffer.alloc(limit+1,32)]));
  writeFileSync(target,original);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});


test('CLI refuses actual truncation of either saved input during reading and recovers',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-shrink-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const original=readFileSync(target);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+';',
   'const {openSync,readSync,closeSync,truncateSync}=fs;let watched,changed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,buffer,offset,length,position)=>{const count=readSync(fd,buffer,offset,fd===watched?Math.min(length,1):length,position);if(fd===watched&&count>0&&!changed){changed=true;truncateSync(target,1);process.stderr.write('truncated\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'truncated\nclosed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  assert.deepEqual(readFileSync(target),original.subarray(0,1));
  writeFileSync(target,original);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});

test('CLI refuses same-size content changes to either saved input during reading',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-overwrite-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const original=readFileSync(target);
  const changed=Buffer.from(original);changed[0]=32;
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+',changed=Buffer.from('+JSON.stringify([...changed])+');',
   'const {openSync,readSync,closeSync,writeFileSync}=fs;let watched,mutated=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target&&!mutated)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!mutated){mutated=true;writeFileSync(target,changed,{flag:'r+'});process.stderr.write('overwritten\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'overwritten\nclosed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  assert.deepEqual(readFileSync(target),changed);
  assert.equal(lstatSync(target).size,original.length);
  writeFileSync(target,original);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});

test('CLI refuses disappearance of either evidence path after the descriptor read and recovers',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-unlinked-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const original=readFileSync(target);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+';',
   'const {openSync,readSync,closeSync,unlinkSync}=fs;let watched,removed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target&&!removed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count===0&&!removed){unlinkSync(target);removed=true;process.stderr.write('unlinked\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.match(refusal.stderr.replace(/\r\n/g,'\n'),/^unlinked\nclosed\nSaved lab report not accepted: ENOENT:/);
  assert.equal(existsSync(target),false);
  const other=target===file?side:file;
  assert.equal(readFileSync(other,'utf8'),target===file?status:valid);
  writeFileSync(target,original);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});


test('POSIX refuses a new hard link to either input during reading and retries after removal',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-link-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const alias=target+'.alias',original=readFileSync(target);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+',alias='+JSON.stringify(alias)+';',
   'const {openSync,readSync,closeSync,linkSync}=fs;let watched,linked=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!linked){linked=true;linkSync(target,alias);process.stderr.write('linked\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr,'linked\nclosed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  assert.equal(lstatSync(target).nlink,2);
  assert.equal(lstatSync(alias).ino,lstatSync(target).ino);
  assert.deepEqual(readFileSync(target),original);assert.deepEqual(readFileSync(alias),original);
  rmSync(alias);
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
 }
});


test('POSIX refuses actual permission changes during either evidence read and recovers',{skip:process.platform==='win32'},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-input-chmod-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const valid=JSON.stringify(record()),status='0\n';
 writeFileSync(file,valid);writeFileSync(side,status);
 for(const target of [file,side]){
  const before=lstatSync(target,{bigint:true});
  writeFileSync(hook,[
   "const fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');",
   'const target='+JSON.stringify(target)+';',
   'const {openSync,readSync,closeSync,lstatSync,chmodSync}=fs;let watched,changed=false;',
   "fs.openSync=(path,...args)=>{const fd=openSync(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;const old=lstatSync(target);chmodSync(target,(old.mode&0o777)^0o100);process.stderr.write('metadata changed\\n');}return count;};",
   "fs.closeSync=fd=>{const result=closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('descriptor closed\\n');}return result;};",
   'syncBuiltinESMExports();',
  ].join('\n'));
  const refusal=spawnSync(process.execPath,['--require',hook,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(refusal.error);assert.equal(refusal.status,1,refusal.stderr);
  assert.equal(refusal.stdout,'');
  assert.equal(refusal.stderr.replace(/\r\n/g,'\n'),'metadata changed\ndescriptor closed\nSaved lab report not accepted: evidence file changed or was incompletely read\n');
  const after=lstatSync(target,{bigint:true});
  assert.equal(after.size,before.size);assert.equal(after.mtimeNs,before.mtimeNs);assert.notEqual(after.mode,before.mode);
  assert.equal(readFileSync(file,'utf8'),valid);assert.equal(readFileSync(side,'utf8'),status);
  (await import('node:fs')).chmodSync(target,Number(before.mode&0o777n));
  const retry=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('POSIX refuses identical-byte trusted pin replacement before accessing evidence',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-replacement-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(pinFile,pinBytes);writeFileSync(file,source);writeFileSync(side,'0\n');
 const prior=lstatSync(pinFile,{bigint:true});
 writeFileSync(hook,[
  "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
  'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
  "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
  "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
  "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin)watched=fd;return fd;};",
  "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.renameSync(pin,pin+'.original');fs.copyFileSync(pin+'.original',pin);process.stderr.write('pin replaced\\n');}return count;};",
  "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const result=invoke('--require',hook);
 assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
 assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin replaced\npin closed\nSaved lab report not accepted: invalid trusted Node pin: evidence file changed or was incompletely read\n');
 assert.notEqual(lstatSync(pinFile,{bigint:true}).ino,prior.ino);
 assert.equal(lstatSync(pinFile+'.original',{bigint:true}).ino,prior.ino);
 assert.equal(readFileSync(pinFile,'utf8'),pinBytes);assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
});


test('CLI refuses real trusted pin growth and truncation before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-size-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const grow of [true,false]){
  writeFileSync(pinFile,pinBytes);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+',grow='+grow+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;if(grow)fs.appendFileSync(pin,' '.repeat(129));else fs.truncateSync(pin,1);process.stderr.write('pin resized\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason=grow?'evidence file exceeds 128 bytes':'evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin resized\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(readFileSync(pinFile,'utf8'),grow?pinBytes+' '.repeat(129):pinBytes.slice(0,1));
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  writeFileSync(pinFile,pinBytes);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('CLI refuses same-size trusted pin content changes before evidence access',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-content-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  const replacement=pinBytes.replace(/^[0-9]/,digit=>digit==='9'?'8':'9');
  assert.notEqual(replacement,pinBytes);
  assert.equal(Buffer.byteLength(replacement),Buffer.byteLength(pinBytes));
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+',replacement='+JSON.stringify(replacement)+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.writeFileSync(pin,replacement);process.stderr.write('pin overwritten\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin overwritten\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(readFileSync(pinFile,'utf8'),replacement);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  writeFileSync(pinFile,pinBytes);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses a hard link created to the trusted pin during read',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-hardlink-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.linkSync(pin,pin+'.alias');process.stderr.write('pin linked\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin linked\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,2n);
  assert.equal(lstatSync(pinFile+'.alias',{bigint:true}).ino,lstatSync(pinFile,{bigint:true}).ino);
  assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile+'.alias');
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses permission changes to the trusted pin during read',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-hardlink-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  const modeBefore=lstatSync(pinFile).mode&0o777;
  const modeAfter=modeBefore^0o100;
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.chmodSync(pin,(fs.statSync(pin).mode&0o777)^0o100);process.stderr.write('pin chmod\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin chmod\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).mode&0o777,modeAfter);
  assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  // Restore permissions through the built-in fs module before retry.
  const restore=spawnSync(process.execPath,['-e','require("node:fs").chmodSync(process.argv[1],Number(process.argv[2]))',pinFile,String(modeBefore)],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses symlink substitution of the trusted pin during read',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-symlink-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.renameSync(pin,pin+'.original');fs.symlinkSync(pin+'.original',pin);process.stderr.write('pin symlinked\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin symlinked\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).isSymbolicLink(),true);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);
  assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile);
  const restore=spawnSync(process.execPath,['-e','require("node:fs").renameSync(process.argv[1],process.argv[2])',pinFile+'.original',pinFile],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses FIFO substitution of the trusted pin during read',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-fifo-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.renameSync(pin,pin+'.original');require('node:child_process').execFileSync('mkfifo',[pin]);process.stderr.write('pin became FIFO\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin became FIFO\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).isFIFO(),true);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile);
  const restore=spawnSync(process.execPath,['-e','require("node:fs").renameSync(process.argv[1],process.argv[2])',pinFile+'.original',pinFile],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses directory substitution of the trusted pin during read',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-directory-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);const fd=openSync(path,...args);if(path===pin&&!changed)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const count=readSync(fd,...args);if(fd===watched&&count>0&&!changed){changed=true;fs.renameSync(pin,pin+'.original');fs.mkdirSync(pin);process.stderr.write('pin became directory\\n');}return count;};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed or was incompletely read';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin became directory\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).isDirectory(),true);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile,{recursive:true});
  const restore=spawnSync(process.execPath,['-e','require("node:fs").renameSync(process.argv[1],process.argv[2])',pinFile+'.original',pinFile],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses directory substitution of the trusted pin at open before reading',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-directory-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);if(path===pin&&!changed){changed=true;fs.renameSync(pin,pin+'.original');fs.mkdirSync(pin);watched=openSync(path,...args);if(!fs.fstatSync(watched).isDirectory())throw Error('expected directory');process.stderr.write('pin opened directory\\n');return watched;}return openSync(path,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)throw Error('unexpected directory read');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed before reading';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin opened directory\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).isDirectory(),true);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile,{recursive:true});
  const restore=spawnSync(process.execPath,['-e','require("node:fs").renameSync(process.argv[1],process.argv[2])',pinFile+'.original',pinFile],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses FIFO substitution of the trusted pin at open before reading',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-fifo-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);if(path===pin&&!changed){changed=true;fs.renameSync(pin,pin+'.original');const made=require('node:child_process').spawnSync('mkfifo',[pin]);if(made.status!==0)throw Error('mkfifo failed');if(!(args[0]&fs.constants.O_NONBLOCK))throw Error('missing nonblocking open');watched=openSync(path,...args);if(!fs.fstatSync(watched).isFIFO())throw Error('expected FIFO');process.stderr.write('pin opened FIFO\\n');return watched;}return openSync(path,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)throw Error('unexpected FIFO read');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed before reading';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin opened FIFO\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile).isFIFO(),true);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile,{recursive:true});
  const restore=spawnSync(process.execPath,['-e','require("node:fs").renameSync(process.argv[1],process.argv[2])',pinFile+'.original',pinFile],{encoding:'utf8'});
  assert.ifError(restore.error);assert.equal(restore.status,0,restore.stderr);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});


test('POSIX refuses a hard link created to the trusted pin at open before reading',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-hardlink-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);if(path===pin&&!changed){changed=true;fs.linkSync(pin,pin+'.alias');watched=openSync(path,...args);const opened=fs.fstatSync(watched,{bigint:true});if(!opened.isFile()||opened.nlink!==2n)throw Error('expected linked regular file');process.stderr.write('pin opened with two links\\n');return watched;}return openSync(path,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)throw Error('unexpected linked pin read');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed before reading';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin opened with two links\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,2n);assert.equal(lstatSync(pinFile,{bigint:true}).ino,lstatSync(pinFile+'.alias',{bigint:true}).ino);
  assert.equal(readFileSync(pinFile+'.alias','utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile+'.alias');assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('POSIX refuses an identical-byte replacement of the trusted pin at open before reading',{skip:process.platform==='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-replace-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 {
  writeFileSync(pinFile,pinBytes);
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
   'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+';let watched,changed=false;',
   "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
   "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
   "fs.openSync=(path,...args)=>{guard(path);if(path===pin&&!changed){changed=true;const original=lstatSync(pin,{bigint:true});fs.renameSync(pin,pin+'.original');fs.copyFileSync(pin+'.original',pin);watched=openSync(path,...args);const opened=fs.fstatSync(watched,{bigint:true});if(!opened.isFile()||opened.ino===original.ino||opened.size!==original.size||opened.nlink!==1n)throw Error('expected distinct identical-size file');process.stderr.write('replacement pin opened\\n');return watched;}return openSync(path,...args);};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)throw Error('unexpected replacement pin read');return readSync(fd,...args);};",
   "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  const reason='evidence file changed before reading';
  assert.equal(result.stderr.replace(/\r\n/g,'\n'),'replacement pin opened\npin closed\nSaved lab report not accepted: invalid trusted Node pin: '+reason+'\n');
  assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);assert.notEqual(lstatSync(pinFile,{bigint:true}).ino,lstatSync(pinFile+'.original',{bigint:true}).ino);
  assert.equal(readFileSync(pinFile+'.original','utf8'),pinBytes);assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
  assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
  rmSync(pinFile);writeFileSync(pinFile,pinBytes);rmSync(pinFile+'.original');assert.equal(lstatSync(pinFile,{bigint:true}).nlink,1n);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 }
});

test('POSIX refuses in-place trusted pin metadata changes before the first read',{skip:process.platform==='win32'},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-pin-metadata-open-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const tools=join(dir,'tools');mkdirSync(tools);
 const isolated=join(tools,'check-saved-lab-report.mjs');writeFileSync(isolated,readFileSync(cli));
 const pinFile=join(dir,'.node-version'),file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 const pinBytes=pin.slice(1)+'\n',source=JSON.stringify(record())+'\n';
 writeFileSync(file,source);writeFileSync(side,'0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,isolated,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const kind of ['mode','size','same-size-content','mtime']){
  await t.test(kind,()=>{
   writeFileSync(pinFile,pinBytes);
   const before=lstatSync(pinFile,{bigint:true});
   writeFileSync(hook,[
    "const fs=require('node:fs'),{openSync,lstatSync,readSync,closeSync}=fs;",
    'const pin='+JSON.stringify(pinFile)+',targets='+JSON.stringify([file,side])+',kind='+JSON.stringify(kind)+';let watched,mutating=false;',
    "const guard=path=>{if(targets.includes(path))throw Error('unexpected evidence access');};",
    "fs.lstatSync=(path,...args)=>{guard(path);return lstatSync(path,...args);};",
    "fs.openSync=(path,...args)=>{guard(path);if(path!==pin||mutating)return openSync(path,...args);mutating=true;const original=lstatSync(pin,{bigint:true});if(kind==='mode')fs.chmodSync(pin,Number(original.mode&0o777n)^0o100);else if(kind==='size')fs.appendFileSync(pin,' ');else if(kind==='same-size-content'){const bytes=fs.readFileSync(pin);bytes[0]^=1;fs.writeFileSync(pin,bytes);fs.utimesSync(pin,1,1);}else fs.utimesSync(pin,1,1);mutating=false;watched=openSync(path,...args);const actual=fs.fstatSync(watched,{bigint:true});if(!actual.isFile()||actual.ino!==original.ino||actual.dev!==original.dev||actual.nlink!==original.nlink)throw Error('expected in-place mutation');process.stderr.write('pin mutated at open\\n');return watched;};",
    "fs.readSync=(fd,...args)=>{if(fd===watched)throw Error('unexpected mutated pin read');return readSync(fd,...args);};",
    "fs.closeSync=fd=>{closeSync(fd);if(fd===watched){watched=undefined;process.stderr.write('pin closed\\n');}};",
    "require('node:module').syncBuiltinESMExports();",
   ].join('\n'));
   const result=invoke('--require',hook);
   assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
   assert.equal(result.stderr.replace(/\r\n/g,'\n'),'pin mutated at open\npin closed\nSaved lab report not accepted: invalid trusted Node pin: evidence file changed before reading\n');
   const after=lstatSync(pinFile,{bigint:true});
   assert.equal(after.ino,before.ino);assert.equal(after.dev,before.dev);assert.equal(after.nlink,before.nlink);
   if(kind==='mode')assert.notEqual(after.mode,before.mode);
   if(kind==='size')assert.equal(after.size,before.size+1n);
   else assert.equal(after.size,before.size);
   if(kind==='same-size-content')assert.notEqual(readFileSync(pinFile,'utf8'),pinBytes);
   else if(kind!=='size')assert.equal(readFileSync(pinFile,'utf8'),pinBytes);
   if(kind==='mtime')assert.notEqual(after.mtimeNs,before.mtimeNs);
   assert.equal(readFileSync(file,'utf8'),source);assert.equal(readFileSync(side,'utf8'),'0\n');
   rmSync(pinFile);writeFileSync(pinFile,pinBytes);
   const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
   assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  });
 }
});
