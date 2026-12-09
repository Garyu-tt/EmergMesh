import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,readFileSync,mkdirSync} from 'node:fs';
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

test('synthetic operator entry points refuse caller-supplied paths before allocating fixtures',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-operator-no-input-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const candidate=join(root,'operator copy.sqlite');
 const original=Buffer.from('synthetic fixture: do not open or change');
 writeFileSync(candidate,original,{flag:'wx'});
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const cases=[
  [drill,1,/The synthetic drill takes no arguments/],
  [fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url)),2,/Usage:.*no arguments/],
 ];
 for (const [entry,code,diagnostic] of cases) {
  const result=spawnSync(process.execPath,[entry,candidate],{
   cwd:root,env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,code,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,diagnostic);
  assert.deepEqual(readdirSync(root),['operator copy.sqlite']);
  assert.deepEqual(readFileSync(candidate),original);
 }
});

test('walkthrough emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-walkthrough-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the walkthrough-owned fixture.
 // Actually remove it before throwing, so the test leaves no synthetic database.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const result=remove(path,options);
 if(options?.recursive&&basename(String(path)).startsWith('emergmesh-walkthrough-')){
  throw Error('synthetic walkthrough cleanup failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url))],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).mode,'synthetic-offline');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic walkthrough cleanup failure/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
});

test('walkthrough removes its created directory on path resolution failure',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-resolution-test-'));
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
 if(basename(String(path)).startsWith('emergmesh-walkthrough-')){
  fs.writeFileSync(${JSON.stringify(marker)},String(value));
  throw Error('synthetic walkthrough path resolution failure');
 }
 return value;
},resolve);
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const entry=fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url));
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/synthetic walkthrough path resolution failure/);
 assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(root).sort(),['resolution-fault.mjs','resolved.txt']);
});

test('walkthrough rejects foreign resolved paths without deleting them',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-foreign-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const temp=join(root,'temp');mkdirSync(temp);
 const wrongParent=join(root,'emergmesh-walkthrough-foreign');mkdirSync(wrongParent);
 const wrongName=join(temp,'unrelated');mkdirSync(wrongName);
 const preload=join(root,'foreign.mjs');
 for(const foreign of [wrongParent,wrongName]){
  const sentinel=join(foreign,'sentinel');writeFileSync(sentinel,'retain me');
  writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-walkthrough-')) return ${JSON.stringify(foreign)};
 return value;
},resolve);
syncBuiltinESMExports();
`);
  const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};delete env.NODE_TEST_CONTEXT;
  const entry=fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.notEqual(result.status,0);assert.match(result.stderr,/unexpected temporary directory/);
  assert.equal(result.stdout,'');
  assert.deepEqual(readdirSync(temp),['unrelated']);
  assert.equal(readFileSync(sentinel,'utf8'),'retain me');
  assert.deepEqual(readdirSync(foreign),['sentinel']);
 }
});
