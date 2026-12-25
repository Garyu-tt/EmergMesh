import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';

for (const objectFormat of ['sha1','sha256']) test(`exports the pinned ${objectFormat} committed tree twice from an unrelated cwd`, t => {
 const parent = realpathSync(tmpdir());
 const root = realpathSync(mkdtempSync(join(parent,'emergmesh-export-test-')));
 assert.equal(dirname(root),parent);
 t.after(() => rmSync(root,{recursive:true,force:true}));
 const repo = join(root,'fixture');
 const script = join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+objectFormat);
 git('config','core.autocrlf','false');
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 const tracked = join(repo,'tracked.txt');
 writeFileSync(tracked,'committed\n');
 git('add','tracked.txt');
 git('commit','-qm','first fixture');
 const pinned = git('rev-parse','HEAD');
 assert.match(pinned,objectFormat==='sha256'?/^[a-f0-9]{64}$/:/^[a-f0-9]{40}$/);
 writeFileSync(tracked,'later commit\n');
 git('commit','-qam','later fixture');
 writeFileSync(tracked,'dirty\n');
 writeFileSync(join(repo,'untracked.txt'),'untracked synthetic data');
 const run = (arg, entry=script, nodeArgs=[]) => spawnSync(process.execPath,[...nodeArgs,entry,arg],{
  cwd:root, encoding:'utf8', timeout:15000, windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
 });
 for (const [input,status] of [['HEAD',2],[pinned.slice(0,8),2],['0'.repeat(pinned.length),1], [git('rev-parse','HEAD:tracked.txt'),1]]) {
  const result = run(input);
  assert.ifError(result.error);
  assert.equal(result.status,status,result.stderr);
  assert.equal(result.stdout,'');
 }
 // An annotated tag is not a commit ID even when it points to the pinned commit.
 git('tag','-a','fixture-tag','-m','fixture tag',pinned);
 const tag=git('rev-parse','refs/tags/fixture-tag');
 assert.equal(git('cat-file','-t',tag),'tag');
 const beforeTag=readdirSync(root);
 const tagResult=run(tag);
 assert.ifError(tagResult.error);
 assert.equal(tagResult.status,1,tagResult.stderr);
 assert.equal(tagResult.stdout,'');
 assert.match(tagResult.stderr,/expected the exact ID of a local commit/);
 assert.deepEqual(readdirSync(root),beforeTag);
 const wrongFormat=run('0'.repeat(objectFormat==='sha1'?64:40));
 assert.ifError(wrongFormat.error);
 assert.equal(wrongFormat.status,1,wrongFormat.stderr);
 assert.equal(wrongFormat.stdout,'');
 assert.match(wrongFormat.stderr,/expected the exact ID of a local commit/);
 assert.deepEqual(readdirSync(root),beforeTag);
 const hashes = [];
 for (const mask of ['0000','0077']) {
  // Local Git configuration must not change the committed archive permissions.
  git('config','tar.umask',mask);
  const result = run(pinned);
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const {directory,...evidence} = JSON.parse(result.stdout);
  assert.equal(dirname(realpathSync(directory)),root);
  assert.deepEqual(evidence,JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8')));
  assert.equal(evidence.commit,pinned);
  assert.equal(evidence.mode,'offline-source-only');
  assert.deepEqual(readdirSync(directory).sort(),[evidence.archive,'manifest.json'].sort());
  const archive = join(directory,evidence.archive);
  const data = readFileSync(archive);
  assert.equal(evidence.bytes,data.length);
  assert.equal(createHash('sha256').update(data).digest('hex'),evidence.sha256);
  const tar = (...args) => execFileSync('tar',args,{cwd:directory,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
  assert.deepEqual(tar('-tf',evidence.archive).split(/\r?\n/),['EmergMesh/','EmergMesh/tracked.txt']);
  assert.equal(tar('-xOf',evidence.archive,'EmergMesh/tracked.txt'),'committed');
  assert.equal(git('config','--local','tar.umask'),mask);
  hashes.push(evidence.sha256);
 }
 assert.equal(hashes[0],hashes[1]);
 // Uncommitted repository/user attributes can omit committed files.
 const attrs=join(root,'user-attributes');
 writeFileSync(attrs,'tracked.txt export-ignore\n');
 git('config','core.attributesFile',attrs);
 const withUserAttrs=run(pinned);
 assert.ifError(withUserAttrs.error);
 assert.equal(withUserAttrs.status,0,withUserAttrs.stderr);
 assert.equal(JSON.parse(withUserAttrs.stdout).sha256,hashes[0]);

 const infoAttrs=join(repo,'.git','info','attributes');
 writeFileSync(infoAttrs,'tracked.txt export-ignore\n');
 const before=readdirSync(root);
 const refused=run(pinned);
 assert.ifError(refused.error);
 assert.equal(refused.status,1,refused.stderr);
 assert.equal(refused.stdout,'');
 assert.match(refused.stderr,/repository info\/attributes must be absent or empty/);
 assert.deepEqual(readdirSync(root),before);
 assert.equal(readFileSync(infoAttrs,'utf8'),'tracked.txt export-ignore\n');

 rmSync(infoAttrs);
 mkdirSync(infoAttrs);
 const directoryOverride=run(pinned);
 assert.ifError(directoryOverride.error);
 assert.equal(directoryOverride.status,1,directoryOverride.stderr);
 assert.equal(directoryOverride.stdout,'');
 assert.match(directoryOverride.stderr,/repository info\/attributes must be absent or empty/);
 assert.deepEqual(readdirSync(root),before);
 rmSync(infoAttrs,{recursive:true});

 writeFileSync(infoAttrs,'');
 const empty=run(pinned);
 assert.ifError(empty.error);
 assert.equal(empty.status,0,empty.stderr);
 assert.equal(JSON.parse(empty.stdout).sha256,hashes[0]);

 // A linked checkout must resolve the shared Git attributes file, not
 // a nonexistent .git directory below its worktree root.
 const linked=join(root,'linked checkout');
 git('worktree','add','--detach',linked,pinned);
 const linkedScript=join(linked,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(linkedScript),{recursive:true});
 copyFileSync(script,linkedScript);
 const linkedPass=run(pinned,linkedScript);
 assert.ifError(linkedPass.error);
 assert.equal(linkedPass.status,0,linkedPass.stderr);
 assert.equal(JSON.parse(linkedPass.stdout).sha256,hashes[0]);
 writeFileSync(infoAttrs,'tracked.txt export-ignore\n');
 const linkedRefused=run(pinned,linkedScript);
 assert.ifError(linkedRefused.error);
 assert.equal(linkedRefused.status,1,linkedRefused.stderr);
 assert.equal(linkedRefused.stdout,'');
 assert.match(linkedRefused.stderr,/repository info\/attributes must be absent or empty/);
 writeFileSync(infoAttrs,'');

 // Simulate Git's fully qualified path fallback (e.g. different Windows
 // volumes), while keeping actual Git archive and real filesystem checks.
 const absolutePreload=join(root,'absolute-attributes.cjs');
 writeFileSync(absolutePreload,`const cp=require('node:child_process');
 const original=cp.execFileSync;
 cp.execFileSync=(file,args,options)=>{
  if(file==='git' && args.includes('--git-path') && args.at(-1)==='info/attributes'){
   return ${JSON.stringify(infoAttrs+'\n')};
  }
  return original(file,args,options);
 };
 require('node:module').syncBuiltinESMExports();
 `);
 const absoluteRun=()=>run(pinned,linkedScript,['--require',absolutePreload]);
 const absolutePass=absoluteRun();
 assert.ifError(absolutePass.error);
 assert.equal(absolutePass.status,0,absolutePass.stderr);
 assert.equal(JSON.parse(absolutePass.stdout).sha256,hashes[0]);
 writeFileSync(infoAttrs,'tracked.txt export-ignore\n');
 const beforeAbsoluteRefusal=readdirSync(root);
 const absoluteRefused=absoluteRun();
 assert.ifError(absoluteRefused.error);
 assert.equal(absoluteRefused.status,1,absoluteRefused.stderr);
 assert.equal(absoluteRefused.stdout,'');
 assert.match(absoluteRefused.stderr,/repository info\/attributes must be absent or empty/);
 assert.deepEqual(readdirSync(root),beforeAbsoluteRefusal);
 assert.equal(readFileSync(infoAttrs,'utf8'),'tracked.txt export-ignore\n');
 writeFileSync(infoAttrs,'');

 // A malformed Git path must fail closed before any archive is created.
 const badPaths=process.platform==='win32' ? ['', '/info/attributes', 'C:info/attributes'] : [''];
 for (const bad of badPaths) {
  writeFileSync(absolutePreload,`const cp=require('node:child_process');
 const original=cp.execFileSync;
 cp.execFileSync=(file,args,options)=>{
  if(file==='git' && args.includes('--git-path') && args.at(-1)==='info/attributes'){
   return ${JSON.stringify(bad+'\n')};
  }
  return original(file,args,options);
 };
 require('node:module').syncBuiltinESMExports();
 `);
  const beforeBad=readdirSync(root);
  const refusedBad=absoluteRun();
  assert.ifError(refusedBad.error);
  assert.equal(refusedBad.status,1,refusedBad.stderr);
  assert.equal(refusedBad.stdout,'');
  assert.match(refusedBad.stderr,/expected an unambiguous repository attributes path/);
  assert.deepEqual(readdirSync(root),beforeBad);
 }

 // Mutate shared attributes after preflight, immediately before Git archive.
 // A private metadata directory must ignore the mutation, without repairing
 // or replacing the caller's attributes file.
 const racePreload=join(root,'race-attributes.cjs');
 writeFileSync(racePreload,`const cp=require('node:child_process');
 const original=cp.execFileSync;
 cp.execFileSync=(file,args,options)=>{
  if(file==='git' && args.includes('archive')){
   require('node:fs').writeFileSync(${JSON.stringify(infoAttrs)},'tracked.txt export-ignore\\n');
  }
  return original(file,args,options);
 };
 require('node:module').syncBuiltinESMExports();
 `);
 const raced=run(pinned,linkedScript,['--require',racePreload]);
 assert.ifError(raced.error);
 assert.equal(raced.status,0,raced.stderr);
 const raceEvidence=JSON.parse(raced.stdout);
 assert.equal(raceEvidence.sha256,hashes[0]);
 assert.equal(readFileSync(infoAttrs,'utf8'),'tracked.txt export-ignore\n');
 assert.deepEqual(readdirSync(raceEvidence.directory).sort(),[raceEvidence.archive,'manifest.json'].sort());
 const afterRace=run(pinned,linkedScript);
 assert.ifError(afterRace.error);
 assert.equal(afterRace.status,1,afterRace.stderr);
 assert.equal(afterRace.stdout,'');
 assert.match(afterRace.stderr,/repository info\/attributes must be absent or empty/);
 writeFileSync(infoAttrs,'');

 // Committed .gitattributes remain authoritative.
 writeFileSync(join(repo,'.gitattributes'),'tracked.txt export-ignore\n');
 git('add','.gitattributes');git('commit','-qm','committed attributes');
 const committed=run(git('rev-parse','HEAD'));
 assert.ifError(committed.error);
 assert.equal(committed.status,0,committed.stderr);
 const exported=JSON.parse(committed.stdout);
 const entries=execFileSync('tar',['-tf',exported.archive],{cwd:exported.directory,encoding:'utf8',timeout:10000,windowsHide:true}).trim().split(/\r?\n/);
 assert.deepEqual(entries,['EmergMesh/','EmergMesh/.gitattributes']);
 // A newer committed attributes file must not affect an older export.
 const historical=run(pinned);
 assert.ifError(historical.error);
 assert.equal(historical.status,0,historical.stderr);
 const historicalEvidence=JSON.parse(historical.stdout);
 assert.equal(historicalEvidence.sha256,hashes[0]);
 assert.equal(historicalEvidence.commit,pinned);
 assert.equal(execFileSync('tar',['-xOf',historicalEvidence.archive,'EmergMesh/tracked.txt'],
  {cwd:historicalEvidence.directory,encoding:'utf8',timeout:10000,windowsHide:true}).trim(),'committed');
});

test('refuses an extracted source nested inside an unrelated Git checkout', t => {
 const root = realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-export-parent-')));
 t.after(() => rmSync(root,{recursive:true,force:true}));
 const repo = join(root,'outer');
 const script = join(repo,'extracted','tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q');
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 writeFileSync(join(repo,'unrelated.txt'),'unrelated synthetic data');
 git('add','unrelated.txt');
 git('commit','-qm','outer fixture');
 const commit = git('rev-parse','HEAD');
 const before = readdirSync(root);
 const result = spawnSync(process.execPath,[script,commit],{
  cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
 });
 assert.ifError(result.error);
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/expected a Git checkout rooted at the tool directory/);
 assert.deepEqual(readdirSync(root),before);
});

test('times out a SIGTERM-ignoring archive process and removes partial evidence', {skip:process.platform !== 'linux'}, t => {
 const root = realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-export-timeout-')));
 t.after(() => rmSync(root,{recursive:true,force:true}));
 const repo = join(root,'fixture');
 const script = join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000}).trim();
 git('init','-q');
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 git('commit','--allow-empty','-qm','timeout fixture');
 const commit = git('rev-parse','HEAD');
 const bin = join(root,'bin');
 mkdirSync(bin);
 writeFileSync(join(bin,'git'),`#!/usr/bin/env node
const {writeFileSync} = require('node:fs');
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('archive')) {
 process.on('SIGTERM', () => writeFileSync(process.env.FIXTURE_TERM,'term'));
 writeFileSync(args.find(a => a.startsWith('--output=')).slice(9),'partial');
 writeFileSync(process.env.FIXTURE_STARTED,'started');
 setTimeout(() => process.exit(1),2500);
} else {
 const child = spawnSync('git',args,{stdio:'inherit',env:{...process.env,PATH:process.env.FIXTURE_PATH}});
 process.exit(child.status ?? 1);
}
`,{mode:0o755});
 // Shorten only the archive call for this test; assert its real budget first.
 const preload = join(root,'short-timeout.cjs');
 writeFileSync(preload,`const cp = require('node:child_process');
const original = cp.execFileSync;
cp.execFileSync = (file,args,options) => {
 if (file === 'git' && args.includes('archive')) {
  require('node:assert/strict').equal(options.timeout,30000);
  options = {...options,timeout:1000};
 }
 return original(file,args,options);
};
require('node:module').syncBuiltinESMExports();
`);
 const started = join(root,'started');
 const term = join(root,'term');
 const before = readdirSync(root);
 const result = spawnSync(process.execPath,['--require',preload,script,commit],{
  cwd:root,encoding:'utf8',timeout:10000,killSignal:'SIGKILL',
  env:{...process.env,PATH:bin+':'+process.env.PATH,FIXTURE_PATH:process.env.PATH,
   FIXTURE_STARTED:started,FIXTURE_TERM:term,TMPDIR:root,TEMP:root,TMP:root}
 });
 assert.ifError(result.error);
 assert.equal(result.status,1,result.stderr);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/ETIMEDOUT/);
 assert.equal(readFileSync(started,'utf8'),'started');
 assert.deepEqual(readdirSync(root).sort(),[...before,'started'].sort());
});

