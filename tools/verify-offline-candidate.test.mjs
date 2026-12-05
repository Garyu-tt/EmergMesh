import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,renameSync,symlinkSync,lstatSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));
function fixture(t,objectFormat,copyName='copy') {
 const root = mkdtempSync(join(tmpdir(),'emergmesh-verify-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),dir=join(root,copyName);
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
 const empty=join(root,'empty');mkdirSync(empty);
 const missing=join(root,'missing','child');
 for(const [path,code] of [[destination,'EEXIST'],[empty,'EEXIST'],[file,'EEXIST'],[missing,'ENOENT']]){
  const bad=run(path);assert.ifError(bad.error);assert.equal(bad.status,1,bad.stderr);
  assert.ok(bad.stderr.includes(code),bad.stderr);
 }
 assert.deepEqual(readdirSync(empty),[]);
 assert.equal(readFileSync(sentinel,'utf8'),'keep');assert.equal(readFileSync(file,'utf8'),'keep file');
 assert.equal(existsSync(join(root,'missing')),false);
});

// Execute the exact PowerShell guide on Windows using a real synthetic Git tar.
test('documented Windows extraction handles non-ASCII literal paths and refuses reused destinations',{skip:process.platform!=='win32'},t=>{
 const f=fixture(t,undefined,"v\u00e9rifi\u00e9 [copy] O'Brien");
 const manifest=readFileSync(f.manifest);
 const verified=f.run();
 assert.ifError(verified.error);assert.equal(verified.status,0,verified.stderr);
 assert.deepEqual(JSON.parse(verified.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/^    \$archive = Read-Host[^\r\n]*\r?\n(?:    [^\r\n]+\r?\n)*/m);
 assert.ok(block,'documented PowerShell block missing');
 const script="$ErrorActionPreference='Stop'\nfunction Read-Host([string]$Prompt) { if ($Prompt -eq 'Absolute verified archive path') { return $env:EM_TEST_ARCHIVE }; if ($Prompt -eq 'Absolute new extraction directory path') { return $env:EM_TEST_DESTINATION }; throw 'Unexpected prompt' }\n"+block[0].replace(/^    /gm,'');
 const encoded=Buffer.from(script,'utf16le').toString('base64');
 const archive=f.archive;
 const destination=join(f.dir,"r\u00e9sultat [new] O'Brien");
 const run=(path,input=archive)=>spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',encoded],{encoding:'utf8',timeout:30000,windowsHide:true,env:{...process.env,EM_TEST_ARCHIVE:input,EM_TEST_DESTINATION:path}});
 const good=run(destination);assert.ifError(good.error);assert.equal(good.status,0,good.stderr);
 assert.equal(readFileSync(join(destination,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 const wrongArchive=join(f.dir,'wrong-prefix.tar'),wrongDest=join(f.dir,'wrong-root');
 execFileSync('git',['-C',join(f.dir,'..','repo'),'archive','--format=tar','--prefix=WrongRoot/','--output='+wrongArchive,f.commit],{timeout:10000});
 const wrongBytes=readFileSync(wrongArchive);
 const refused=run(wrongDest,wrongArchive);assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
 assert.ok(refused.stderr.includes('Expected EmergMesh extraction root directory'),refused.stderr);
 assert.equal(readFileSync(join(wrongDest,'WrongRoot','tracked.txt'),'utf8'),'synthetic\n');
 assert.equal(existsSync(join(wrongDest,'EmergMesh')),false);
 assert.deepEqual(readFileSync(wrongArchive),wrongBytes);
 const existing=join(f.dir,'existing');mkdirSync(existing);
 const sentinel=join(existing,'sentinel');writeFileSync(sentinel,'keep');
 const file=join(f.dir,'file');writeFileSync(file,'keep file');
 const empty=join(f.dir,'empty');mkdirSync(empty);
 const missing=join(f.dir,'missing','child');
 for(const [path,reason] of [
  [destination,'Choose a new extraction directory'],
  [existing,'Choose a new extraction directory'],
  [empty,'Choose a new extraction directory'],
  [file,'Choose a new extraction directory'],
  [missing,'Could not exclusively create extraction directory']
 ]){
  const bad=run(path);assert.ifError(bad.error);assert.equal(bad.status,1,bad.stderr);
  assert.ok(bad.stderr.includes(reason),bad.stderr);
 }
 assert.deepEqual(readdirSync(empty),[]);
 assert.equal(readFileSync(join(destination,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 assert.equal(existsSync(join(f.dir,'missing')),false);
 assert.equal(readFileSync(sentinel,'utf8'),'keep');assert.equal(readFileSync(file,'utf8'),'keep file');
 assert.equal(existsSync(join(existing,'EmergMesh')),false);
 assert.deepEqual(readFileSync(f.archive),f.bytes);
 assert.deepEqual(readFileSync(f.manifest),manifest);
});

// Exercise the exact documented streaming subprocess on Linux; native Windows tar
// remains covered by the Windows-only extraction test above.
test('documented tar stream propagates extraction and launch failures on Linux',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t,undefined,"v\u00e9rifi\u00e9 [copy] O'Brien");
 const manifest=readFileSync(f.manifest);
 const verified=f.run();assert.ifError(verified.error);assert.equal(verified.status,0,verified.stderr);
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const command=guide.match(/^    node -e "([^"\r\n]+)" -- \$nativeTar \$archive \$destination\r?$/m);
 assert.ok(command,'documented tar stream command missing');
 const run=(tar,archive,destination)=>spawnSync(process.execPath,['-e',command[1],'--',tar,archive,destination],{encoding:'utf8',timeout:30000,windowsHide:true});
 const good=join(f.dir,"r\u00e9sultat [new] O'Brien");mkdirSync(good);
 const success=run('tar',f.archive,good);assert.ifError(success.error);assert.equal(success.status,0,success.stderr);
 assert.equal(readFileSync(join(good,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 // Intentionally invalid synthetic tar tests the child failure, not verification.
 const invalid=join(f.dir,'invalid.tar'),badBytes=Buffer.from('not a tar archive\n');writeFileSync(invalid,badBytes);
 const bad=join(f.dir,'bad');mkdirSync(bad);
 const failure=run('tar',invalid,bad);assert.ifError(failure.error);assert.equal(failure.signal,null);
 assert.ok(Number.isInteger(failure.status)&&failure.status>0,failure.stderr);assert.match(failure.stderr,/tar:/i);
 const missing=join(f.dir,'missing');mkdirSync(missing);
 const launch=run(join(f.dir,'nonexistent-tar'),f.archive,missing);assert.ifError(launch.error);
 assert.equal(launch.status,1,launch.stderr);assert.match(launch.stderr,/ENOENT/);
 assert.deepEqual(readdirSync(missing),[]);
 assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(invalid),badBytes);
 assert.deepEqual(readFileSync(f.manifest),manifest);
});

// Execute the literal Linux shell recipe, including the post-tar root gate.
test('documented Linux extraction refuses a valid archive with the wrong root',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t,undefined,"v\u00e9rifi\u00e9 [copy] O'Brien");
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/## Extract a verified copy on Linux\r?\n[\s\S]*?```sh\r?\n([\s\S]*?)\r?\n```/);
 assert.ok(block,'documented Linux shell block missing');
 const run=(archive,destination)=>spawnSync('sh',['-c',block[1]],{env:{...process.env,archive,destination},encoding:'utf8',timeout:15000});
 const good=join(f.dir,"r\u00e9sultat [new] O'Brien");
 const success=run(f.archive,good);assert.ifError(success.error);assert.equal(success.status,0,success.stderr);
 assert.equal(readFileSync(join(good,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 const wrong=join(f.dir,'wrong-prefix.tar');
 execFileSync('git',['-C',join(f.dir,'..','repo'),'archive','--format=tar','--prefix=WrongRoot/','--output='+wrong,f.commit],{timeout:10000});
 const wrongBytes=readFileSync(wrong),wrongDest=join(f.dir,'wrong-root');
 const refused=run(wrong,wrongDest);assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
 assert.equal(readFileSync(join(wrongDest,'WrongRoot','tracked.txt'),'utf8'),'synthetic\n');
 assert.equal(existsSync(join(wrongDest,'EmergMesh')),false);
 const empty=join(f.dir,'empty');mkdirSync(empty);
 const missing=join(f.dir,'missing','child'),invalid=join(f.dir,'invalid.tar'),invalidDest=join(f.dir,'invalid-dest');
 writeFileSync(invalid,'not a tar archive\n');
 for(const [archive,destination] of [[f.archive,good],[f.archive,empty],[f.archive,missing],[invalid,invalidDest]]){
  const failure=run(archive,destination);assert.ifError(failure.error);assert.equal(failure.status,1,failure.stderr);
 }
 assert.deepEqual(readdirSync(empty),[]);
 assert.equal(existsSync(join(f.dir,'missing')),false);
 assert.equal(readFileSync(join(good,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(wrong),wrongBytes);
});

// Exercise the actual documented Windows root gate independently of PowerShell.
test('documented Windows post-tar root gate requires a directory',t=>{
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const command=guide.match(/^    node -e "([^"\r\n]+)" -- \$destination\r?\n    if \(\$LASTEXITCODE -ne 0\) \{ throw 'Expected EmergMesh extraction root directory' \}\r?$/m);
 assert.ok(command,'documented Windows root gate missing');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-root-gate-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const good=join(root,"correct [copy] O'Brien"),wrong=join(root,'wrong'),file=join(root,'file'),link=join(root,'link');
 for(const path of [good,wrong,file,link])mkdirSync(path);
 mkdirSync(join(good,'EmergMesh'));mkdirSync(join(wrong,'WrongRoot'));
 writeFileSync(join(file,'EmergMesh'),'not a directory');
 symlinkSync(join(good,'EmergMesh'),join(link,'EmergMesh'),process.platform==='win32'?'junction':'dir');
 assert.ok(lstatSync(join(link,'EmergMesh')).isSymbolicLink());
 for(const [path,status] of [[good,0],[wrong,1],[file,1],[join(root,'missing'),1],[link,1]]){
  const result=spawnSync(process.execPath,['-e',command[1],'--',path],{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.status,status,result.stderr);
 }
 assert.equal(readFileSync(join(file,'EmergMesh'),'utf8'),'not a directory');
});

test('documented Linux extraction refuses an archive with a symlink root',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t);
 const repo=join(f.dir,'..','repo');
 mkdirSync(join(repo,'OtherRoot'));
 writeFileSync(join(repo,'OtherRoot','marker'),'synthetic');
 symlinkSync('OtherRoot',join(repo,'EmergMesh'),'dir');
 const git=(...args)=>execFileSync('git',args,{cwd:repo,timeout:10000});
 git('add','.');git('commit','-qm','synthetic link root');
 const archive=join(f.dir,'link-root.tar'),destination=join(f.dir,'link-root');
 git('archive','--format=tar','--output='+archive,'HEAD');
 const before=readFileSync(archive);
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/## Extract a verified copy on Linux\r?\n[\s\S]*?```sh\r?\n([\s\S]*?)\r?\n```/);
 assert.ok(block,'documented Linux shell block missing');
 const result=spawnSync('sh',['-c',block[1]],{env:{...process.env,archive,destination},encoding:'utf8',timeout:15000});
 assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
 assert.ok(lstatSync(join(destination,'EmergMesh')).isSymbolicLink());
 assert.equal(readFileSync(join(destination,'OtherRoot','marker'),'utf8'),'synthetic');
 assert.deepEqual(readFileSync(archive),before);
});

test('documented Linux extraction refuses a partial tree even when the expected root exists',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-partial-tar-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const source=join(root,'source');mkdirSync(source);mkdirSync(join(source,'EmergMesh'));
 const payload=Buffer.alloc(4096,0x61);writeFileSync(join(source,'EmergMesh','payload'),payload);
 const archive=join(root,'complete.tar'),truncated=join(root,'truncated.tar');
 execFileSync('tar',['-cf',archive,'-C',source,'EmergMesh'],{timeout:10000});
 const full=readFileSync(archive),partial=full.subarray(0,2048);writeFileSync(truncated,partial);
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/## Extract a verified copy on Linux\r?\n[\s\S]*?\x60\x60\x60sh\r?\n([\s\S]*?)\r?\n\x60\x60\x60/);
 assert.ok(block,'documented Linux shell block missing');
 const run=(archive,destination)=>spawnSync('sh',['-c',block[1]],{env:{...process.env,LC_ALL:'C',archive,destination},encoding:'utf8',timeout:15000});
 const good=join(root,'good'),bad=join(root,'bad');
 const success=run(archive,good);assert.ifError(success.error);assert.equal(success.status,0,success.stderr);
 assert.deepEqual(readFileSync(join(good,'EmergMesh','payload')),payload);
 const failure=run(truncated,bad);assert.ifError(failure.error);assert.equal(failure.signal,null);assert.equal(failure.status,1,failure.stderr);
 assert.ok(lstatSync(join(bad,'EmergMesh')).isDirectory());
 assert.match(failure.stderr,/unexpected EOF/i);
 assert.deepEqual(readFileSync(archive),full);assert.deepEqual(readFileSync(truncated),partial);
});

test('documented Linux extraction does not invoke tar after mkdir or input redirection failure',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t);
 const guide=readFileSync(new URL('../docs/offline-candidate-verification.md',import.meta.url),'utf8');
 const block=guide.match(/## Extract a verified copy on Linux\r?\n[\s\S]*?\x60\x60\x60sh\r?\n([\s\S]*?)\r?\n\x60\x60\x60/);
 assert.ok(block,'documented Linux shell block missing');
 const bin=join(f.dir,'bin');mkdirSync(bin);
 const realTar=execFileSync('sh',['-c','command -v tar'],{encoding:'utf8',timeout:10000}).trim();
 assert.ok(realTar.startsWith('/'));
 const trace=join(f.dir,'tar-attempts');
 writeFileSync(join(bin,'tar'),'#!/bin/sh\nprintf "called\\n" >> "$TAR_TRACE"\nexec "$REAL_TAR" "$@"\n',{mode:0o700});
 const run=(archive,destination)=>spawnSync('sh',['-c',block[1]],{env:{...process.env,PATH:bin+':'+process.env.PATH,REAL_TAR:realTar,TAR_TRACE:trace,archive,destination},encoding:'utf8',timeout:15000});
 const good=join(f.dir,'good');
 const success=run(f.archive,good);assert.ifError(success.error);assert.equal(success.status,0,success.stderr);
 assert.equal(readFileSync(trace,'utf8'),'called\n');rmSync(trace);
 assert.equal(readFileSync(join(good,'EmergMesh','tracked.txt'),'utf8'),'synthetic\n');
 const occupied=join(f.dir,'occupied');mkdirSync(occupied);writeFileSync(join(occupied,'sentinel'),'keep');
 const missingArchive=join(f.dir,'missing.tar'),fresh=join(f.dir,'fresh');
 for(const [archive,destination] of [[f.archive,occupied],[missingArchive,fresh]]){
  const failure=run(archive,destination);assert.ifError(failure.error);assert.equal(failure.signal,null);assert.equal(failure.status,1,failure.stderr);
  assert.equal(existsSync(trace),false,'tar must not be invoked');
 }
 assert.deepEqual(readdirSync(occupied),['sentinel']);assert.equal(readFileSync(join(occupied,'sentinel'),'utf8'),'keep');
 assert.deepEqual(readdirSync(fresh),[]);assert.equal(existsSync(missingArchive),false);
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

test('manifest close failure prevents archive access even for valid evidence',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'close-trace.log'),preload=join(f.dir,'trace-close.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open;
fs.open=async function(path,...args){
 if(path===${JSON.stringify(f.archive)}) appendFileSync(${JSON.stringify(trace)},'archive-open\\n');
 const fd=await original.call(this,path,...args);
 if(path===${JSON.stringify(f.manifest)}){
  const close=fd.close.bind(fd);
  fd.close=async function(){
   await close();
   appendFileSync(${JSON.stringify(trace)},'manifest-closed\\n');
   if(process.env.EM_TEST_CLOSE_FAILURE==='1') throw Error('injected manifest close failure');
  };
 }
 return fd;
};
syncBuiltinESMExports();
`);
 const run=fail=>f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_CLOSE_FAILURE:fail?'1':'0'}});
 const valid=run(false);assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.equal(readFileSync(trace,'utf8'),'manifest-closed\narchive-open\n');rmSync(trace);
 f.refuse(run(true),/injected manifest close failure/);
 assert.equal(readFileSync(trace,'utf8'),'manifest-closed\n');rmSync(trace);
 const restored=run(false);assert.ifError(restored.error);assert.equal(restored.status,0,restored.stderr);
 assert.equal(readFileSync(trace,'utf8'),'manifest-closed\narchive-open\n');
 assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
});

test('archive close failure suppresses success even for valid evidence',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'archive-close.log'),preload=join(f.dir,'trace-archive-close.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open;
fs.open=async function(path,...args){
 const fd=await original.call(this,path,...args);
 if(path===${JSON.stringify(f.archive)}){
  const close=fd.close.bind(fd);
  let closing=false;
  fd.close=async function(){
   if(closing) return close();
   closing=true;
   await close();
   appendFileSync(${JSON.stringify(trace)},'archive-closed\\n');
   if(process.env.EM_TEST_ARCHIVE_CLOSE_FAILURE==='1') throw Error('injected archive close failure');
  };
 }
 return fd;
};
syncBuiltinESMExports();
`);
 const run=fail=>f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_ARCHIVE_CLOSE_FAILURE:fail?'1':'0'}});
 for(const fail of [false,true,false]){
  const result=run(fail);
  if(fail) f.refuse(result,/injected archive close failure/);
  else {
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  assert.equal(readFileSync(trace,'utf8'),'archive-closed\n');rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('archive stat failure closes the handle and suppresses success',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'archive-stat.log'),preload=join(f.dir,'trace-archive-stat.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open;
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
fs.open=async function(path,...args){
 const fd=await original.call(this,path,...args);
 if(path===${JSON.stringify(f.archive)}){
  const stat=fd.stat.bind(fd),close=fd.close.bind(fd);
  let count=0,closing=false;
  fd.stat=async function(...args){
   record('stat-'+(++count));
   if(count===Number(process.env.EM_TEST_ARCHIVE_STAT_FAIL)) throw Error('injected archive stat failure');
   return stat(...args);
  };
  fd.close=async function(){
   if(closing) return close();
   closing=true;
   await close();record('closed');
  };
 }
 return fd;
};
syncBuiltinESMExports();
`);
 for(const failAt of [0,1,2,3,0]){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_ARCHIVE_STAT_FAIL:String(failAt)}});
  if(failAt) f.refuse(result,/injected archive stat failure/);
  else {
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  const expected=Array.from({length:failAt||3},(_,i)=>'stat-'+(i+1)).concat('closed').join('\n')+'\n';
  assert.equal(readFileSync(trace,'utf8'),expected);rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('manifest read faults close the handle before any archive access',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'manifest-read.log'),preload=join(f.dir,'trace-manifest-read.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open;
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
fs.open=async function(path,...args){
 if(path===${JSON.stringify(f.archive)}) record('archive-open');
 const fd=await original.call(this,path,...args);
 if(path===${JSON.stringify(f.manifest)}){
  const read=fd.read.bind(fd),close=fd.close.bind(fd);
  let count=0;
  fd.read=async function(buffer,offset,length,position){
   record('read-'+(++count));
   if(count===Number(process.env.EM_TEST_MANIFEST_READ_FAIL)) throw Error('injected manifest read failure');
   const result=await read(buffer,offset,Math.min(length,64),position);
   record('bytes-'+result.bytesRead);
   return result;
  };
  fd.close=async function(){await close();record('closed');};
 }
 return fd;
};
syncBuiltinESMExports();
`);
 const readCount=Math.ceil(source.length/64);
 const complete=Array.from({length:readCount},(_,i)=>['read-'+(i+1),'bytes-'+Math.min(64,source.length-i*64)]).flat();
 const successTrace=complete.concat('read-'+(readCount+1),'bytes-0','closed','archive-open');
 for(const failAt of [0,1,2,readCount+1,0]){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_MANIFEST_READ_FAIL:String(failAt)}});
  if(failAt) f.refuse(result,/injected manifest read failure/);
  else {
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  const expected=failAt?complete.slice(0,2*(failAt-1)).concat('read-'+failAt,'closed'):successTrace;
  assert.equal(readFileSync(trace,'utf8'),expected.join('\n')+'\n');rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('Git probe failure closes archive and suppresses successful evidence',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'probe.log'),preload=join(f.dir,'trace-probe.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
let archiveFd;
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path===${JSON.stringify(f.archive)}){
  archiveFd=fd.fd;
  const close=fd.close.bind(fd);
  let closing=false;
  fd.close=async function(){
   if(closing) return close();
   closing=true;await close();record('closed');
  };
 }
 return fd;
};
cp.execFileSync=function(file,args,options){
 assert.equal(file,'git');assert.deepEqual(args,['get-tar-commit-id']);
 assert.equal(options.stdio[0],archiveFd);assert.ok(Number.isInteger(archiveFd));
 record('probe');
 const result=run.call(this,file,args,options);
 assert.equal(result.trim(),${JSON.stringify(f.commit)});
 record('probe-returned');
 if(process.env.EM_TEST_PROBE_FAIL==='1') throw Error('injected Git probe failure');
 return result;
};
syncBuiltinESMExports();
`);
 for(const fail of [false,true,false]){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_PROBE_FAIL:fail?'1':'0'}});
  if(fail) f.refuse(result,/injected Git probe failure/);
  else {
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  assert.equal(readFileSync(trace,'utf8'),'probe\nprobe-returned\nclosed\n');rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('manifest handle stat failure closes the handle before reading or opening archive',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'manifest-stat.log'),preload=join(f.dir,'trace-manifest-stat.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open;
fs.open=async function(path,...args){
 if(path===${JSON.stringify(f.archive)}) record('archive-open');
 const fd=await open.call(this,path,...args);
 if(path===${JSON.stringify(f.manifest)}){
  record('manifest-opened');
  const stat=fd.stat.bind(fd),read=fd.read.bind(fd),close=fd.close.bind(fd);
  fd.stat=async function(...args){
   const result=await stat(...args);record('manifest-stat');
   if(process.env.EM_TEST_STAT_FAIL==='1') throw Error('injected manifest stat failure');
   return result;
  };
  let reading=false;
  fd.read=async function(...args){if(!reading){record('manifest-read');reading=true;}return read(...args);};
  fd.close=async function(){await close();record('manifest-closed');};
 }
 return fd;
};
syncBuiltinESMExports();
`);
 for(const fail of [false,true,false]){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_STAT_FAIL:fail?'1':'0'}});
  if(fail) f.refuse(result,/injected manifest stat failure/);
  else {
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }
  assert.equal(readFileSync(trace,'utf8'),fail?'manifest-opened\nmanifest-stat\nmanifest-closed\n':'manifest-opened\nmanifest-stat\nmanifest-read\nmanifest-closed\narchive-open\n');
  rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('opened non-file stat closes either handle before evidence reads',t=>{
 const f=fixture(t),source=readFileSync(f.manifest);
 const trace=join(f.dir,'opened-type.log'),preload=join(f.dir,'trace-opened-type.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open;
fs.open=async function(path,...args){
 const name=path===${JSON.stringify(f.manifest)}?'manifest':path===${JSON.stringify(f.archive)}?'archive':null;
 const fd=await open.call(this,path,...args);
 if(!name)return fd;
 record(name+'-opened');
 const stat=fd.stat.bind(fd),read=fd.read.bind(fd),stream=fd.createReadStream.bind(fd),close=fd.close.bind(fd);
 let first=true,closed=false,reading=false;
 fd.stat=async function(...args){
  const result=await stat(...args);
  if(first){first=false;record(name+'-stat');if(process.env.EM_TEST_NONFILE===name)result.isFile=()=>false;}
  return result;
 };
 fd.read=async function(...args){if(!reading){reading=true;record(name+'-read');}return read(...args);};
 fd.createReadStream=function(...args){record(name+'-stream');return stream(...args);};
 fd.close=async function(){if(closed)return close();closed=true;await close();record(name+'-closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 const prefix='manifest-opened\nmanifest-stat\n',manifestOK=prefix+'manifest-read\nmanifest-closed\n',archivePrefix=manifestOK+'archive-opened\narchive-stat\n';
 for(const target of ['none','manifest','archive','none']){
  const result=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href],env:{...process.env,EM_TEST_NONFILE:target}});
  if(target==='none'){
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
  }else f.refuse(result,/file changed/);
  const expected=target==='manifest'?prefix+'manifest-closed\n':target==='archive'?archivePrefix+'archive-closed\n':archivePrefix+'archive-stream\narchive-read\narchive-closed\n';
  assert.equal(readFileSync(trace,'utf8'),expected,target);
  rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),source);assert.deepEqual(readFileSync(f.archive),f.bytes);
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

test('embedded commit mismatch closes the real archive before final stat',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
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


test('size and digest refusals close the archive without invoking Git',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 const trace=join(f.dir,'archive-refusal.log'),preload=join(f.dir,'trace-archive-refusal.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id')record('probe');
 return run.apply(this,args);
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return fd;
 const stream=fd.createReadStream.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.createReadStream=function(...args){record('stream');return stream(...args);};
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 const changed=Buffer.from(f.bytes);changed[changed.length-1]^=1;
 for(const [bytes,pattern,expected] of [
  [f.bytes,null,'stream\nprobe\nclosed\n'],
  [f.bytes.subarray(0,-1),/size mismatch/,'closed\n'],
  [Buffer.concat([f.bytes,Buffer.from([0])]),/size mismatch/,'closed\n'],
  [changed,/digest mismatch/,'stream\nclosed\n'],
  [f.bytes,null,'stream\nprobe\nclosed\n'],
 ]){
  writeFileSync(f.archive,bytes);
  const r=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href]});
  if(pattern)f.refuse(r,pattern);
  else {assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});}
  assert.equal(readFileSync(trace,'utf8'),expected);rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),bytes);
 }
});

