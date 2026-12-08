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

test('refuses FIFO and symlink substitutions at candidate open on Linux',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t),preload=join(f.dir,'open-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs/promises';
import {renameSync,symlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const open=fs.open;
fs.open=async function(path,...args){
 if(String(path)===process.env.EMERGMESH_FAULT_PATH){
  const original=String(path)+'.original';
  renameSync(path,original);
  if(process.env.EMERGMESH_FAULT_KIND==='fifo')execFileSync('mkfifo',[String(path)]);
  else symlinkSync(original,path);
 }
 return open.call(this,path,...args);
};
syncBuiltinESMExports();
`);
 for(const path of [f.manifest,f.archive]){
  const before=readFileSync(path),original=path+'.original';
  for(const kind of ['fifo','symlink']){
   try{
    const result=f.run(undefined,undefined,{env:{...process.env,EMERGMESH_FAULT_PATH:path,EMERGMESH_FAULT_KIND:kind},args:['--import',pathToFileURL(preload).href]});
    f.refuse(result,kind==='fifo'?/file changed/:/ELOOP/);
    assert.ok(kind==='fifo'?lstatSync(path).isFIFO():lstatSync(path).isSymbolicLink());
    assert.deepEqual(readFileSync(original),before);
   }finally{
    if(existsSync(original)){rmSync(path);renameSync(original,path);}
   }
   const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
   assert.deepEqual(readFileSync(path),before);
  }
 }
});

// A commit ID is at most 64 hex digits; diagnostic output is bounded too.
test('refuses excessive embedded-commit probe output on either pipe',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t),bin=join(f.dir,'bin');mkdirSync(bin);
 const before=readFileSync(f.manifest);
 const shim=join(bin,'git');
 for(const stream of ['stdout','stderr']){
  writeFileSync(shim,`#!${process.execPath}\nprocess.${stream}.write(' '.repeat(128*1024));\nprocess.stdout.write(${JSON.stringify(f.commit+'\n')});\n`,{mode:0o700});
  f.refuse(f.run(undefined,undefined,{env:{...process.env,PATH:bin}}),/ENOBUFS/);
  assert.deepEqual(readFileSync(f.manifest),before);
  assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
});