// Two commits with identical trees still have distinct archive provenance.
for (const format of ['sha1','sha256']) test(`exports empty ${format} trees with exact commit provenance`, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-empty-tree-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture with spaces');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 git('commit','--allow-empty','-qm','empty first');
 const first=git('rev-parse','HEAD');
 git('commit','--allow-empty','-qm','empty second');
 const second=git('rev-parse','HEAD');
 assert.notEqual(first,second);
 assert.equal(git('rev-parse',first+'^{tree}'),git('rev-parse',second+'^{tree}'));
 const hashes=[];
 for(const commit of [first,second,first]){
  const result=spawnSync(process.execPath,[script,commit],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const {directory,...evidence}=JSON.parse(result.stdout);
  const archive=join(directory,evidence.archive);
  const data=readFileSync(archive);
  assert.equal(evidence.commit,commit);
  assert.deepEqual(evidence,JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8')));
  assert.equal(evidence.bytes,data.length);
  assert.equal(evidence.sha256,createHash('sha256').update(data).digest('hex'));
  assert.equal(execFileSync('git',['get-tar-commit-id'],{input:data,encoding:'utf8',timeout:10000}).trim(),commit);
  assert.equal(execFileSync('tar',['-tf',archive],{encoding:'utf8',timeout:10000}).trim(),'EmergMesh/');
  hashes.push(evidence.sha256);
 }
 assert.notEqual(hashes[0],hashes[1]);
 assert.equal(hashes[0],hashes[2]);
});

// Binary payloads and nested paths are part of the pinned tree, not the worktree.
for (const format of ['sha1','sha256']) test('exports exact binary bytes and nested paths in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-binary-tree-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','core.autocrlf','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 const name='nested directory/payload.bin';
 const payload=Buffer.from([0,255,13,10,128,1,0,42]);
 mkdirSync(join(repo,'nested directory'));
 writeFileSync(join(repo,name),payload);
 git('add','--',name);
 git('commit','-qm','binary fixture');
 const pinned=git('rev-parse','HEAD');
 writeFileSync(join(repo,name),Buffer.from([9,8,7]));
 git('add','--',name);
 const result=spawnSync(process.execPath,[script,pinned],{
  cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
 });
 assert.ifError(result.error);
 assert.equal(result.status,0,result.stderr);
 const evidence=JSON.parse(result.stdout);
 const archive=join(evidence.directory,evidence.archive);
 const member='EmergMesh/'+name;
 const tar=(...args)=>execFileSync('tar',args,{timeout:10000,windowsHide:true});
 assert.deepEqual(tar('-tf',archive).toString('utf8').trim().split(/\r?\n/),
  ['EmergMesh/','EmergMesh/nested directory/',member]);
 assert.deepEqual(tar('-xOf',archive,member),payload);
 assert.deepEqual(readFileSync(join(repo,name)),Buffer.from([9,8,7]));
 assert.equal(git('diff','--cached','--name-only'),name);
 assert.equal(evidence.commit,pinned);
 assert.equal(evidence.sha256,createHash('sha256').update(readFileSync(archive)).digest('hex'));
});

