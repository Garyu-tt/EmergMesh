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

// Fail closed after allocating an export directory, both before and after
// private Git metadata is removed. Use actual Git for the positive controls.
for (const objectFormat of ['sha1','sha256']) test(`removes partial ${objectFormat} exports after archive failure or wrong embedded commit`, t => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'emergmesh-export-failure-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'fixture'), script=join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
 const git=(...args)=>execFileSync('git',args,{cwd:repo,env:gitEnv,encoding:'utf8',timeout:10000}).trim();
 git('init','-q','--template=','--object-format='+objectFormat);
 git('config','user.name','Offline test');git('config','user.email','fixture@example.invalid');
 git('config','commit.gpgsign','false');
 const tracked=join(repo,'tracked.txt');
 writeFileSync(tracked,'first\n');git('add','tracked.txt');git('commit','-qm','first');
 const pinned=git('rev-parse','HEAD');
 writeFileSync(tracked,'second\n');git('commit','-qam','second');
 const other=git('rev-parse','HEAD');
 const preload=join(root,'archive-failure.cjs');
 const run=(mode)=>spawnSync(process.execPath,[...(mode?['--require',preload]:[]),script,pinned],{
  cwd:root,env:{...gitEnv,TMPDIR:root,TEMP:root,TMP:root,FIXTURE_MODE:mode||''},
  encoding:'utf8',timeout:15000,windowsHide:true
 });
 writeFileSync(preload,`const cp=require('node:child_process');
const fs=require('node:fs');
const original=cp.execFileSync;
cp.execFileSync=(file,args,options)=>{
 if(file==='git' && args.includes('archive')){
  if(process.env.FIXTURE_MODE==='partial'){
   fs.writeFileSync(args.find(a=>a.startsWith('--output=')).slice(9),'partial archive');
   return original(file,[...args.slice(0,-1),'--invalid-fixture-option'],options);
  }
  if(process.env.FIXTURE_MODE==='wrong-commit'){
   return original(file,[...args.slice(0,-1),${JSON.stringify(other)}],options);
  }
 }
 return original(file,args,options);
};
require('node:module').syncBuiltinESMExports();
`);
 const control=run();
 assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
 const first=JSON.parse(control.stdout);
 assert.equal(first.commit,pinned);
 for(const [mode,diagnostic] of [['partial',/invalid-fixture-option/],['wrong-commit',/archive commit does not match the requested commit/]]){
  const before=readdirSync(root).sort();
  const rejected=run(mode);
  assert.ifError(rejected.error);assert.equal(rejected.signal,null);
  assert.equal(rejected.status,1,rejected.stderr);assert.equal(rejected.stdout,'');
  assert.match(rejected.stderr,diagnostic);
  assert.deepEqual(readdirSync(root).sort(),before);
  assert.equal(git('rev-parse','HEAD'),other);
  assert.equal(readFileSync(tracked,'utf8'),'second\n');
  assert.equal(createHash('sha256').update(readFileSync(join(first.directory,first.archive))).digest('hex'),first.sha256);
 }
 const repeat=run();
 assert.ifError(repeat.error);assert.equal(repeat.status,0,repeat.stderr);
 const last=JSON.parse(repeat.stdout);
 assert.equal(last.commit,pinned);assert.equal(last.sha256,first.sha256);
});
