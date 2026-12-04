import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readlinkSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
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

test('CLI rejects nested duplicate keys but permits repeated names in separate objects',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-key-scope-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const valid=JSON.stringify(record());
 const cases=[
  [String.raw`{"\u0000":1,"\u0000":2}`,false],
  [String.raw`{"\ud800":1,"\uD800":2}`,false],
  [String.raw`{"__proto__":1,"\u005f_proto__":2}`,false],
  [String.raw`{"":1,"":2}`,false],
  [String.raw`{"\u0000":1,"":2,"\ud800":3,"\udc00":4,"__proto__":5,"constructor":6}`,true],
  ['{"note":"first","n\\u006fte":"second"}',false],
  [String.raw`{"😀":1,"\ud83d\ude00":2}`,false],
  [String.raw`{"a\\b":1,"a\u005cb":2}`,false],
  [String.raw`{"a\"b":1,"a\u0022b":2}`,false],
  [String.raw`{"é":1,"e\u0301":2}`,true],
  [String.raw`{"text":"} { \"note\": 2", "note":1}`,true],
  ['{"rows":[{"note":1,"note":2}]}',false],
  ['{"note":1,"rows":[{"note":2},{"note":3}],"text":"{\\"note\\":4}"}',true],
 ];
 writeFileSync(side,'0\n');
 for(const [diagnostics,pass] of cases){
  const source=valid.slice(0,-1)+',"diagnostics":'+diagnostics+'}';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass){
   assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  }else{
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/duplicate report key/);
  }
  assert.deepEqual(readFileSync(file),Buffer.from(source));
  assert.deepEqual(readFileSync(side),Buffer.from('0\n'));
 }
});

test('CLI refuses symbolic links to otherwise valid evidence files',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-links-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const reportLink=join(dir,'report-link.json'),sideLink=join(dir,'side-link.txt');
 const source=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\r\n');
 writeFileSync(file,source); writeFileSync(side,status);
 try{
  symlinkSync(file,reportLink,'file');
  symlinkSync(side,sideLink,'file');
 }catch(error){
  if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code)){
   t.skip('Windows runner cannot create file symlinks'); return;
  }
  throw error;
 }
 const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',windowsHide:true,timeout:5000});
 const control=invoke(file,side);
 assert.ifError(control.error);
 assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 const reportTarget=readlinkSync(reportLink),sideTarget=readlinkSync(sideLink);
 for(const [args,limit] of [[[reportLink,side],16384],[[file,sideLink],32]]){
  const refused=invoke(...args);
  assert.ifError(refused.error);
  assert.equal(refused.signal,null);
  assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.ok(refused.stderr.includes('regular evidence file within '+limit+' bytes'),refused.stderr);
  assert.deepEqual(readFileSync(file),source);
  assert.deepEqual(readFileSync(side),status);
  assert.equal(lstatSync(reportLink).isSymbolicLink(),true);
  assert.equal(lstatSync(sideLink).isSymbolicLink(),true);
  assert.equal(readlinkSync(reportLink),reportTarget);
  assert.equal(readlinkSync(sideLink),sideTarget);
 }
});


test('Linux CLI refuses a valid symlink substituted exactly at open',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-link-race-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),replacement=join(dir,'replacement'),preload=join(dir,'hook.cjs');
 const report=JSON.stringify(record())+'\n',status='0\n';
 for(const target of [file,side]){
  writeFileSync(file,report);writeFileSync(side,status);
  const bytes=target===file?report:status;
  writeFileSync(replacement,bytes);
  const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync;",
   "const target="+JSON.stringify(target)+",replacement="+JSON.stringify(replacement)+";",
   "fs.openSync=(path,...args)=>{if(path===target){fs.renameSync(path,path+'.old');fs.symlinkSync(replacement,path,'file');}return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);
  assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.match(refused.stderr,/ELOOP/);
  assert.equal(lstatSync(target).isSymbolicLink(),true);
  assert.equal(readlinkSync(target),replacement);
  assert.equal(readFileSync(target+'.old','utf8'),bytes);
  assert.equal(readFileSync(replacement,'utf8'),bytes);
  rmSync(target);rmSync(target+'.old');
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


test('CLI refuses otherwise valid evidence if closing either descriptor fails',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const target of [file,side]){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync;let watched;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;throw Error('synthetic evidence close failure');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.match(refused.stderr,/Saved lab report not accepted: synthetic evidence close failure/);
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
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
 }
});