// Executability comes from the pinned Git tree, not the current index.
for (const format of ['sha1','sha256']) test('preserves pinned executable mode in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-mode-tree-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','core.filemode','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 writeFileSync(join(repo,'run.sh'),'echo fixture\n');
 writeFileSync(join(repo,'plain.txt'),'fixture\n');
 git('add','run.sh','plain.txt');
 git('update-index','--chmod=+x','run.sh');
 git('update-index','--chmod=-x','plain.txt');
 git('commit','-qm','fixture modes');
 const pinned=git('rev-parse','HEAD');
 git('update-index','--chmod=-x','run.sh');
 git('update-index','--chmod=+x','plain.txt');
 const result=spawnSync(process.execPath,[script,pinned],{
  cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
 });
 assert.ifError(result.error);
 assert.equal(result.status,0,result.stderr);
 const evidence=JSON.parse(result.stdout);
 const archive=join(evidence.directory,evidence.archive);
 const listing=execFileSync('tar',['-tvf',archive],{encoding:'utf8',timeout:10000,windowsHide:true});
 const lines=listing.trimEnd().split(/\r?\n/);
 for(const [name,mode] of [['run.sh','-rwxrwxr-x'],['plain.txt','-rw-rw-r--']]){
  const matches=lines.filter(line=>line.endsWith('EmergMesh/'+name));
  assert.equal(matches.length,1,listing);
  assert.equal(matches[0].slice(0,10),mode,listing);
 }
 assert.match(git('ls-files','--stage','run.sh'),/^100644 /);
 assert.match(git('ls-files','--stage','plain.txt'),/^100755 /);
 assert.equal(evidence.commit,pinned);
});

