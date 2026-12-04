import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';

test('exports the pinned committed tree twice from an unrelated cwd', t => {
 const parent = realpathSync(tmpdir());
 const root = realpathSync(mkdtempSync(join(parent,'emergmesh-export-test-')));
 assert.equal(dirname(root),parent);
 t.after(() => rmSync(root,{recursive:true,force:true}));
 const repo = join(root,'fixture');
 const script = join(repo,'tools','export-offline-candidate.mjs');
 mkdirSync(dirname(script),{recursive:true});
 copyFileSync(new URL('./export-offline-candidate.mjs',import.meta.url),script);
 const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',timeout:10000,windowsHide:true}).trim();
 git('init','-q');
 git('config','core.autocrlf','false');
 git('config','commit.gpgsign','false');
 git('config','user.name','Offline test');
 git('config','user.email','fixture@example.invalid');
 const tracked = join(repo,'tracked.txt');
 writeFileSync(tracked,'committed\n');
 git('add','tracked.txt');
 git('commit','-qm','first fixture');
 const pinned = git('rev-parse','HEAD');
 writeFileSync(tracked,'later commit\n');
 git('commit','-qam','later fixture');
 writeFileSync(tracked,'dirty\n');
 writeFileSync(join(repo,'untracked.txt'),'untracked synthetic data');
 const run = arg => spawnSync(process.execPath,[script,arg],{
  cwd:root, encoding:'utf8', timeout:15000, windowsHide:true,
  env:{...process.env,TMPDIR:root,TEMP:root,TMP:root}
 });
 for (const [input,status] of [['HEAD',2],[pinned.slice(0,8),2],['0'.repeat(40),1], [git('rev-parse','HEAD:tracked.txt'),1]]) {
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
