import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const drill=fileURLToPath(new URL('./verify-lab-recovery.mjs',import.meta.url));

test('recovery emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the drill-owned fixture.
 // Actually remove it before throwing, so the test leaves no synthetic database.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const result=remove(path,options);
 if(options?.recursive&&basename(String(path)).startsWith('emergmesh-recovery-')){
  throw Error('synthetic recovery cleanup failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,drill],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).ok,true);
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic recovery cleanup failure/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
});

test('recovery refuses source isolation rename failures before and after the move',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-rename-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'rename-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname} from 'node:path';
const rename=fs.renameSync;
fs.renameSync=function(from,to){
 if(basename(String(from))==='primary'&&basename(String(to))==='source-offline'&&dirname(String(from))===dirname(String(to))&&basename(dirname(String(from))).startsWith('emergmesh-recovery-')){
  if(process.env.EMERGMESH_TEST_RENAME_FAULT==='after')rename(from,to);
  throw Object.assign(Error('synthetic source isolation rename failure'),{code:'EIO'});
 }
 return rename(from,to);
};
syncBuiltinESMExports();
`);
 for(const when of ['before','after']){
  const env={...process.env,TMPDIR:root,TMP:root,TEMP:root,EMERGMESH_TEST_RENAME_FAULT:when};
  delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,drill],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/synthetic source isolation rename failure/);
  assert.equal(result.stdout,'');
  assert.deepEqual(readdirSync(root),['rename-fault.mjs']);
 }
});
