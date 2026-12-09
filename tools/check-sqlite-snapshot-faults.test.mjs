import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';

const script=fileURLToPath(new URL('./check-lab-prerequisites.mjs',import.meta.url));

test('SQLite preflight rejects corrupt or failed snapshots and cleans scratch before retry',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-snapshot-fault-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const preload=join(root,'fault.mjs');
 writeFileSync(preload,`import {DatabaseSync} from 'node:sqlite';
const prepare=DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare=function(sql){
 const stmt=prepare.call(this,sql);
 if(sql!=='VACUUM INTO ?')return stmt;
 return {run(path){
  const result=stmt.run(path);
  if(process.env.EM_TEST_FAULT==='throw')throw Object.assign(new Error('injected snapshot failure'),{code:'INJECTED_SNAPSHOT'});
  const corrupt=new DatabaseSync(path);
  try{corrupt.exec('UPDATE probe SET value=2')}finally{corrupt.close()}
  return result;
 }};
};`);
 const run=(fault,expectedStatus)=>{
  const args=fault?['--import',pathToFileURL(preload).href,script]:[script];
  const r=spawnSync(process.execPath,args,{env:{...process.env,TMPDIR:scratch,EM_TEST_FAULT:fault},encoding:'utf8',timeout:25000});
  assert.ifError(r.error);assert.equal(r.status,expectedStatus,r.stderr);
  const report=JSON.parse(r.stdout);
  assert.equal(report.ok,expectedStatus===0);
  assert.equal(report.checks.git.ok,true);assert.equal(report.checks.tar.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
  return report.checks.sqlite;
 };
 assert.equal(run('',0).ok,true);
 assert.deepEqual(run('corrupt',1),{ok:false,reason:'sqlite-snapshot-mismatch'});
 assert.deepEqual(run('throw',1),{ok:false,reason:'INJECTED_SNAPSHOT'});
 assert.equal(run('',0).ok,true);
});
