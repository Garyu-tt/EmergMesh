import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

for(const [format,redirect] of [['sha1',false],['sha1',true],['sha256',true]])
test('exported '+format+' evidence verifies from an independent copied directory'+(redirect?' with caller Git overrides':''),t=>{
 const temp=realpathSync(tmpdir());
 const prefix='emergmesh-candidate-roundtrip-';
 const root=realpathSync(mkdtempSync(join(temp,prefix)));
 assert.equal(dirname(root),temp);
 assert.ok(basename(root).startsWith(prefix));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),copy=join(root,'copy'),tools=join(repo,'tools');
 mkdirSync(tools,{recursive:true});mkdirSync(copy);
 const exporter=join(tools,'export-offline-candidate.mjs');
 const verifier=fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),exporter);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);git('config','user.name','Offline test');git('config','user.email','fixture@example.invalid');git('config','commit.gpgsign','false');
 writeFileSync(join(repo,'fixture.txt'),'synthetic\n');git('add','fixture.txt');git('commit','-qm','candidate');
 const commit=git('rev-parse','HEAD');
 assert.equal(commit.length,format==='sha1'?40:64);
 // The requested commit, rather than HEAD, index or working tree, defines the export.
 writeFileSync(join(repo,'fixture.txt'),'later commit\n');git('add','fixture.txt');git('commit','-qm','later');
 writeFileSync(join(repo,'fixture.txt'),'staged edit\n');git('add','fixture.txt');
 writeFileSync(join(repo,'fixture.txt'),'unstaged edit\n');
 writeFileSync(join(repo,'untracked.txt'),'untracked\n');
 const head=git('rev-parse','HEAD'),status=git('status','--porcelain');
 assert.notEqual(head,commit);
 // Neither tool may use caller-selected Git repository or object paths.
 const overrides=redirect?{GIT_DIR:join(root,'missing.git'),GIT_WORK_TREE:copy,
  GIT_OBJECT_DIRECTORY:join(root,'missing-objects'),GIT_INDEX_FILE:join(root,'missing-index')}:{};
 const run=(script,args)=>spawnSync(process.execPath,[script,...args],{cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,env:{...process.env,...overrides,TMPDIR:root,TEMP:root,TMP:root}});
 const exported=run(exporter,[commit]);
 assert.ifError(exported.error);assert.equal(exported.status,0,exported.stderr);
 const evidence=JSON.parse(exported.stdout);
 const name='EmergMesh-'+commit+'.tar';
 assert.equal(evidence.archive,name);
 const exportedDirectory=realpathSync(evidence.directory);
 assert.equal(dirname(exportedDirectory),root);
 assert.ok(basename(exportedDirectory).startsWith('emergmesh-'));
 assert.notEqual(exportedDirectory,repo);
 assert.notEqual(exportedDirectory,copy);
 const bytes=readFileSync(join(exportedDirectory,name));
 const trustedDigest=createHash('sha256').update(bytes).digest('hex');
 const archivePath=join(exportedDirectory,name);
 const tar=(...args)=>execFileSync('tar',args,{cwd:root,encoding:'utf8',timeout:10000,windowsHide:true});
 assert.deepEqual(tar('-tf',archivePath).trim().split(/\r?\n/),['EmergMesh/','EmergMesh/fixture.txt']);
 assert.equal(tar('-xOf',archivePath,'EmergMesh/fixture.txt'),'synthetic\n');
 assert.equal(git('rev-parse','HEAD'),head);
 assert.equal(git('status','--porcelain'),status);
 assert.equal(readFileSync(join(repo,'fixture.txt'),'utf8'),'unstaged edit\n');
 assert.equal(git('show',':fixture.txt'),'staged edit');
 assert.equal(readFileSync(join(repo,'untracked.txt'),'utf8'),'untracked\n');
 assert.equal(evidence.sha256,trustedDigest);
 for(const file of [name,'manifest.json'])copyFileSync(join(exportedDirectory,file),join(copy,file));
 rmSync(exportedDirectory,{recursive:true,force:true});
 const copiedManifest=readFileSync(join(copy,'manifest.json'));
 const verified=run(verifier,[copy,commit,trustedDigest]);
 assert.ifError(verified.error);assert.equal(verified.status,0,verified.stderr);
 assert.deepEqual(JSON.parse(verified.stdout),{version:1,mode:'offline-source-verification',commit,sha256:trustedDigest,bytes:bytes.length});
 // Repeated verification is deterministic and read-only for the copied evidence.
 const repeated=run(verifier,[copy,commit,trustedDigest]);
 assert.ifError(repeated.error);assert.equal(repeated.status,0,repeated.stderr);
 assert.deepEqual(JSON.parse(repeated.stdout),JSON.parse(verified.stdout));
 assert.deepEqual(readdirSync(copy).sort(),[name,'manifest.json'].sort());
 assert.deepEqual(readFileSync(join(copy,name)),bytes);
 assert.deepEqual(readFileSync(join(copy,'manifest.json')),copiedManifest);
 const altered=Buffer.from(bytes);altered[altered.length-1]^=1;
 writeFileSync(join(copy,name),altered);
 const refused=run(verifier,[copy,commit,trustedDigest]);
 assert.ifError(refused.error);assert.equal(refused.status,1,refused.stderr);
 assert.equal(refused.stdout,'');assert.match(refused.stderr,/digest mismatch/);
});