test('CLI closes evidence descriptors when post-read metadata checks throw',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-poststat-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
 assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
 for(const target of [file,side])for(const method of ['fstat','lstat']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,fstat=fs.fstatSync,lstat=fs.lstatSync,read=fs.readSync,close=fs.closeSync;let watched,eof=false;",
   "const target="+JSON.stringify(target)+", method="+JSON.stringify(method)+";",
   "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===target)watched=fd;return fd;};",
   "fs.readSync=(fd,...args)=>{const n=read(fd,...args);if(fd===watched&&n===0)eof=true;return n;};",
   "fs.fstatSync=(fd,...args)=>{if(fd===watched&&eof&&method==='fstat')throw Error('synthetic post-read fstat failure');return fstat(fd,...args);};",
   "fs.lstatSync=(path,...args)=>{if(path===target&&watched!==undefined&&eof&&method==='lstat')throw Error('synthetic post-read lstat failure');return lstat(path,...args);};",
   "fs.closeSync=(fd)=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('synthetic evidence descriptor closed\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');
  assert.equal(refused.stderr,'synthetic evidence descriptor closed\nSaved lab report not accepted: synthetic post-read '+method+' failure\n');
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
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
  assert.equal(refused.stderr,'synthetic evidence descriptor closed\nSaved lab report not accepted: evidence file exceeds '+limit+' bytes\n');
  const grown=Buffer.concat([original,Buffer.from(padding)]);
  assert.deepEqual(readFileSync(file),target===file?grown:report);
  assert.deepEqual(readFileSync(side),target===side?grown:status);
 }
});

test('CLI closes evidence descriptors on success and strict UTF-8 decoding failure',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-decode-close-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(preload,[
  "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync;const watched=new Map();",
  "const targets=new Map([["+JSON.stringify(file)+",'report'],["+JSON.stringify(side)+",'sidecar']]);",
  "fs.openSync=(path,...args)=>{const fd=open(path,...args);if(targets.has(path)){watched.set(fd,targets.get(path));process.stderr.write('opened '+targets.get(path)+'\\n');}return fd;};",
  "fs.closeSync=(fd)=>{const result=close(fd);if(watched.has(fd)){process.stderr.write('closed '+watched.get(fd)+'\\n');watched.delete(fd);}return result;};",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 for(const invalid of [null,file,side]){
  const bytes=original=>Buffer.concat([original,Buffer.from([0xff])]);
  const reportBytes=invalid===file?bytes(report):report,statusBytes=invalid===side?bytes(status):status;
  writeFileSync(file,reportBytes);writeFileSync(side,statusBytes);
  const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,invalid===null?0:1,result.stderr);
  const closed='opened report\nclosed report\n'+(invalid===file?'':'opened sidecar\nclosed sidecar\n');
  if(invalid===null){assert.equal(result.stderr,closed);assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});}
  else{assert.equal(result.stdout,'');assert.equal(result.stderr,closed+'Saved lab report not accepted: The encoded data was not valid for encoding utf-8\n');}
  assert.deepEqual(readFileSync(file),reportBytes);assert.deepEqual(readFileSync(side),statusBytes);
 }
});

test('CLI refuses failed evidence opens without opening subsequent evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-open-error-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 writeFileSync(file,report);writeFileSync(side,status);
 for(const fail of [null,'report','sidecar']){
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync;const watched=new Map();",
   "const targets=new Map([["+JSON.stringify(file)+",'report'],["+JSON.stringify(side)+",'sidecar']]),fail="+JSON.stringify(fail)+";",
   "const flags=process.platform==='win32'?'r':fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;",
   "fs.openSync=(path,...args)=>{const name=targets.get(path);if(name===undefined)return open(path,...args);if(args[0]!==flags)throw Error('unexpected evidence open flags: '+name);process.stderr.write('attempt '+name+'\\n');if(name===fail)throw Error('synthetic evidence open failure');const fd=open(path,...args);watched.set(fd,name);process.stderr.write('opened '+name+'\\n');return fd;};",
   "fs.closeSync=fd=>{const result=close(fd);if(watched.has(fd)){process.stderr.write('closed '+watched.get(fd)+'\\n');watched.delete(fd);}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,fail===null?0:1,result.stderr);
  const reportTrace='attempt report\nopened report\nclosed report\n';
  const refusal='Saved lab report not accepted: synthetic evidence open failure\n';
  if(fail===null){assert.equal(result.stderr,reportTrace+'attempt sidecar\nopened sidecar\nclosed sidecar\n');assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});}
  else{assert.equal(result.stdout,'');assert.equal(result.stderr,(fail==='report'?'attempt report\n':reportTrace+'attempt sidecar\n')+refusal);}
  assert.deepEqual(readFileSync(file),report);assert.deepEqual(readFileSync(side),status);
 }
});


