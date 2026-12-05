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

test('fixture root removes only its empty allocation when canonicalization fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-fixture-root-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const sentinel=join(root,'keep.txt');
 writeFileSync(sentinel,'untouched',{flag:'wx'});
 const moduleUrl=new URL('./synthetic-fixture-root.mjs',import.meta.url).href;
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 for(const mode of ['normal','throw','mismatch']){
  const source=`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {basename} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.realpathSync;
const prefix='emergmesh-owned-';
const mode=${JSON.stringify(mode)};
fs.realpathSync=function(path,...args){
 if(basename(String(path)).startsWith(prefix)){
  if(mode==='throw')throw Error('injected canonicalization failure');
  if(mode==='mismatch')return ${JSON.stringify(sentinel)};
 }
 return original(path,...args);
};
syncBuiltinESMExports();
const {createSyntheticFixtureRoot}=await import(${JSON.stringify(moduleUrl)});
if(mode==='normal'){
 const dir=createSyntheticFixtureRoot(prefix);
 assert.ok(fs.statSync(dir).isDirectory());
 fs.rmdirSync(dir);
}else{
 assert.throws(()=>createSyntheticFixtureRoot(prefix),mode==='throw'?/injected canonicalization failure/:/unexpected temporary directory/);
}
assert.equal(fs.readFileSync(${JSON.stringify(sentinel)},'utf8'),'untouched');
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',source],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(readdirSync(root),['keep.txt'],mode);
 }
});