// Export substitution must use the requested commit, including historic revisions.
for (const format of ['sha1','sha256']) test('substitutes pinned commit metadata in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-subst-tree-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','core.autocrlf','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 const placeholder='$Format:%H$\n';
 writeFileSync(join(repo,'.gitattributes'),'revision.txt export-subst\n');
 writeFileSync(join(repo,'revision.txt'),placeholder);
 git('add','.gitattributes','revision.txt');
 git('commit','-qm','first revision');
 const first=git('rev-parse','HEAD');
 git('commit','--allow-empty','-qm','second revision');
 const second=git('rev-parse','HEAD');
 const hashes=[];
 for(const commit of [first,second,first]){
  const result=spawnSync(process.execPath,[script,commit],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const evidence=JSON.parse(result.stdout);
  const archive=join(evidence.directory,evidence.archive);
  assert.equal(execFileSync('tar',['-xOf',archive,'EmergMesh/revision.txt'],
   {encoding:'utf8',timeout:10000,windowsHide:true}),commit+'\n');
  assert.equal(evidence.commit,commit);
  hashes.push(evidence.sha256);
 }
 assert.notEqual(hashes[0],hashes[1]);
 assert.equal(hashes[0],hashes[2]);
 assert.equal(readFileSync(join(repo,'revision.txt'),'utf8'),placeholder);
});

