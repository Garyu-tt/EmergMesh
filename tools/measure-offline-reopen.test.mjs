import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

// Fail after the fixture has been populated and closed, not before allocation.
test('timing probe discards its fixture and emits no report if database sizing fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-stat-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'stat-fault.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {basename} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const stat=fs.statSync;
fs.statSync=function(path,...args){
 const result=stat.call(this,path,...args);
 if(typeof path==='string'&&basename(path)==='pending-only-0.sqlite'&&result.isFile()){
  throw Error('injected timing database size failure');
 }
 return result;
};
syncBuiltinESMExports();
`,{flag:'wx'});
 const entry=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const invoke=args=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry,...args],{
  cwd:root,env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 const invalid=invoke(['unexpected']);
 assert.ifError(invalid.error);
 assert.equal(invalid.signal,null);
 assert.equal(invalid.status,2);
 assert.equal(invalid.stdout,'');
 assert.doesNotMatch(invalid.stderr,/injected timing database size failure/);
 assert.deepEqual(readdirSync(root),['stat-fault.mjs']);
 const failed=invoke([]);
 assert.ifError(failed.error);
 assert.equal(failed.signal,null);
 assert.notEqual(failed.status,0);
 assert.match(failed.stderr,/injected timing database size failure/);
 assert.equal(failed.stdout,'');
 assert.deepEqual(readdirSync(root),['stat-fault.mjs']);
});
