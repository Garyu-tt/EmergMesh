import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,renameSync,symlinkSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));
function fixture(t,objectFormat) {
 const root = mkdtempSync(join(tmpdir(),'emergmesh-verify-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),dir=join(root,'copy');
 mkdirSync(repo);mkdirSync(dir);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q',...(objectFormat?['--object-format='+objectFormat]:[]));git('config','user.name','Offline test');git('config','user.email','fixture@example.invalid');git('config','commit.gpgsign','false');git('config','core.autocrlf','false');
 writeFileSync(join(repo,'tracked.txt'),'synthetic\n');git('add','tracked.txt');git('commit','-qm','fixture');
 const commit=git('rev-parse','HEAD'),name='EmergMesh-'+commit+'.tar',archive=join(dir,name);
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+archive,commit);
 const bytes=readFileSync(archive),sha256=createHash('sha256').update(bytes).digest('hex');
 const m={version:1,mode:'offline-source-only',commit,archive:name,bytes:bytes.length,sha256};
 const manifest=join(dir,'manifest.json');
 const save=()=>writeFileSync(manifest,JSON.stringify(m));save();
 const run=(c=commit,h=sha256,{env=process.env,args=[]}={})=>spawnSync(process.execPath,[...args,script,dir,c,h],{cwd:root,env,encoding:'utf8',timeout:15000,windowsHide:true});
 const refuse=(r,pattern,status=1)=>{assert.ifError(r.error);assert.equal(r.status,status,r.stderr);assert.equal(r.stdout,'');assert.match(r.stderr,pattern);};
 return {dir,archive,bytes,m,manifest,save,run,refuse,commit,sha256};
}
test('verifies a copied candidate without extraction or modification',t=>{
 const f=fixture(t),before=readFileSync(f.manifest),r=f.run();
 assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(f.manifest),before);
});
test('verifies a full SHA-256 Git object ID without modifying the evidence',t=>{
 const f=fixture(t,'sha256'),before=readFileSync(f.manifest);
 assert.match(f.commit,/^[a-f0-9]{64}$/);
 const r=f.run();assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 assert.deepEqual(readFileSync(f.archive),f.bytes);
 assert.deepEqual(readFileSync(f.manifest),before);
});
test('refuses file symlinks and dangling symlinks without following or replacing them',{skip:process.platform==='win32'},t=>{
 const f=fixture(t);
 for(const path of [f.manifest,f.archive]){
  const before=readFileSync(path),target=path+'.target';
  renameSync(path,target);
  symlinkSync(target,path);
  f.refuse(f.run(),/expected regular file/);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.deepEqual(readFileSync(target),before);
  rmSync(path);symlinkSync(target+'.absent',path);
  f.refuse(f.run(),/expected regular file/);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(existsSync(target+'.absent'),false);
  assert.deepEqual(readFileSync(target),before);
  rmSync(path);renameSync(target,path);
  const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 }
});
test('refuses untrusted digest and abbreviated commit',t=>{
 const f=fixture(t);f.refuse(f.run(f.commit,'0'.repeat(64)),/manifest mismatch/);f.refuse(f.run('HEAD'),/Usage/,2);
});
test('refuses traversal, unsupported version and oversized manifest',t=>{
 const f=fixture(t);f.m.archive='../outside.tar';f.save();f.refuse(f.run(),/manifest mismatch/);
 f.m.archive='EmergMesh-'+f.commit+'.tar';f.m.version=2;f.save();f.refuse(f.run(),/manifest mismatch/);
 writeFileSync(f.manifest,' '.repeat(4097));f.refuse(f.run(),/manifest too large/);
});
test('refuses truncated and same-length modified tar',t=>{
 const f=fixture(t);writeFileSync(f.archive,f.bytes.subarray(0,-1));f.refuse(f.run(),/size mismatch/);
 const changed=Buffer.from(f.bytes);changed[changed.length-1]^=1;writeFileSync(f.archive,changed);f.refuse(f.run(),/digest mismatch/);
});
test('refuses a different embedded commit even with a matching digest',t=>{
 const f=fixture(t),other='0'.repeat(f.commit.length);
 const name='EmergMesh-'+other+'.tar';writeFileSync(join(f.dir,name),f.bytes);f.m.commit=other;f.m.archive=name;f.save();
 f.refuse(f.run(other),/embedded commit mismatch/);
});