// Git archive must preserve long UTF-8 member names and pinned file contents.
for (const format of ['sha1','sha256']) test('preserves long UTF-8 archive names in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-name-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','core.autocrlf','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 const name='каталог-'+ 'x'.repeat(100)+'.txt';
 const payload=Buffer.from('Історичний вміст\n','utf8');
 writeFileSync(join(repo,name),payload);
 git('add','--',name);
 git('commit','-qm','long UTF-8 member');
 const pinned=git('rev-parse','HEAD');
 writeFileSync(join(repo,name),'changed');
 const hashes=[];
 for(const quote of ['true','false']){
  git('config','core.quotePath',quote);
  const result=spawnSync(process.execPath,[script,pinned],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const evidence=JSON.parse(result.stdout);
  const archive=join(evidence.directory,evidence.archive);
  assert.equal(evidence.commit,pinned);
  assert.deepEqual(execFileSync('tar',['-xOf',archive,'EmergMesh/'+name],
   {timeout:10000,windowsHide:true}),payload);
  assert.equal(evidence.sha256,createHash('sha256').update(readFileSync(archive)).digest('hex'));
  hashes.push(evidence.sha256);
 }
 assert.equal(hashes[0],hashes[1]);
 assert.equal(readFileSync(join(repo,name),'utf8'),'changed');
});

