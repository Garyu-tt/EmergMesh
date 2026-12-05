import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, symlinkSync, readlinkSync} from 'node:fs';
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
 const fixtureEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const git = (...args) => execFileSync('git',args,{cwd:repo,env:fixtureEnv,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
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
 const run = (arg, entry=script, nodeArgs=[], gitEnv={}) => spawnSync(process.execPath,[...nodeArgs,entry,arg],{
  cwd:root, encoding:'utf8', timeout:15000, windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root,...gitEnv}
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
 // A full-width tag ID or an ID from the other object format is not a commit.
 git('tag','--no-sign','-a','fixture-tag','-m','fixture tag',pinned);
 const tag=git('rev-parse','refs/tags/fixture-tag');
 assert.equal(git('cat-file','-t',tag),'tag');
 const tree=git('rev-parse',pinned+'^{tree}');
 const blob=git('rev-parse',pinned+':tracked.txt');
 assert.equal(git('cat-file','-t',tree),'tree');
 assert.equal(git('cat-file','-t',blob),'blob');
 for (const invalid of [tag,tree,blob,'0'.repeat(pinned.length===40?64:40)]) {
  const beforeInvalid=readdirSync(root);
  const rejected=run(invalid);
  assert.ifError(rejected.error);
  assert.equal(rejected.status,1,rejected.stderr);
  assert.equal(rejected.stdout,'');
  assert.match(rejected.stderr,/expected the exact ID of a local commit/);
  assert.deepEqual(readdirSync(root),beforeInvalid);
 }

 // Replace refs and inherited GIT_* selectors must not substitute another tree.
 const replacement=git('rev-parse','HEAD');
 git('replace',pinned,replacement);
 assert.equal(git('show',pinned+':tracked.txt'),'later commit');
 const overridden=run(pinned,script,[],{
  GIT_DIR:join(root,'missing-git-dir'), GIT_WORK_TREE:root,
  GIT_OBJECT_DIRECTORY:join(root,'missing-objects')
 });
 assert.ifError(overridden.error);
 assert.equal(overridden.status,0,overridden.stderr);
 const overrideEvidence=JSON.parse(overridden.stdout);
 assert.equal(overrideEvidence.commit,pinned);
 assert.equal(overrideEvidence.sha256,hashes[0]);
 assert.equal(git('rev-parse','refs/replace/'+pinned),replacement);
 git('replace','-d',pinned);
 // A separate caller-config probe must fail ordinary Git, not be masked by -c tar.umask.
 const poisonedConfig={GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.abbrev',GIT_CONFIG_VALUE_0:'not-a-number'};
 const ordinary=spawnSync('git',['-c','core.attributesFile=','rev-parse','--is-inside-work-tree','--show-prefix'],{
  cwd:repo,env:{...fixtureEnv,...poisonedConfig},encoding:'utf8',timeout:10000,windowsHide:true
 });
 assert.ifError(ordinary.error);
 assert.notEqual(ordinary.status,0);
 const configOverride=run(pinned,script,[],poisonedConfig);
 assert.ifError(configOverride.error);
 assert.equal(configOverride.status,0,configOverride.stderr);
 const configEvidence=JSON.parse(configOverride.stdout);
 assert.equal(configEvidence.commit,pinned);
 assert.equal(configEvidence.sha256,hashes[0]);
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

 // A symlink is not an ordinary empty attributes file, even if its target
 // is empty or missing. Do not modify the link or its target on refusal.
 // Windows symlink privileges vary by runner; the ordinary-file checks above
 // still run there.
 if (process.platform !== 'win32') {
  rmSync(infoAttrs);
  const target=join(root,'attributes-target');
  writeFileSync(target,'');
  for (const destination of [target,join(root,'missing-attributes-target')]) {
   symlinkSync(destination,infoAttrs);
   const beforeLink=readdirSync(root);
   const rejected=run(pinned);
   assert.ifError(rejected.error);
   assert.equal(rejected.status,1,rejected.stderr);
   assert.equal(rejected.stdout,'');
   assert.match(rejected.stderr,/repository info\/attributes must be absent or empty/);
   assert.deepEqual(readdirSync(root),beforeLink);
   assert.equal(readlinkSync(infoAttrs),destination);
   assert.equal(readFileSync(target,'utf8'),'');
   rmSync(infoAttrs);
  }
  writeFileSync(infoAttrs,'');
  const restored=run(pinned);
  assert.ifError(restored.error);
  assert.equal(restored.status,0,restored.stderr);
  assert.equal(JSON.parse(restored.stdout).sha256,hashes[0]);
 }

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