test('refuses missing and non-regular manifest and archive without modifying the copy',t=>{
 const f=fixture(t);
 rmSync(f.manifest);f.refuse(f.run(),/ENOENT/);
 mkdirSync(f.manifest);f.refuse(f.run(),/expected regular file/);
 rmSync(f.manifest,{recursive:true});f.save();
 const manifest=readFileSync(f.manifest);
 rmSync(f.archive);f.refuse(f.run(),/ENOENT/);
 mkdirSync(f.archive);f.refuse(f.run(),/expected regular file/);
 assert.deepEqual(readFileSync(f.manifest),manifest);
 rmSync(f.archive,{recursive:true});writeFileSync(f.archive,f.bytes);
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
});
test('enforces the UTF-8 and exact manifest size boundary',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 assert.ok(original.length<4096);
 writeFileSync(f.manifest,Buffer.concat([original,Buffer.alloc(4096-original.length,32)]));
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 writeFileSync(f.manifest,Buffer.concat([original,Buffer.alloc(4097-original.length,32)]));
 f.refuse(f.run(),/manifest too large/);
 writeFileSync(f.manifest,Buffer.concat([original,Buffer.from([0xff])]));
 f.refuse(f.run(),/encoded data|encoding|UTF-8/i);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
});

// Exercise the actual synchronous Git invocation, using a shorter test-only budget.
test('forcibly stops a stalled embedded-commit probe on Linux',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t),bin=join(f.dir,'bin');mkdirSync(bin);
 const started=join(bin,'started'),terminated=join(bin,'term');
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nconst {writeFileSync}=require('node:fs');\nprocess.on('SIGTERM',()=>writeFileSync(${JSON.stringify(terminated)},''));\nwriteFileSync(${JSON.stringify(started)},'');\nsetTimeout(()=>{},2500);\n`,{mode:0o700});
 const preload=join(bin,'short-timeout.mjs');
 writeFileSync(preload,`import cp from 'node:child_process';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