test('streamed archive overflow refuses before Git and closes the handle',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 const trace=join(f.dir,'stream-overflow.log'),preload=join(f.dir,'trace-stream-overflow.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id')record('probe');
 return run.apply(this,args);
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return fd;
 const stream=fd.createReadStream.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.createReadStream=function(...args){
  const real=stream(...args);
  return (async function*(){
   let bytes=0;
   for await(const chunk of real){bytes+=chunk.length;yield chunk;}
   record('bytes:'+bytes);
   if(process.env.EM_TEST_STREAM_OVERFLOW==='1'){
    record('extra');yield Buffer.from([0]);record('continued after extra');
   }
  })();
 };
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 for(const overflow of [false,true,false]){
  const r=f.run(undefined,undefined,{env:{...process.env,EM_TEST_STREAM_OVERFLOW:overflow?'1':'0'},args:['--import',pathToFileURL(preload).href]});
  if(overflow)f.refuse(r,/archive size mismatch/);
  else {assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});}
  assert.equal(readFileSync(trace,'utf8'),`bytes:${f.bytes.length}\n`+(overflow?'extra\nclosed\n':'probe\nclosed\n'));rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('short or corrupt archive stream refuses before Git and closes the handle',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 const trace=join(f.dir,'stream-short.log'),preload=join(f.dir,'trace-stream-short.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const mode=process.env.EM_TEST_SHORT_STREAM,open=fs.open,run=cp.execFileSync;
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id')record('probe');
 return run.apply(this,args);
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return fd;
 const stream=fd.createReadStream.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.createReadStream=function(options){
  const real=stream({...options,highWaterMark:128});
  return (async function*(){
   let read=0,sent=0,chunks=0;
   for await(const chunk of real){
    const corrupt=(mode==='corrupt'&&chunks===0)||(mode==='late-corrupt'&&chunks===1);
    if(chunks===1)record('second-chunk');
    const part=mode==='empty'?chunk.subarray(0,0):mode==='short'&&!read?chunk.subarray(1):corrupt?Buffer.from(chunk):chunk;
    if(corrupt)part[0]^=1;
    chunks++;read+=chunk.length;sent+=part.length;
    if(part.length)yield part;
   }
   record('eof:'+read+':'+sent);
  })();
 };
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 for(const [mode,sent] of [['ok',f.bytes.length],['short',f.bytes.length-1],['empty',0],['corrupt',f.bytes.length],['late-corrupt',f.bytes.length],['ok',f.bytes.length]]){
  const r=f.run(undefined,undefined,{env:{...process.env,EM_TEST_SHORT_STREAM:mode},args:['--import',pathToFileURL(preload).href]});
  if(mode!=='ok')f.refuse(r,/archive digest mismatch/);
  else {assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});}
  assert.equal(readFileSync(trace,'utf8'),`second-chunk\neof:${f.bytes.length}:${sent}\n`+(mode==='ok'?'probe\nclosed\n':'closed\n'));rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});


