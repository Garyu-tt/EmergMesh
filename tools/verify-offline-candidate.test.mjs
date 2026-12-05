import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));
function fixture(t) {
 const root = mkdtempSync(join(tmpdir(),'emergmesh-verify-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),dir=join(root,'copy');
 mkdirSync(repo);mkdirSync(dir);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q');git('config','user.name','Offline test');git('config','user.email','fixture@example.invalid');git('config','commit.gpgsign','false');git('config','core.autocrlf','false');
 writeFileSync(join(repo,'tracked.txt'),'synthetic\n');git('add','tracked.txt');git('commit','-qm','fixture');
 const commit=git('rev-parse','HEAD'),name='EmergMesh-'+commit+'.tar',archive=join(dir,name);
 git('archive','--format=tar','--prefix=EmergMesh/','--output='+archive,commit);
 const bytes=readFileSync(archive),sha256=createHash('sha256').update(bytes).digest('hex');
 const m={version:1,mode:'offline-source-only',commit,archive:name,bytes:bytes.length,sha256};
 const manifest=join(dir,'manifest.json');
 const save=()=>writeFileSync(manifest,JSON.stringify(m));save();
 const run=(c=commit,h=sha256)=>spawnSync(process.execPath,[script,dir,c,h],{cwd:root,encoding:'utf8',timeout:15000,windowsHide:true});
 const refuse=(r,pattern,status=1)=>{assert.ifError(r.error);assert.equal(r.status,status,r.stderr);assert.equal(r.stdout,'');assert.match(r.stderr,pattern);};
 return {dir,archive,bytes,m,manifest,save,run,refuse,commit,sha256};
}
test('verifies a copied candidate without extraction or modification',t=>{
 const f=fixture(t),before=readFileSync(f.manifest),r=f.run();
 assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit:f.commit,sha256:f.sha256,bytes:f.bytes.length});
 assert.deepEqual(readFileSync(f.archive),f.bytes);assert.deepEqual(readFileSync(f.manifest),before);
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

test('refuses POSIX FIFO and symlink substitution during candidate open',{skip:process.platform!=='linux'},t=>{
 const f=fixture(t),preload=join(f.dir,'substitute.mjs');
 for(const path of [f.manifest,f.archive]){
  const before=readFileSync(path),saved=path+'.saved';
  for(const kind of ['fifo','symlink']){
   writeFileSync(preload,`
import fs from 'node:fs/promises';
import {renameSync,symlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.open,target=${JSON.stringify(path)},saved=${JSON.stringify(saved)};
fs.open=async function(path,...args){
 if(path===target){
  renameSync(target,saved);
  if(${JSON.stringify(kind)}==='fifo')execFileSync('mkfifo',[target]);
  else symlinkSync(saved,target);
 }
 return original.call(this,path,...args);
};
syncBuiltinESMExports();
`);
   const normal=f.run();assert.ifError(normal.error);assert.equal(normal.status,0,normal.stderr);
   try{
    f.refuse(f.run(undefined,undefined,{args:['--import',pathToFileURL(preload).href]}),
     kind==='fifo'?/file changed/:/ELOOP/);
    assert.deepEqual(readFileSync(saved),before);
    assert.ok(kind==='fifo'?lstatSync(path).isFIFO():lstatSync(path).isSymbolicLink());
    assert.deepEqual(readFileSync(path===f.manifest?f.archive:f.manifest),path===f.manifest?f.bytes:Buffer.from(JSON.stringify(f.m)));
   }finally{
    if(existsSync(saved)){rmSync(path,{force:true});renameSync(saved,path);}
   }
  }
 }
 const restored=f.run();assert.ifError(restored.error);assert.equal(restored.status,0,restored.stderr);
});
