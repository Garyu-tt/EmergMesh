import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,readFileSync} from 'node:fs';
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

test('walkthrough refuses unexpected durable delivery receipts',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-walkthrough-receipt-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'receipt-fault.mjs');
 // Corrupt only the final independent journal read, not gateway execution.
 writeFileSync(preload,`
import {DatabaseSync} from 'node:sqlite';
const prepare=DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare=function(sql){
 const stmt=prepare.call(this,sql);
 if(sql==='SELECT count(*) AS n FROM delivery_receipts'){
  const get=stmt.get.bind(stmt);
  stmt.get=function(...args){const row=get(...args);return {...row,n:row.n+1};};
 }
 return stmt;
};
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const entry=fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url));
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,entry],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.deepEqual(readdirSync(root),['receipt-fault.mjs']);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).journal.receipts,0);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/AssertionError/);
 assert.equal(fault.stdout,'','unexpected receipt must suppress success evidence');
 const recovery=run();
 assert.equal(recovery.status,0,recovery.stderr);
 assert.equal(JSON.parse(recovery.stdout).journal.receipts,0);
});