test('early archive stream overflow stops iteration before remaining real chunks',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 assert.ok(f.bytes.length>256);
 const trace=join(f.dir,'early-overflow.log'),preload=join(f.dir,'trace-early-overflow.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=message=>appendFileSync(${JSON.stringify(trace)},message+'\\n');
const open=fs.open,run=cp.execFileSync;
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id')record('probe');
 return run.apply(this,args);
};
fs.open=async function(path,...args){
 const fd=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return fd;
 const stream=fd.createReadStream.bind(fd),close=fd.close.bind(fd);
 let closing=false;
 fd.createReadStream=function(options){
  const real=stream({...options,highWaterMark:128});
  return (async function*(){
   let chunks=0;
   try {
    for await(const chunk of real){
     if(++chunks===1){
      record('first');
      if(process.env.EM_TEST_EARLY_OVERFLOW==='1'){
       yield Buffer.concat([chunk,Buffer.alloc(${f.bytes.length})]);
       record('resumed');
      }else yield chunk;
     }else {if(chunks===2)record('second');yield chunk;}
    }
    record('eof');
   }finally{record('iterator-finally');}
  })();
 };
 fd.close=async function(){if(closing)return close();closing=true;await close();record('closed');};
 return fd;
};
syncBuiltinESMExports();
`);
 for(const overflow of [false,true,false]){
  const r=f.run(undefined,undefined,{env:{...process.env,EM_TEST_EARLY_OVERFLOW:overflow?'1':'0'},args:['--import',pathToFileURL(preload).href]});
  if(overflow)f.refuse(r,/archive size mismatch/);
  else {assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});}
  assert.equal(readFileSync(trace,'utf8'),overflow?'first\niterator-finally\nclosed\n':'first\nsecond\neof\niterator-finally\nprobe\nclosed\n');rmSync(trace);
  assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),f.bytes);
 }
});

test('embedded Git probe strips caller GIT variables without mutating the caller environment',t=>{
 const f=fixture(t),original=readFileSync(f.manifest);
 const trace=join(f.dir,'git-env.json'),preload=join(f.dir,'trace-git-env.mjs');
 const injected={GIT_DIR:join(f.dir,'not-a-repository'),GIT_CONFIG_COUNT:'invalid',git_config_key_0:'synthetic.invalid',EM_TEST_SENTINEL:'preserve-me'};
 writeFileSync(preload,`import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const run=cp.execFileSync;
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id'){
  const env=args[2].env;
  appendFileSync(${JSON.stringify(trace)},JSON.stringify({gitKeys:Object.keys(env).filter(k=>/^GIT_/i.test(k)),sentinel:env.EM_TEST_SENTINEL,callerDir:process.env.GIT_DIR,callerCount:process.env.GIT_CONFIG_COUNT,callerLower:process.env.git_config_key_0})+'\\n');
 }
 return run.apply(this,args);
};
syncBuiltinESMExports();
`);
 const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k))),...injected};
 const r=f.run(undefined,undefined,{env,args:['--import',pathToFileURL(preload).href]});
 assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 const records=readFileSync(trace,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
 assert.deepEqual(records,[{gitKeys:[],sentinel:injected.EM_TEST_SENTINEL,callerDir:injected.GIT_DIR,callerCount:injected.GIT_CONFIG_COUNT,callerLower:injected.git_config_key_0}]);
 assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),f.bytes);
});

for(const objectFormat of ['sha1','sha256']) test(`embedded Git reads the exact archive handle used for hashing (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),original=readFileSync(f.manifest);
 assert.equal(f.commit.length,objectFormat==='sha1'?40:64);
 const trace=join(f.dir,'archive-fd.jsonl'),preload=join(f.dir,'trace-archive-fd.mjs');
 writeFileSync(preload,`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const record=(phase,fd)=>appendFileSync(${JSON.stringify(trace)},JSON.stringify({phase,fd})+'\\n');
const open=fs.open,run=cp.execFileSync;
fs.open=async function(path,...args){
 const handle=await open.call(this,path,...args);
 if(path!==${JSON.stringify(f.archive)})return handle;
 const fd=handle.fd,stream=handle.createReadStream.bind(handle),close=handle.close.bind(handle);
 record('open',fd);
 handle.createReadStream=function(...args){record('stream',handle.fd);return stream(...args);};
 let closing=false;
 handle.close=async function(...args){if(closing)return close(...args);closing=true;const result=await close(...args);record('close',fd);return result;};
 return handle;
};
cp.execFileSync=function(...args){
 if(args[0]==='git' && args[1][0]==='get-tar-commit-id')record('git',args[2].stdio[0]);
 return run.apply(this,args);
};
syncBuiltinESMExports();
`);
 const r=f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href]});
 assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 const records=readFileSync(trace,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
 const fd=records[0].fd;assert.ok(Number.isInteger(fd)&&fd>=0);
 assert.deepEqual(records,['open','stream','git','close'].map(phase=>({phase,fd})));
 assert.deepEqual(readFileSync(f.manifest),original);assert.deepEqual(readFileSync(f.archive),f.bytes);
});