// Packed object storage must not change the archive produced for a pinned revision.
for (const format of ['sha1','sha256']) test('exports the same pinned tree after repacking '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-packed-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture');
 const script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 writeFileSync(join(repo,'payload.txt'),'pinned content\n');
 git('add','payload.txt');
 git('commit','-qm','fixture');
 const pinned=git('rev-parse','HEAD');
 const run=()=>{
  const result=spawnSync(process.execPath,[script,pinned],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const {directory,archive,...manifest}=JSON.parse(result.stdout);
  const bytes=readFileSync(join(directory,archive));
  assert.equal(manifest.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(manifest.commit,pinned);
  return {bytes,manifest};
 };
 const before=run();
 git('repack','-ad');
 git('prune-packed');
 assert.ok(readdirSync(join(repo,'.git','objects','pack')).some(name=>name.endsWith('.pack')));
 assert.deepEqual(run(),before);
});

// A linked worktree and its primary checkout must export the same pinned tree.
for (const format of ['sha1','sha256']) test('exports identical archives from linked worktrees in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-worktree-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'primary'), linked=join(root,'linked checkout');
 mkdirSync(join(repo,'tools'),{recursive:true});
 const script='tools/export-offline-candidate.mjs';
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),join(repo,script));
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','core.autocrlf','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 writeFileSync(join(repo,'payload.txt'),'pinned payload\n');
 git('add','payload.txt',script);
 git('commit','-qm','fixture');
 const pinned=git('rev-parse','HEAD');
 git('worktree','add','--detach',linked,pinned);
 writeFileSync(join(linked,'payload.txt'),'working copy only\n');
 const run=cwd=>{
  const result=spawnSync(process.execPath,[join(cwd,script),pinned],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const {directory,...manifest}=JSON.parse(result.stdout);
  const bytes=readFileSync(join(directory,manifest.archive));
  assert.equal(manifest.commit,pinned);
  assert.equal(manifest.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(manifest,JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8')));
  return {manifest,bytes};
 };
 assert.deepEqual(run(linked),run(repo));
 assert.equal(readFileSync(join(linked,'payload.txt'),'utf8'),'working copy only\n');
 assert.equal(readFileSync(join(repo,'payload.txt'),'utf8'),'pinned payload\n');
});


// Archive permission policy is fixed by the exporter, not the source checkout.
for (const format of ['sha1','sha256']) test('archive permission policy is independent of source tar.umask in '+format, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-tar-mode-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture'), script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q','--object-format='+format);
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 writeFileSync(join(repo,'payload.txt'),'fixture\n');
 git('add','payload.txt');
 git('commit','-qm','fixture');
 const pinned=git('rev-parse','HEAD');
 const archives=[];
 for(const mask of ['0077','0000']){
  git('config','tar.umask',mask);
  const result=spawnSync(process.execPath,[script,pinned],{
   cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,
   env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
  const evidence=JSON.parse(result.stdout);
  const archive=join(evidence.directory,evidence.archive);
  const bytes=readFileSync(archive);
  assert.equal(evidence.commit,pinned);
  assert.equal(evidence.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(git('config','tar.umask'),mask);
  archives.push(bytes);
 }
 assert.deepEqual(archives[0],archives[1]);
});