test('Linux CLI refuses a FIFO substituted at open without waiting for a writer',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-evidence-fifo-race-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,killSignal:'SIGKILL'});
 for(const [target,original] of [[file,report],[side,status]]){
  writeFileSync(file,report);writeFileSync(side,status);
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.deepEqual(JSON.parse(control.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync,close=fs.closeSync,read=fs.readSync,exec=require('node:child_process').execFileSync;let watched;",
   "const target="+JSON.stringify(target)+";",
   "fs.openSync=(path,...args)=>{if(path!==target)return open(path,...args);fs.renameSync(path,path+'.old');exec('mkfifo',[path]);const fd=open(path,...args);watched=fd;process.stderr.write('opened fifo\\n');return fd;};",
   "fs.readSync=(fd,...args)=>{if(fd===watched)process.stderr.write('read fifo\\n');return read(fd,...args);};",
   "fs.closeSync=fd=>{const result=close(fd);if(fd===watched){watched=undefined;process.stderr.write('closed fifo\\n');}return result;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const refused=invoke('--require',preload);
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(refused.stdout,'');assert.equal(refused.stderr,'opened fifo\nclosed fifo\nSaved lab report not accepted: evidence file changed\n');
  assert.equal(lstatSync(target).isFIFO(),true);
  assert.deepEqual(readFileSync(target+'.old'),original);
  assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  rmSync(target);rmSync(target+'.old');
 }
});

test('Linux CLI refuses an existing FIFO before open',{skip:process.platform!=='linux'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-preexisting-fifo-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs'),trace=join(dir,'open.trace');
 const report=Buffer.from(JSON.stringify(record())+'\n'),status=Buffer.from('0\n');
 for(const [target,other,otherBytes,limit] of [[file,side,status,16384],[side,file,report,32]]){
  writeFileSync(file,report);writeFileSync(side,status);writeFileSync(trace,'');
  writeFileSync(preload,[
   "const fs=require('node:fs'),open=fs.openSync;const target="+JSON.stringify(target)+",trace="+JSON.stringify(trace)+";",
   "fs.openSync=(path,...args)=>{if(path===target)fs.appendFileSync(trace,'open\\n');return open(path,...args);};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000,killSignal:'SIGKILL'});
  const control=invoke();assert.ifError(control.error);assert.equal(control.signal,null);assert.equal(control.status,0,control.stderr);
  assert.equal(JSON.parse(control.stdout).processExitVerified,true);assert.equal(readFileSync(trace,'utf8'),'open\n');
  writeFileSync(trace,'');rmSync(target);
  const created=spawnSync('mkfifo',[target],{encoding:'utf8',timeout:5000});
  assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
  const refused=invoke();
  assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
  assert.equal(readFileSync(trace,'utf8'),'','FIFO must not reach openSync, even if an error is suppressed');
  assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
  assert.equal(lstatSync(target).isFIFO(),true);assert.deepEqual(readFileSync(other),otherBytes);
  rmSync(target);rmSync(other);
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
  for(const kind of ['regular','missing','directory','direct-directory']){
   if(kind==='regular')writeFileSync(destination,original);
   const directory=kind==='direct-directory'?target:destination;
   if(kind==='directory'||kind==='direct-directory'){
    mkdirSync(directory);writeFileSync(join(directory,'sentinel'),original);
   }
   if(kind!=='direct-directory')symlinkSync(destination,target,kind==='directory'?'dir':'file');
   writeFileSync(trace,'');
   const refused=invoke();assert.ifError(refused.error);assert.equal(refused.signal,null);assert.equal(refused.status,1,refused.stderr);
   assert.equal(refused.stdout,'');assert.equal(refused.stderr,'Saved lab report not accepted: expected a regular evidence file within '+limit+' bytes\n');
   assert.equal(readFileSync(trace,'utf8'),'');
   if(kind==='direct-directory')assert.equal(lstatSync(target).isDirectory(),true);
   else {assert.equal(lstatSync(target).isSymbolicLink(),true);assert.equal(readlinkSync(target),destination);}
   if(kind==='regular')assert.deepEqual(readFileSync(destination),original);
   if(kind==='missing')assert.equal(existsSync(destination),false);
   if(kind==='directory'||kind==='direct-directory'){
    assert.equal(lstatSync(directory).isDirectory(),true);assert.deepEqual(readFileSync(join(directory,'sentinel')),original);
   }
   assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
   rmSync(target,{recursive:kind==='direct-directory'});if(kind==='regular'||kind==='directory')rmSync(destination,{recursive:kind==='directory'});
  }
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
   assert.equal(readFileSync(trace,'utf8'),'');assert.equal(lstatSync(target).isFile(),true);
   assert.deepEqual(readFileSync(target),oversized);
   assert.deepEqual(readFileSync(target===file?side:file),target===file?status:report);
  }
 }
});