for(const objectFormat of ['sha1','sha256']) test(`rejects cross-format embedded commit substitution (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),original=readFileSync(f.manifest);
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 const other=objectFormat==='sha256'?f.commit.slice(0,40):f.commit+'0'.repeat(24);
 assert.equal(other.length,objectFormat==='sha256'?40:64);
 const name='EmergMesh-'+other+'.tar',alias=join(f.dir,name);
 writeFileSync(alias,f.bytes);f.m.commit=other;f.m.archive=name;f.save();
 const substituted=readFileSync(f.manifest);
 f.refuse(f.run(other),/embedded commit mismatch/);
 assert.deepEqual(readFileSync(f.manifest),substituted);
 assert.deepEqual(readFileSync(alias),f.bytes);assert.deepEqual(readFileSync(f.archive),f.bytes);
 writeFileSync(f.manifest,original);rmSync(alias);
 const restored=f.run();assert.ifError(restored.error);assert.equal(restored.status,0,restored.stderr);
 assert.deepEqual(JSON.parse(restored.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
});

for(const objectFormat of ['sha1','sha256']) test(`rejects a distinct real commit with the same tree (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),original=readFileSync(f.manifest),repo=join(f.dir,'..','repo');
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 const tree=git('rev-parse','HEAD^{tree}');
 git('commit','--allow-empty','-qm','second identity');
 const second=git('rev-parse','HEAD');
 assert.notEqual(second,f.commit);assert.equal(git('rev-parse','HEAD^{tree}'),tree);
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+f.archive,second);
 const candidateBytes=readFileSync(f.archive),candidateDigest=createHash('sha256').update(candidateBytes).digest('hex');
 assert.notEqual(candidateDigest,f.sha256);
 const probe=spawnSync('git',['get-tar-commit-id'],{input:candidateBytes,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.ifError(probe.error);assert.equal(probe.status,0,probe.stderr);assert.equal(probe.stdout.trim(),second);
 f.m.bytes=candidateBytes.length;f.m.sha256=candidateDigest;f.save();
 const manifest=readFileSync(f.manifest);
 f.refuse(f.run(f.commit,candidateDigest),/embedded commit mismatch/);
 assert.deepEqual(readFileSync(f.archive),candidateBytes);assert.deepEqual(readFileSync(f.manifest),manifest);
 const alias='EmergMesh-'+second+'.tar',aliasPath=join(f.dir,alias);
 writeFileSync(aliasPath,candidateBytes);f.m.commit=second;f.m.archive=alias;f.save();
 const valid=f.run(second,candidateDigest);assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:second,sha256:candidateDigest,bytes:candidateBytes.length});
 writeFileSync(f.archive,f.bytes);writeFileSync(f.manifest,original);rmSync(aliasPath);
 const restored=f.run();assert.ifError(restored.error);assert.equal(restored.status,0,restored.stderr);
 assert.deepEqual(JSON.parse(restored.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
});

