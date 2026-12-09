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

test('rejects contradictory successful-stage diagnostics while preserving optional diagnostics',()=>{
 for(let i=0;i<7;i++){
  const valid=record();
  for(const diagnostics of [{failureKind:'timeout'},{failureKind:null},{durationMs:-1},{durationMs:0.5},{durationMs:'1'},{durationMs:Infinity},{timeoutMs:0},{timeoutMs:1},{timeoutMs:null}]){
   const r=record();Object.assign(r.stages[i],diagnostics);
   assert.throws(()=>checkReport(r,pin),/inconsistent passed-stage diagnostics/);
  }
  valid.stages[i].durationMs=0;
  assert.equal(checkReport(valid,pin).passedStages,7);
 }
});


test('CLI refuses a regular file substituted after pathname inspection',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-swap-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'), replacement=join(dir,'replacement.json');
 const preload=join(dir,'swap.cjs');
 const valid=JSON.stringify(record())+'\n';
 const original=' '.repeat(Buffer.byteLength(valid));
 writeFileSync(file,original);
 writeFileSync(replacement,valid);
 utimesSync(file,100000,100000);
 utimesSync(replacement,200000,200000);
 writeFileSync(preload,[
  "const fs=require('node:fs');",
  "const {syncBuiltinESMExports}=require('node:module');",
  "const original=fs.lstatSync;",
  "fs.lstatSync=function(path,...args){",
  " const stat=original.call(this,path,...args);",
  " if(path===process.env.EVIDENCE_SWAP_PATH){",
  "  fs.renameSync(path,path+'.old');",
  "  fs.renameSync(process.env.EVIDENCE_SWAP_REPLACEMENT,path);",
  " }",
  " return stat;",
  "};",
  "syncBuiltinESMExports();"
 ].join('\n'));
 const result=spawnSync(process.execPath,['--require',preload,cli,file],{
  encoding:'utf8',windowsHide:true,timeout:5000,
  env:{...process.env,EVIDENCE_SWAP_PATH:file,EVIDENCE_SWAP_REPLACEMENT:replacement}
 });
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/evidence file changed before open/);
 assert.equal(readFileSync(file,'utf8'),valid);
 assert.equal(readFileSync(file+'.old','utf8'),original);
});

test('CLI refuses evidence observably modified while reading the opened descriptor',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-read-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),preload=join(dir,'mutate.cjs');
 const valid=JSON.stringify({...record(),diagnostics:{note:'a'}})+'\n';
 writeFileSync(preload,[
  "const fs=require('node:fs');",
  "const {syncBuiltinESMExports}=require('node:module');",
  "const open=fs.openSync,read=fs.readSync;",
  "let target=-1,changed=false;",
  "fs.openSync=function(path,...args){const fd=open.call(this,path,...args);if(target===-1&&path===process.env.EVIDENCE_PATH)target=fd;return fd;};",
  "fs.readSync=function(fd,...args){",
  " const n=read.call(this,fd,...args);",
  " if(fd===target&&n>0&&!changed){",
  "  changed=true;const path=process.env.EVIDENCE_PATH;",
  "  if(process.env.MUTATION==='truncate')fs.truncateSync(path,fs.statSync(path).size-1);",
  "  if(process.env.MUTATION==='append')fs.appendFileSync(path,' ');",
  "  if(process.env.MUTATION==='rewrite'){fs.writeFileSync(path,fs.readFileSync(path,'utf8').replace('\\\"note\\\":\\\"a\\\"','\\\"note\\\":\\\"b\\\"'));fs.utimesSync(path,100000,100000);}",
  " }return n;",
  "};syncBuiltinESMExports();"
 ].join('\n'));
 for(const [mutation,expected] of [['none',valid],['truncate',valid.slice(0,-1)],['append',valid+' '],['rewrite',valid.replace('"note":"a"','"note":"b"')]]){
  writeFileSync(file,valid);
  const result=spawnSync(process.execPath,['--require',preload,cli,file],{
   encoding:'utf8',windowsHide:true,timeout:5000,
   env:{...process.env,EVIDENCE_PATH:file,MUTATION:mutation}
  });
  assert.equal(result.status,mutation==='none'?0:1,mutation+': '+result.stderr);
  if(mutation!=='none'){
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/evidence file changed during read/);
  }else assert.equal(JSON.parse(result.stdout).passedStages,7);
  assert.equal(readFileSync(file,'utf8'),expected);
 }
});

