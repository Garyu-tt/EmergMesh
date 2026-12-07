import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const drill=fileURLToPath(new URL('./verify-lab-recovery.mjs',import.meta.url));

test('recovery emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the drill-owned fixture.
 // Exercise errors both before and after removal; the test owns final cleanup.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const owned=options?.recursive&&basename(String(path)).startsWith('emergmesh-recovery-');
 if(owned&&process.env.EMERGMESH_TEST_CLEANUP_PHASE==='before'){
  throw Error('synthetic recovery cleanup failure before removal');
 }
 const result=remove(path,options);
 if(owned){
  throw Error('synthetic recovery cleanup failure after removal');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 delete env.EMERGMESH_TEST_CLEANUP_PHASE;
 const run=(args=[],phase='after')=>{
  const result=spawnSync(process.execPath,[...args,drill],{
   env:{...env,EMERGMESH_TEST_CLEANUP_PHASE:phase},encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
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
 assert.match(fault.stderr,/synthetic recovery cleanup failure after removal/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const retained=run(['--import',pathToFileURL(preload).href],'before');
 assert.notEqual(retained.status,0);
 assert.match(retained.stderr,/synthetic recovery cleanup failure before removal/);
 assert.equal(retained.stdout,'','failed removal must not emit a success report');
 const entries=readdirSync(root).filter(name=>name!=='cleanup-fault.mjs');
 assert.equal(entries.length,1);
 assert.match(entries[0],/^emergmesh-recovery-/);
 assert.ok(existsSync(join(root,entries[0],'snapshot.sqlite')),'failed removal must leave the synthetic snapshot');
});

test('synthetic operator entry points refuse caller-supplied paths before allocating fixtures',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-operator-no-input-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'fixture-create-probe.mjs');
 // The two entry points create their disposable root with mkdtempSync.
 // Intercept it before either module loads, even if a fixture would be cleaned up.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
fs.mkdtempSync=function(){throw Error('fixture creation probe reached')};
syncBuiltinESMExports();
`,{flag:'wx'});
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
  const invoke=args=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry,...args],{
   cwd:root,env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  const control=invoke([]);
  assert.ifError(control.error);
  assert.equal(control.signal,null);
  assert.notEqual(control.status,0);
  assert.match(control.stderr,/fixture creation probe reached/);
  const result=invoke([candidate]);
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.doesNotMatch(result.stderr,/fixture creation probe reached/);
  assert.equal(result.status,code,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,diagnostic);
  assert.deepEqual(readdirSync(root).sort(),['fixture-create-probe.mjs','operator copy.sqlite']);
  assert.deepEqual(readFileSync(candidate),original);
 }
});

test('walkthrough emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-walkthrough-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the walkthrough-owned fixture.
 // Exercise faults both before and after the real removal.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const owned=options?.recursive&&basename(String(path)).startsWith('emergmesh-walkthrough-');
 if(owned&&process.env.EMERGMESH_TEST_CLEANUP_BEFORE==='1'){
  throw Error('synthetic walkthrough cleanup before removal');
 }
 const result=remove(path,options);
 if(owned) throw Error('synthetic walkthrough cleanup failure');
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 delete env.EMERGMESH_TEST_CLEANUP_BEFORE;
 const run=(args=[],before=false)=>{
  const result=spawnSync(process.execPath,[...args,fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url))],{
   env:before?{...env,EMERGMESH_TEST_CLEANUP_BEFORE:'1'}:env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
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
 const before=run(['--import',pathToFileURL(preload).href],true);
 assert.notEqual(before.status,0);
 assert.match(before.stderr,/synthetic walkthrough cleanup before removal/);
 assert.equal(before.stdout,'','cleanup failure must not emit a success report');
 const remaining=readdirSync(root).filter(name=>name!=='cleanup-fault.mjs');
 assert.equal(remaining.length,1);
 assert.match(remaining[0],/^emergmesh-walkthrough-/);
 assert.ok(readdirSync(join(root,remaining[0])).includes('workspace.sqlite'));
});
