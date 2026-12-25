import assert from 'node:assert/strict';
import {execFile,execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,renameSync,symlinkSync,lstatSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));
function fixture(t,objectFormat='sha1',fixtureEnv=process.env) {
 const root = mkdtempSync(join(tmpdir(),'emergmesh-verify-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),dir=join(root,'copy');
 mkdirSync(repo);mkdirSync(dir);
 const emptyConfig=join(root,'empty.gitconfig');writeFileSync(emptyConfig,'');
 const env=Object.fromEntries(Object.entries(fixtureEnv).filter(([key])=>!/^GIT_/i.test(key)));
 Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:emptyConfig});
 const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--template=','--object-format='+objectFormat);git('config','user.name','Offline test');git('config','user.email','fixture@example.invalid');git('config','commit.gpgsign','false');git('config','core.autocrlf','false');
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

test('documented extraction mkdir is exclusive and treats paths literally',t=>{
 const doc=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const line=doc.match(/^    node -e "([^"\r\n]+)" -- \$destination\r?$/m);
 assert.ok(line,'documented mkdir command missing');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-extract-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dest=join(root,"copy [one] ' two");
 const run=path=>spawnSync(process.execPath,['-e',line[1],'--',path],{encoding:'utf8',timeout:10000});
 let r=run(dest);assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 const marker=join(dest,'marker');writeFileSync(marker,'untouched');
 r=run(dest);assert.ifError(r.error);assert.notEqual(r.status,0);assert.equal(readFileSync(marker,'utf8'),'untouched');
 const file=join(root,'file');writeFileSync(file,'untouched');
 r=run(file);assert.ifError(r.error);assert.notEqual(r.status,0);assert.equal(readFileSync(file,'utf8'),'untouched');
 const missing=join(root,'missing','child');r=run(missing);assert.ifError(r.error);assert.notEqual(r.status,0);assert.equal(existsSync(missing),false);
});