for(const objectFormat of ['sha1','sha256']) test(`annotated tag archives require the peeled commit, not the tag object (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),repo=join(f.dir,'..','repo');
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('-c','tag.gpgSign=false','tag','-a','fixture-tag','-m','fixture tag',f.commit);
 const tag=git('rev-parse','refs/tags/fixture-tag');
 assert.equal(git('cat-file','-t',tag),'tag');assert.notEqual(tag,f.commit);
 assert.equal(git('rev-parse','refs/tags/fixture-tag^{commit}'),f.commit);
 const tagName='EmergMesh-'+tag+'.tar',tagPath=join(f.dir,tagName);
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+tagPath,'refs/tags/fixture-tag');
 const bytes=readFileSync(tagPath),sha256=createHash('sha256').update(bytes).digest('hex');
 const probe=spawnSync('git',['get-tar-commit-id'],{input:bytes,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.ifError(probe.error);assert.equal(probe.status,0,probe.stderr);assert.equal(probe.stdout.trim(),f.commit);
 f.m.commit=tag;f.m.archive=tagName;f.m.bytes=bytes.length;f.m.sha256=sha256;f.save();
 const rejectedManifest=readFileSync(f.manifest);
 f.refuse(f.run(tag,sha256),/embedded commit mismatch/);
 assert.deepEqual(readFileSync(tagPath),bytes);assert.deepEqual(readFileSync(f.manifest),rejectedManifest);
 writeFileSync(f.archive,bytes);f.m.commit=f.commit;f.m.archive='EmergMesh-'+f.commit+'.tar';f.save();
 const acceptedManifest=readFileSync(f.manifest),valid=f.run(f.commit,sha256);
 assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256,bytes:bytes.length});
 assert.deepEqual(readFileSync(f.archive),bytes);assert.deepEqual(readFileSync(f.manifest),acceptedManifest);
 assert.deepEqual(readFileSync(tagPath),bytes);
});

for(const objectFormat of ['sha1','sha256']) test(`nested annotated tags cannot substitute any intermediate object ID (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),repo=join(f.dir,'..','repo');
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('-c','tag.gpgsign=false','tag','-a','inner','-m','inner fixture',f.commit);
 git('-c','tag.gpgsign=false','-c','advice.nestedTag=false','tag','-a','outer','-m','outer fixture','refs/tags/inner');
 const inner=git('rev-parse','refs/tags/inner'),outer=git('rev-parse','refs/tags/outer');
 assert.equal(new Set([inner,outer,f.commit]).size,3);
 assert.equal(git('cat-file','-t',inner),'tag');assert.equal(git('cat-file','-t',outer),'tag');
 assert.equal(git('rev-parse','refs/tags/outer^{}'),f.commit);
 assert.equal(git('cat-file','-p',outer).split('\n')[0],'object '+inner);
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+f.archive,'refs/tags/outer');
 const bytes=readFileSync(f.archive),sha256=createHash('sha256').update(bytes).digest('hex');
 const probe=spawnSync('git',['get-tar-commit-id'],{input:bytes,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.ifError(probe.error);assert.equal(probe.status,0,probe.stderr);assert.equal(probe.stdout.trim(),f.commit);
 f.m.bytes=bytes.length;f.m.sha256=sha256;
 for(const tag of [inner,outer]){
  const name='EmergMesh-'+tag+'.tar',path=join(f.dir,name);
  writeFileSync(path,bytes);f.m.commit=tag;f.m.archive=name;f.save();
  const manifest=readFileSync(f.manifest);
  f.refuse(f.run(tag,sha256),/embedded commit mismatch/);
  assert.deepEqual(readFileSync(path),bytes);assert.deepEqual(readFileSync(f.manifest),manifest);
 }
 f.m.commit=f.commit;f.m.archive='EmergMesh-'+f.commit+'.tar';f.save();
 const manifest=readFileSync(f.manifest),valid=f.run(f.commit,sha256);
 assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256,bytes:bytes.length});
 assert.deepEqual(readFileSync(f.archive),bytes);assert.deepEqual(readFileSync(f.manifest),manifest);
 for(const tag of [inner,outer])assert.deepEqual(readFileSync(join(f.dir,'EmergMesh-'+tag+'.tar')),bytes);
});

