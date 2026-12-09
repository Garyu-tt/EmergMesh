import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

test('recovery rejects an unreadable copied backup before opening it',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-copy-read-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'read-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const read=fs.readFileSync,remove=fs.rmSync;
fs.readFileSync=function(path,...args){
 if(basename(String(path))==='rejected.sqlite')throw Error('synthetic copied backup read failure');
 return read.call(this,path,...args);
};
fs.rmSync=function(path,...args){
 const result=remove.call(this,path,...args);
 if(basename(String(path))==='rejected.sqlite')console.error('rejected copy removed');
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const drill=fileURLToPath(new URL('./verify-lab-recovery.mjs',import.meta.url));
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,drill],{env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.deepEqual(readdirSync(root),['read-fault.mjs']);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).ok,true);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.equal(fault.stdout,'');
 assert.match(fault.stderr,/synthetic copied backup read failure/);
 assert.match(fault.stderr,/rejected copy removed/);
 const retry=run();
 assert.equal(retry.status,0,retry.stderr);
 assert.equal(JSON.parse(retry.stdout).ok,true);
});