const run=cp.execFileSync;
cp.execFileSync=(file,args,options)=>{
 assert.equal(file,'git');assert.deepEqual(args,['get-tar-commit-id']);
 assert.equal(options.timeout,30000);
 return run(file,args,{...options,timeout:1000});
};
syncBuiltinESMExports();
`);
 const before=readFileSync(f.manifest);
 f.refuse(f.run(undefined,undefined,{env:{...process.env,PATH:bin},args:['--import',pathToFileURL(preload).href]}),/ETIMEDOUT/);
 assert.equal(existsSync(started),true);
 assert.equal(existsSync(terminated),false,'timed-out probe must not receive catchable SIGTERM');
 assert.deepEqual(readFileSync(f.archive),f.bytes);
 assert.deepEqual(readFileSync(f.manifest),before);
});

test('refuses duplicate manifest keys even when the last value matches trusted evidence',t=>{
 const f=fixture(t),original=readFileSync(f.manifest,'utf8');
 for(const prefix of [
  '"version":1,',
  '"commit":"'+ '0'.repeat(f.commit.length)+'",',
  '"\\u0076ersion":2,',
  '"archive":{"unexpected":"value"},',
  '"sha256":"'+f.sha256+'",'
 ]){
  // The effective JSON.parse projection is identical to the valid manifest.
  // Use a literal escaped property name for the third case.
  const candidate='{'+prefix+original.slice(1);
  assert.deepEqual(JSON.parse(candidate),f.m);
  writeFileSync(f.manifest,candidate);
  f.refuse(f.run(),/duplicate manifest key/);
 }
 assert.deepEqual(readFileSync(f.archive),f.bytes);
});
test('accepts unique escaped keys, reordered fields and ordinary JSON whitespace',t=>{
 const f=fixture(t);
 const reordered=JSON.stringify(Object.fromEntries(Object.entries(f.m).reverse()),null,2)
  .replace('"version"','"\\u0076ersion"');
 writeFileSync(f.manifest,reordered);
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
});

// Exercise the actual documented mkdir command, not a duplicate implementation.
test('documented extraction mkdir accepts literal paths and refuses reuse',t=>{
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const command=guide.match(/^    node -e "([^"\r\n]+)" -- \$destination\r?$/m);
 assert.ok(command,'documented mkdir command missing');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-extract-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const run=path=>spawnSync(process.execPath,['-e',command[1],'--',path],{encoding:'utf8',timeout:10000,windowsHide:true});
 const destination=join(root,"new [copy] O'Brien");
 const good=run(destination);assert.ifError(good.error);assert.equal(good.status,0,good.stderr);
 assert.ok(existsSync(destination));
 const sentinel=join(destination,'sentinel');writeFileSync(sentinel,'keep');
 const file=join(root,'file');writeFileSync(file,'keep file');
 const missing=join(root,'missing','child');
 for(const path of [destination,file,missing]){
  const bad=run(path);assert.ifError(bad.error);assert.equal(bad.status,1,bad.stderr);
 }
 assert.equal(readFileSync(sentinel,'utf8'),'keep');assert.equal(readFileSync(file,'utf8'),'keep file');
 assert.equal(existsSync(join(root,'missing')),false);
});

// Execute the exact PowerShell guide on Windows using a real synthetic Git tar.
test('documented Windows extraction handles literal paths and refuses reused destinations',{skip:process.platform!=='win32'},t=>{
 const f=fixture(t);
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/^    \$archive = Read-Host[^\r\n]*\r?\n(?:    [^\r\n]+\r?\n)*/m);
 assert.ok(block,'documented PowerShell block missing');
 const script="$ErrorActionPreference='Stop'\nfunction Read-Host([string]$Prompt) { if ($Prompt -eq 'Absolute verified archive path') { return $env:EM_TEST_ARCHIVE }; if ($Prompt -eq 'Absolute new extraction directory path') { return $env:EM_TEST_DESTINATION }; throw 'Unexpected prompt' }\n"+block[0].replace(/^    /gm,'');
 const encoded=Buffer.from(script,'utf16le').toString('base64');
 const archive=join(f.dir,"verified [copy] O'Brien.tar");renameSync(f.archive,archive);
 const destination=join(f.dir,"new [copy] O'Brien");
 const run=(path,inputArchive=archive)=>spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',encoded],{encoding:'utf8',timeout:30000,windowsHide:true,env:{...process.env,EM_TEST_ARCHIVE:inputArchive,EM_TEST_DESTINATION:path}});
 const good=run(destination);assert.ifError(good.error);assert.equal(good.status,0,good.stderr);
 assert.equal(readFileSync(join(destination,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 const existing=join(f.dir,'existing');mkdirSync(existing);
 const sentinel=join(existing,'sentinel');writeFileSync(sentinel,'keep');
 const file=join(f.dir,'file');writeFileSync(file,'keep file');
 for(const path of [destination,existing,file]){
  const bad=run(path);assert.ifError(bad.error);assert.notEqual(bad.status,0,bad.stderr);
 }
 assert.equal(readFileSync(sentinel,'utf8'),'keep');assert.equal(readFileSync(file,'utf8'),'keep file');
 assert.equal(existsSync(join(existing,'EmergMesh')),false);
 const fresh=join(f.dir,'fresh');
 const absent=run(fresh,join(f.dir,'missing.tar'));
 assert.ifError(absent.error);assert.notEqual(absent.status,0);
 assert.equal(existsSync(fresh),false);
 const corrupt=join(f.dir,'damaged.tar');
 writeFileSync(corrupt,'invalid archive');
 const failed=run(fresh,corrupt);
 assert.ifError(failed.error);assert.notEqual(failed.status,0);
 assert.equal(existsSync(fresh),true);
 const retry=run(fresh);
 assert.ifError(retry.error);assert.notEqual(retry.status,0);
 assert.equal(existsSync(join(fresh,'EmergMesh')),false);

});

test('requires complete stable manifest reads even when a valid prefix parses',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 const preload=join(f.dir,'manifest-read.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {writeFileSync,utimesSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const open=fs.open;
fs.open=async(path,...args)=>{
 const fd=await open(path,...args);
 if(path===process.env.EM_MANIFEST_PATH){
  const read=fd.read.bind(fd),mode=process.env.EM_READ_MODE,cut=Number(process.env.EM_READ_CUT);
  fd.read=async(buf,offset,length,position)=>{
   if(mode==='eof'&&position>=cut)return {bytesRead:0,buffer:buf};
   const result=await read(buf,offset,Math.min(length,mode==='eof'?cut-position:3),position);
   if(mode==='change'&&position===0){
    writeFileSync(path,Buffer.from(process.env.EM_REPLACEMENT,'base64'));
    utimesSync(path,1,1);
   }
   return result;
  };
 }
 return fd;
};
syncBuiltinESMExports();
`);
 const run=(mode,replacement=original)=>f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_MANIFEST_PATH:f.manifest,EM_READ_MODE:mode,EM_READ_CUT:String(original.length),EM_REPLACEMENT:replacement.toString('base64')}});
 const valid=run('short');assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 const malformed=Buffer.concat([original,Buffer.from('!')]);
 writeFileSync(f.manifest,malformed);
 f.refuse(run('eof'),/manifest changed/);
 assert.deepEqual(readFileSync(f.manifest),malformed);
 writeFileSync(f.manifest,original);
 f.refuse(run('change'),/manifest changed/);
 assert.deepEqual(readFileSync(f.manifest),original);
 const retry=f.run();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
});

