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

test('recovery refuses an unreadable restored copy and removes it before fixture cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-copy-read-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'copy-read-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname,join} from 'node:path';
const read=fs.readFileSync,remove=fs.rmSync;
let rejected;
fs.readFileSync=function(path,...args){
 if(typeof path==='string'&&basename(path)==='control.sqlite'&&basename(dirname(path))==='isolated'){
  rejected=path;
  throw Object.assign(Error('synthetic restored copy read failure'),{code:'EIO'});
 }
 return read(path,...args);
};
fs.rmSync=function(path,options){
 if(options?.recursive&&rejected&&join(String(path),'isolated','control.sqlite')===rejected){
  if(fs.existsSync(rejected))throw Error('unreadable restored copy survived until fixture cleanup');
 }
 return remove(path,options);
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,drill],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/synthetic restored copy read failure/);
 assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(root),['copy-read-fault.mjs']);
});

test('recovery preserves an existing destination when exclusive copy fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-copy-collision-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'copy-collision.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname,join} from 'node:path';
const copy=fs.copyFileSync,remove=fs.rmSync;
const sentinel='synthetic preexisting destination';
let occupied;
fs.copyFileSync=function(source,destination,flags){
 if(!occupied&&typeof destination==='string'&&basename(destination)==='control.sqlite'&&basename(dirname(destination))==='isolated'){
  fs.writeFileSync(destination,sentinel,{flag:'wx'});
  occupied=destination;
 }
 return copy(source,destination,flags);
};
fs.rmSync=function(path,options){
 if(options?.recursive&&occupied&&join(String(path),'isolated','control.sqlite')===occupied){
  if(!fs.existsSync(occupied)||fs.readFileSync(occupied,'utf8')!==sentinel)throw Error('preexisting destination was modified');
  process.stderr.write('preexisting destination preserved before fixture cleanup\\n');
 }
 return remove(path,options);
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,drill],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/EEXIST/);
 assert.match(result.stderr,/preexisting destination preserved before fixture cleanup/);
 assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(root),['copy-collision.mjs']);
});
