import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

// Unlike the post-removal fault, this leaves the synthetic fixture in place.
test('walkthrough refuses success when cleanup cannot remove its fixture',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-cleanup-refusal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'refuse-cleanup.mjs');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,dirname} from 'node:path';
const remove=fs.rmSync;
const root=fs.realpathSync(process.env.TMPDIR);
fs.rmSync=function(path,options){
 if(options?.recursive&&dirname(String(path))===root&&basename(String(path)).startsWith('emergmesh-walkthrough-')){
  throw Error('synthetic refusal before walkthrough cleanup');
 }
 return remove(path,options);
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const entry=fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url));
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,entry],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);assert.equal(result.signal,null);return result;
 };
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic refusal before walkthrough cleanup/);
 assert.equal(fault.stdout,'');
 const residual=readdirSync(root).filter(name=>name!=='refuse-cleanup.mjs');
 assert.equal(residual.length,1);
 assert.match(residual[0],/^emergmesh-walkthrough-/);
 assert.ok(statSync(join(root,residual[0],'workspace.sqlite')).isFile());
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).mode,'synthetic-offline');
 assert.deepEqual(readdirSync(root).sort(),[...residual,'refuse-cleanup.mjs'].sort());
});
