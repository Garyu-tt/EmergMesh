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

test('recovery cleans its owned fixture even when root validation fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-recovery-root-check-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'root-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const resolve=fs.realpathSync;
fs.realpathSync=function(path,...args){
 const actual=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-recovery-') &&
    !basename(String(path)).startsWith('emergmesh-recovery-root-check-')){
  if(process.env.ROOT_FAULT==='resolve')throw Error('injected root realpath failure');
  if(process.env.ROOT_FAULT==='parent')return join(dirname(dirname(actual)),basename(actual));
  if(process.env.ROOT_FAULT==='prefix')return join(dirname(actual),'wrong-prefix');
 }
 return actual;
};
syncBuiltinESMExports();
`);
 for(const mode of ['resolve','parent','prefix']){
  const env={...process.env,TMPDIR:root,TMP:root,TEMP:root,ROOT_FAULT:mode};
  delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,drill],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,mode==='resolve'?/injected root realpath failure/:/AssertionError/);
  assert.deepEqual(readdirSync(root),['root-fault.mjs'],mode);
 }
});
