import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdtempSync,readFileSync,readlinkSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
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
