import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,mkdirSync,readFileSync} from 'node:fs';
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

test('reopen timing removes the created fixture when path resolution fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-resolution-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'resolution-fault.mjs');
 const marker=join(root,'resolved.txt');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  fs.writeFileSync(${JSON.stringify(marker)},String(value));
  throw Error('synthetic timing path resolution failure');
 }
 return value;
},resolve);
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const script=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/synthetic timing path resolution failure/);
 assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(root).sort(),['resolution-fault.mjs','resolved.txt']);
});


test('reopen timing cleans only its owned fixture on containment refusal',t=>{
 for(const mode of ['outside','wrong-prefix','same-prefix-sibling']){
  const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-containment-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const temp=join(root,'temp');mkdirSync(temp);
  const foreign=mode==='outside'?join(root,'emergmesh-reopen-timing-foreign'):join(temp,mode==='same-prefix-sibling'?'emergmesh-reopen-timing-foreign':'foreign');
  mkdirSync(foreign);writeFileSync(join(foreign,'sentinel'),'untouched');
  const preload=join(root,'containment-fault.mjs');
  writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  return resolve(${JSON.stringify(foreign)});
 }
 return value;
},resolve);
syncBuiltinESMExports();
`);
  const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};
  delete env.NODE_TEST_CONTEXT;
  const script=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/AssertionError/);
  assert.equal(result.stdout,'');
  assert.equal(readFileSync(join(foreign,'sentinel'),'utf8'),'untouched');
  if(mode==='same-prefix-sibling')assert.match(result.stderr,/timing fixture identity mismatch/);
  assert.deepEqual(readdirSync(temp),mode==='outside'?[]:[mode==='same-prefix-sibling'?'emergmesh-reopen-timing-foreign':'foreign']);
  assert.deepEqual(readdirSync(foreign),['sentinel']);
 }
});