test('native Windows documented extraction accepts literal paths and refuses existing destinations',{skip:process.platform!=='win32'},t=>{
 const f=fixture(t),verified=f.run();assert.ifError(verified.error);assert.equal(verified.status,0,verified.stderr);
 const doc=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const section=doc.split('## Extract a verified copy on Windows')[1];
 assert.ok(section);
 const block=section.split(/\r?\n/).filter(l=>l.startsWith('    ')).map(l=>l.slice(4)).join('\n');
 assert.ok(block.includes('$nativeTar'));
 const archive=join(f.dir,"verified [one] ' copy.tar");writeFileSync(archive,f.bytes);
 const dest=join(f.dir,'..',"extracted [one] ' copy");
 const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 const command="$ErrorActionPreference='Stop'; function Read-Host { param([string]$Prompt) if ($Prompt -eq 'Absolute verified archive path') { $env:EM_TEST_ARCHIVE } elseif ($Prompt -eq 'Absolute new extraction directory path') { $env:EM_TEST_DEST } else { throw 'Unexpected prompt' } }\n"+block;
 const run=destination=>spawnSync(ps,['-NoProfile','-NonInteractive','-Command',command],{env:{...process.env,EM_TEST_ARCHIVE:archive,EM_TEST_DEST:destination},encoding:'utf8',timeout:30000,windowsHide:true});
 let r=run(dest);assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.equal(readFileSync(join(dest,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 const marker=join(dest,'marker');writeFileSync(marker,'untouched');
 r=run(dest);assert.ifError(r.error);assert.notEqual(r.status,0);assert.match(r.stderr,/Choose a new extraction directory/);assert.equal(readFileSync(marker,'utf8'),'untouched');
 assert.deepEqual(readFileSync(archive),f.bytes);
});

// Repeat verification from the parent using the documented relative directory argument.
test('relative copy path gives repeatable evidence without adding files',t=>{
 const f=fixture(t),root=join(f.dir,'..'),before=readFileSync(f.manifest);
 const entries=readdirSync(f.dir).sort();
 const run=()=>spawnSync(process.execPath,[script,'copy',f.commit,f.sha256],{cwd:root,encoding:'utf8',timeout:15000,windowsHide:true});
 const first=run(),second=run();
 for(const r of [first,second]){
  assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
  assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 }
 assert.equal(first.stdout,second.stdout);
 assert.deepEqual(readdirSync(f.dir).sort(),entries);
 assert.deepEqual(readFileSync(f.manifest),before);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
});

// A moved evidence directory must not depend on the original path or Git hash format.
test('verifies moved copies with literal Unicode paths for both Git object formats',t=>{
 for(const format of ['sha1','sha256']){
  const f=fixture(t,format),root=join(f.dir,'..'),moved=join(root,"evidence [résumé] ' copy");
  const before=readFileSync(f.manifest),entries=readdirSync(f.dir).sort();
  renameSync(f.dir,moved);
  for(const path of [moved, "evidence [résumé] ' copy"]){
   const r=spawnSync(process.execPath,[script,path,f.commit,f.sha256],{cwd:root,encoding:'utf8',timeout:15000,windowsHide:true});
   assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
   assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  assert.equal(existsSync(f.dir),false);
  assert.deepEqual(readdirSync(moved).sort(),entries);
  assert.deepEqual(readFileSync(join(moved,'manifest.json')),before);
  assert.deepEqual(readFileSync(join(moved,f.m.archive)),f.bytes);
 }
});

test('verifies two independent evidence directories in either order',t=>{
 const a=fixture(t,'sha1'),b=fixture(t,'sha256');
 const before=[a,b].map(f=>({manifest:readFileSync(f.manifest),archive:readFileSync(f.archive),entries:readdirSync(f.dir).sort()}));
 for(const f of [a,b,b,a]){
  const r=f.run();assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
  assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 }
 for(const [i,f] of [a,b].entries()){
  assert.deepEqual(readFileSync(f.manifest),before[i].manifest);
  assert.deepEqual(readFileSync(f.archive),before[i].archive);
  assert.deepEqual(readdirSync(f.dir).sort(),before[i].entries);
 }
});

// Independent copies may be verified by separate processes at the same time.
test('concurrent verification of independent copies preserves both results and directories',async t=>{
 const fixtures=[fixture(t,'sha1'),fixture(t,'sha256')];
 const snapshots=fixtures.map(f=>({manifest:readFileSync(f.manifest),archive:readFileSync(f.archive),entries:readdirSync(f.dir).sort()}));
 const results=await Promise.all(fixtures.map(f=>new Promise((resolve,reject)=>{
  execFile(process.execPath,[script,f.dir,f.commit,f.sha256],{encoding:'utf8',timeout:15000,windowsHide:true},
   (error,stdout,stderr)=>error?reject(error):resolve({stdout,stderr}));
 })));
 for(const [i,f] of fixtures.entries()){
  assert.equal(results[i].stderr,'');
  assert.deepEqual(JSON.parse(results[i].stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  assert.deepEqual(readFileSync(f.manifest),snapshots[i].manifest);
  assert.deepEqual(readFileSync(f.archive),snapshots[i].archive);
  assert.deepEqual(readdirSync(f.dir).sort(),snapshots[i].entries);
 }
});

// Read-only verification also supports multiple consumers of the same copy.
test('parallel readers of one evidence copy return identical receipts',async t=>{
 for(const format of ['sha1','sha256']){
  const f=fixture(t,format),manifest=readFileSync(f.manifest),entries=readdirSync(f.dir).sort();
  const metadata=()=>[f.manifest,f.archive].map(path=>{
   const {size,mtimeNs}=statSync(path,{bigint:true});return {size,mtimeNs};
  });
  const before=metadata(),root=join(f.dir,'..');
  const run=(cwd,path)=>new Promise((resolve,reject)=>{
   execFile(process.execPath,[script,path,f.commit,f.sha256],{cwd,encoding:'utf8',timeout:15000,windowsHide:true},
    (error,stdout,stderr)=>error?reject(error):resolve({stdout,stderr}));
  });
  const results=await Promise.all([run(root,f.dir),run(root,'copy'),run(f.dir,'.')]);
  for(const r of results){
   assert.equal(r.stderr,'');
   assert.equal(r.stdout,results[0].stdout);
   assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  assert.deepEqual(readFileSync(f.manifest),manifest);
  assert.deepEqual(readFileSync(f.archive),f.bytes);
  assert.deepEqual(readdirSync(f.dir).sort(),entries);
  assert.deepEqual(metadata(),before);
 }
});
// Concurrent clients with different trusted inputs must have independent outcomes.
test('parallel correct and incorrect trusted digests do not affect each other',async t=>{
 for(const format of ['sha1','sha256']){
 const f=fixture(t,format),manifest=readFileSync(f.manifest),entries=readdirSync(f.dir).sort();
 const metadata=()=>[f.manifest,f.archive].map(path=>{const {size,mtimeNs}=statSync(path,{bigint:true});return {size,mtimeNs};});
 const before=metadata();
 const wrong=(f.sha256[0]==='0'?'1':'0')+f.sha256.slice(1);
 const run=digest=>new Promise((resolve,reject)=>{
  execFile(process.execPath,[script,f.dir,f.commit,digest],{encoding:'utf8',timeout:15000,windowsHide:true},
   (error,stdout,stderr)=>{
    if(error && typeof error.code!=='number')return reject(error);
    resolve({status:error?error.code:0,stdout,stderr});
   });
 });
 const [good,bad,again]=await Promise.all([run(f.sha256),run(wrong),run(f.sha256)]);
 for(const r of [good,again]){
  assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
  assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 }
 assert.equal(good.stdout,again.stdout);
 assert.equal(bad.status,1);assert.equal(bad.stdout,'');assert.match(bad.stderr,/manifest mismatch/);
 assert.deepEqual(readFileSync(f.manifest),manifest);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
 assert.deepEqual(readdirSync(f.dir).sort(),entries);
 assert.deepEqual(metadata(),before);
 }
});

// Fixture creation must not depend on a developer's Git defaults.
test('fixture object formats are explicit and independent of Git configuration',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-fixture-config-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const config=join(root,'gitconfig'),contents='[init]\n\tdefaultObjectFormat = sha256\n';
 writeFileSync(config,contents);
 const env={...process.env,GIT_CONFIG_GLOBAL:config};
 for(const [format,length] of [[undefined,40],['sha256',64]]){
  const f=fixture(t,format,env),r=f.run();
  assert.equal(f.commit.length,length);assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).commit,f.commit);
 }
 assert.equal(readFileSync(config,'utf8'),contents);
});

// A malformed global configuration must not break synthetic fixture creation.
test('fixture setup recovers from malformed inherited Git configuration',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-fixture-invalid-config-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const config=join(root,'gitconfig'),contents='[unterminated\n';
 writeFileSync(config,contents);
 const env={...process.env,GIT_CONFIG_GLOBAL:config,GIT_CONFIG_NOSYSTEM:'1'};
 const control=spawnSync('git',['config','--global','--list'],{cwd:root,env,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.ifError(control.error);assert.notEqual(control.status,0);
 for(const format of ['sha1','sha256']){
  const f=fixture(t,format,env),r=f.run();
  assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
 assert.equal(readFileSync(config,'utf8'),contents);
});