for(const objectFormat of ['sha1','sha256']) test(`annotated tree tags are not commit evidence (${objectFormat})`,t=>{
 const f=fixture(t,objectFormat),repo=join(f.dir,'..','repo');
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 const tree=git('rev-parse','HEAD^{tree}');
 git('-c','tag.gpgsign=false','tag','-a','tree-tag','-m','tree fixture',tree);
 const tag=git('rev-parse','refs/tags/tree-tag');
 assert.equal(git('cat-file','-t',tag),'tag');
 assert.equal(git('rev-parse','refs/tags/tree-tag^{}'),tree);
 assert.equal(git('cat-file','-t',tree),'tree');
 assert.equal(new Set([tag,tree,f.commit]).size,3);
 const path=join(f.dir,'EmergMesh-'+tag+'.tar');
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+path,'refs/tags/tree-tag');
 const bytes=readFileSync(path),sha256=createHash('sha256').update(bytes).digest('hex');
 const probe=spawnSync('git',['get-tar-commit-id'],{input:bytes,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.ifError(probe.error);assert.notEqual(probe.status,0);assert.equal(probe.stdout,'');
 const original=readFileSync(f.manifest);
 for(const claimed of [tag,tree,f.commit]){
  const name='EmergMesh-'+claimed+'.tar',candidate=join(f.dir,name);
  writeFileSync(candidate,bytes);Object.assign(f.m,{commit:claimed,archive:name,bytes:bytes.length,sha256});f.save();
  const manifest=readFileSync(f.manifest);
  f.refuse(f.run(claimed,sha256),/get-tar-commit-id|embedded commit mismatch/);
  assert.deepEqual(readFileSync(candidate),bytes);assert.deepEqual(readFileSync(f.manifest),manifest);
 }
 writeFileSync(f.archive,f.bytes);writeFileSync(f.manifest,original);
 const valid=f.run();assert.ifError(valid.error);assert.equal(valid.status,0,valid.stderr);
 assert.deepEqual(JSON.parse(valid.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(f.manifest),original);
});