test('CLI refuses same-size evidence changes between inspection and open',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-preopen-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),preload=join(dir,'preopen.cjs');
 const valid=JSON.stringify({...record(),diagnostics:{note:'a'}})+'\n';
 const replacement=valid.replace('"note":"a"','"note":"b"');
 assert.notEqual(replacement,valid);
 assert.equal(Buffer.byteLength(replacement),Buffer.byteLength(valid));
 writeFileSync(preload,[
  "const fs=require('node:fs');",
  "const {syncBuiltinESMExports}=require('node:module');",
  "const open=fs.openSync;let changed=false;",
  "fs.openSync=function(path,...args){",
  " if(!changed&&path===process.env.EVIDENCE_PATH){",
  "  changed=true;",
  "  if(process.env.MUTATION==='rewrite')fs.writeFileSync(path,process.env.REPLACEMENT);",
  "  if(process.env.MUTATION!=='none')fs.utimesSync(path,200000,200000);",
  " }return open.call(this,path,...args);",
  "};syncBuiltinESMExports();"
 ].join('\n'));
 for(const mutation of ['none','rewrite','mtime-only']){
  writeFileSync(file,valid);utimesSync(file,100000,100000);
  const result=spawnSync(process.execPath,['--require',preload,cli,file],{
   encoding:'utf8',windowsHide:true,timeout:5000,
   env:{...process.env,EVIDENCE_PATH:file,MUTATION:mutation,REPLACEMENT:replacement}
  });
  assert.equal(readFileSync(file,'utf8'),mutation==='rewrite'?replacement:valid);
  assert.equal(result.status,mutation==='none'?0:1,mutation+': '+result.stderr);
  if(mutation==='none')assert.equal(JSON.parse(result.stdout).passedStages,7);
  else{
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/evidence file changed before open/);
  }
 }
});


test('CLI assembles short reads and rejects premature EOF for either evidence file',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-short-read-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\r\n');
 writeFileSync(file,report);writeFileSync(side,status);
 for(const target of [file,side]){
  for(const premature of [false,true]){
   writeFileSync(preload,[
    "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,close=fs.closeSync;let watched,calls=0;",
    "const target="+JSON.stringify(target)+",premature="+JSON.stringify(premature)+";",
    "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target&&watched===undefined)watched=fd;return fd;};",
    "fs.closeSync=(fd)=>{if(fd===watched)watched=null;return close(fd);};",
    "fs.readSync=(fd,buffer,offset,length,position)=>{if(fd!==watched)return read(fd,buffer,offset,length,position);calls++;if(premature&&calls>1)return 0;return read(fd,buffer,offset,Math.min(length,1),position);};",
    "process.on('exit',()=>{if(calls<2){process.stderr.write('short-read hook did not run twice');process.exitCode=99;}});",
    "require('node:module').syncBuiltinESMExports();",
   ].join('\n'));
   const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.ifError(result.error);assert.equal(result.signal,null);
   assert.equal(result.status,premature?1:0,result.stderr);
   if(premature){
    assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
   }else{
    assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   }
   assert.deepEqual(readFileSync(file),report);
   assert.deepEqual(readFileSync(side),status);
  }
 }
});


test('CLI checks final pathname metadata after reading either evidence file',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-final-path-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),replacement=join(dir,'replacement'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\r\n');
 writeFileSync(file,report);writeFileSync(side,status);
 for(const target of [file,side]){
  const bytes=target===file?report:status;
  writeFileSync(replacement,Buffer.alloc(bytes.length,120));
  utimesSync(replacement,1000000000,1000000000);
  for(const mode of ['control','swap','missing','directory','metadata']){
   writeFileSync(preload,[
    "const fs=require('node:fs'),open=fs.openSync,read=fs.readSync,lstat=fs.lstatSync,close=fs.closeSync;",
    "const target="+JSON.stringify(target)+",replacement="+JSON.stringify(replacement)+",dir="+JSON.stringify(dir)+",mode="+JSON.stringify(mode)+";",
    "let watched,readAny=false,checks=0,closed=0;",
    "fs.openSync=(path,...args)=>{if(path===target){const flags=process.platform==='win32'?'r':fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;if(args[0]!==flags)throw Error('unexpected evidence open flags');}const fd=open(path,...args);if(path===target&&watched===undefined)watched=fd;return fd;};",
    "fs.readSync=(fd,...args)=>{const n=read(fd,...args);if(fd===watched&&n>0)readAny=true;return n;};",
    "fs.lstatSync=(path,...args)=>{if(path===target&&readAny){checks++;if(mode==='swap')return lstat(replacement,...args);if(mode==='directory')return lstat(dir,...args);if(mode==='missing')return lstat(replacement+'.missing',...args);if(mode==='metadata'){const s=lstat(path,...args);s.mtimeMs+=10000;return s;}}return lstat(path,...args);};",
    "fs.closeSync=fd=>{if(fd===watched)closed++;return close(fd);};",
    "process.on('exit',()=>{if(checks!==1||closed!==1){process.stderr.write('final pathname/close check not observed');process.exitCode=99;}});",
    "require('node:module').syncBuiltinESMExports();",
   ].join('\n'));
   const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
   assert.ifError(result.error);assert.equal(result.signal,null);
   assert.equal(result.status,mode==='control'?0:1,mode+': '+result.stderr);
   if(mode==='control')assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
   else{assert.equal(result.stdout,'');assert.match(result.stderr,mode==='missing'?/ENOENT/:/evidence pathname changed during read/);}
   assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
   assert.deepEqual(readFileSync(replacement),Buffer.alloc(bytes.length,120));
  }
 }
});
