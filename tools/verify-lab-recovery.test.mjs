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

for(const target of ['pending-only-0.sqlite','mixed-receipts-1024.sqlite'])test('reopen timing suppresses evidence and cleans up when the fixture stat fails: '+target,t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-stat-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'stat-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname,join} from 'node:path';
const stat=fs.statSync;
fs.statSync=function(path,...args){
 const result=stat(path,...args);
 if(typeof path==='string'&&basename(path)===${JSON.stringify(target)}&&
    basename(dirname(path)).startsWith('emergmesh-reopen-timing-')){
  if(!result.isFile()||result.size<=0)throw Error('expected a nonempty SQLite fixture');
  if(${JSON.stringify(target)}==='mixed-receipts-1024.sqlite'){
   for(const prior of ['pending-only-0.sqlite','pending-only-128.sqlite','pending-only-1024.sqlite',
     'mixed-receipts-0.sqlite','mixed-receipts-128.sqlite']){
    const previous=stat(join(dirname(path),prior));
    if(!previous.isFile()||previous.size<=0)throw Error('expected prior timing fixture: '+prior);
   }
  }
  throw Error('synthetic timing fixture stat failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,
  fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url))],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/synthetic timing fixture stat failure/);
 assert.equal(result.stdout,'','partial timing data is not success evidence');
 assert.deepEqual(readdirSync(root),['stat-fault.mjs']);
});
