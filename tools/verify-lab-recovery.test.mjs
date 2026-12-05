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

test('reopen timing cleans its owned directory when path validation fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-cleanup-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'timing-path-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname,join} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=function(path,...args){
 const actual=resolve(path,...args);
 if(basename(String(actual)).startsWith('emergmesh-reopen-timing-')){
  if(process.env.TIMING_TEST_FAULT==='resolve')throw Error('synthetic timing realpath failure');
  return join(dirname(actual),'not-the-owned-directory');
 }
 return actual;
};
fs.realpathSync.native=resolve.native;
syncBuiltinESMExports();
`);
 const entry=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
 for(const [fault,diagnostic] of [['resolve',/synthetic timing realpath failure/],['identity',/AssertionError/]]){
  const env={...process.env,TMPDIR:root,TMP:root,TEMP:root,TIMING_TEST_FAULT:fault};
  delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,diagnostic);
  assert.equal(result.stdout,'');
  assert.deepEqual(readdirSync(root),['timing-path-fault.mjs']);
 }
});