test('manifest integer literals must be canonical before numeric rounding',t=>{
 const f=fixture(t),source=readFileSync(f.manifest,'utf8');
 const cases=[
  ['version','1.0000000000000001'],['version','1.0'],['version','1e0'],
  ['bytes',f.bytes.length+'.00000000000000001'],['bytes',f.bytes.length+'.0'],
  ['bytes',f.bytes.length+'e0'],
 ];
 for(const [key,literal] of cases){
  const candidate=source.replace('"'+key+'":'+f.m[key],'"'+key+'":'+literal);
  assert.notEqual(candidate,source);
  assert.deepEqual(JSON.parse(candidate),f.m,'rounded projection must match the valid manifest');
  writeFileSync(f.manifest,candidate);
  f.refuse(f.run(),/invalid manifest integer literal/);
  assert.equal(readFileSync(f.manifest,'utf8'),candidate);
  assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
 for(const candidate of [source,source.replace('"version"','"\\u0076ersion"')]){
  writeFileSync(f.manifest,candidate);
  const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  assert.equal(readFileSync(f.manifest,'utf8'),candidate);
  assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('noncanonical manifest integers refuse before opening the archive',t=>{
 const f=fixture(t),source=readFileSync(f.manifest,'utf8');
 const trace=join(f.dir,'archive-open.log'),preload=join(f.dir,'trace-open.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open;
fs.open=function(path,...args){
 if(path===${JSON.stringify(f.archive)}) appendFileSync(${JSON.stringify(trace)},'open\\n');
 return original.call(this,path,...args);
};
syncBuiltinESMExports();
`);
 const run=()=>f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href]});
 const valid=run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.equal(readFileSync(trace,'utf8'),'open\n');
 rmSync(trace);
 for(const [key,literal] of [['version','1.0000000000000001'],['bytes',f.bytes.length+'e0']]){
  const candidate=source.replace('"'+key+'":'+f.m[key],'"'+key+'":'+literal);
  assert.notEqual(candidate,source);assert.deepEqual(JSON.parse(candidate),f.m);
  writeFileSync(f.manifest,candidate);
  f.refuse(run(),/invalid manifest integer literal/);
  assert.equal(existsSync(trace),false,'must refuse before any archive open attempt');
  assert.equal(readFileSync(f.manifest,'utf8'),candidate);
  assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
 writeFileSync(f.manifest,source);
 const restored=run();assert.ifError(restored.error);assert.equal(restored.status,0,restored.stderr);
 assert.equal(readFileSync(trace,'utf8'),'open\n');
});

test('refuses archive mutation after the real embedded commit probe and allows a fresh retry',t=>{
 const f=fixture(t),manifest=readFileSync(f.manifest);
 const preload=join(f.dir,'mutate-after-git.mjs');
 writeFileSync(preload,`import cp from 'node:child_process';
import {readFileSync,writeFileSync,utimesSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const run=cp.execFileSync;
cp.execFileSync=(file,args,options)=>{
 const result=run(file,args,options);
 if(file==='git'&&args[0]==='get-tar-commit-id'){
  const path=process.env.EM_TEST_ARCHIVE,original=readFileSync(path);
  if(process.env.EM_TEST_MUTATION==='grow')writeFileSync(path,Buffer.concat([original,Buffer.from([1])]));
  else{original[original.length-1]^=1;writeFileSync(path,original);utimesSync(path,1,1);}
 }
 return result;
};
syncBuiltinESMExports();
`);
 for(const mode of ['grow','same-size']){
  const changed=mode==='grow'?Buffer.concat([f.bytes,Buffer.from([1])]):Buffer.from(f.bytes);
  if(mode==='same-size')changed[changed.length-1]^=1;
  f.refuse(f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_ARCHIVE:f.archive,EM_TEST_MUTATION:mode}}),/archive changed/);
  assert.deepEqual(readFileSync(f.archive),changed);
  assert.deepEqual(readFileSync(f.manifest),manifest);
  writeFileSync(f.archive,f.bytes);
  const retry=f.run();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 }
});


test('final archive stat rejects each metadata change after the Git probe',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'final-stat.log'),preload=join(f.dir,'trace-final-stat.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
let probed=false;
cp.execFileSync=function(...args){
 const result=run.apply(this,args);
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id'){probed=true;record('probe-returned');}
 return result;
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return fd;
 const stat=fd.stat.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.stat=async function(...args){
  const result=await stat(...args);
  if(probed){
   record('final-stat');
   const field=process.env.EM_TEST_FINAL_STAT;
   if(field==='throw')throw Error('injected final stat failure');
   if(field!=='none')result[field]+=1;
  }
  return result;
 };
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 for(const field of ['none','size','mtimeMs','ctimeMs','throw','none']){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_FINAL_STAT:field}});
  if(field==='none'){
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }else f.refuse(result,field==='throw'?/injected final stat failure/:/archive changed/);
  assert.equal(readFileSync(trace,'utf8'),'probe-returned\nfinal-stat\nclosed\n',field);rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

for(const objectFormat of ['sha1','sha256'])test('embedded commit mismatch closes the real archive before final stat ('+objectFormat+')',t=>{
 const f=fixture(t,objectFormat),original=readFileSync(f.manifest);
 const other=(f.commit[0]==='0'?'1':'0')+f.commit.slice(1),name='EmergMesh-'+other+'.tar';
 const wrong=join(f.dir,name),trace=join(f.dir,'mismatch.log'),preload=join(f.dir,'trace-mismatch.mjs');
 writeFileSync(wrong,f.bytes);
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
let probed=false;
cp.execFileSync=function(...args){
 const result=run.apply(this,args);
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id'){probed=true;record('probe:'+result.trim());}
 return result;
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)} && path!==${JSON.stringify(wrong)})return fd;
 const stat=fd.stat.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.stat=async function(...args){if(probed)record('final-stat');return stat(...args);};
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 for(const commit of [f.commit,other,f.commit]){
  f.m.commit=commit;f.m.archive='EmergMesh-'+commit+'.tar';f.save();
  const source=readFileSync(f.manifest),r=f.run(commit,undefined,{args:['--import',pathToFileURL(preload).href]});
  if(commit===other)f.refuse(r,/embedded commit mismatch/);
  else {assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});}
  assert.equal(readFileSync(trace,'utf8'),'probe:'+f.commit+'\n'+(commit===other?'':'final-stat\n')+'closed\n');rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(wrong),f.bytes);
 }
 assert.deepEqual(readFileSync(f.manifest),original);
});
