import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,mkdirSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function fixture(t,pin){
 const root=mkdtempSync(join(tmpdir(),'emergmesh-preflight-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools');
 const cwd=join(root,'other cwd');
 mkdirSync(tools);mkdirSync(cwd);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 if(pin!==undefined)writeFileSync(join(root,'.node-version'),pin);
 return (args=[],env=process.env)=>{
  const result=spawnSync(process.execPath,[script,...args],{cwd,env,encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
}
function report(result,status){
 assert.equal(result.status,status,result.stderr);
 const value=JSON.parse(result.stdout);
 assert.equal(value.schemaVersion,1);
 assert.equal(value.mode,'synthetic-offline-preflight');
 assert.deepEqual(Object.keys(value.checks),['node','sqlite','git','tar']);
 assert.equal(value.ok,status===0);
 assert.equal(value.ok,Object.values(value.checks).every(check=>check.ok));
 return value.checks;
}

test('preflight succeeds from another cwd with matching version pin',t=>{
 const checks=report(fixture(t,process.versions.node+'\r\n')(),0);
 assert.deepEqual(checks.node,{ok:true,required:process.versions.node,actual:process.versions.node});
 for(const key of ['sqlite','git','tar'])assert.ok(checks[key].version);
});
test('preflight reports a version mismatch without suppressing other checks',t=>{
 const checks=report(fixture(t,'0.0.0\n')(),1);
 assert.deepEqual(checks.node,{ok:false,required:'0.0.0',actual:process.versions.node});
 assert.equal(checks.sqlite.ok,true);
});
test('preflight reports missing and malformed pins as structured failures',t=>{
 for(const [pin,reason] of [[undefined,'pin-unreadable'],['not a version','pin-invalid']]){
  const checks=report(fixture(t,pin)(),1);
  assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason});
  assert.equal(checks.sqlite.ok,true);
 }
});
test('preflight refuses arguments before reading a missing pin',t=>{
 const result=fixture(t,undefined)(['--help']);
 assert.equal(result.status,2);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/Usage:/);
});
test('preflight reports unavailable commands on Linux', {skip:process.platform!=='linux'}, t=>{
 const checks=report(fixture(t,process.versions.node)() /* positive control */,0);
 assert.equal(checks.git.ok,true);
 const empty=mkdtempSync(join(tmpdir(),'emergmesh-empty-path-'));
 t.after(()=>rmSync(empty,{recursive:true,force:true}));
 const unavailable=report(fixture(t,process.versions.node)([],{...process.env,PATH:empty}),1);
 for(const key of ['git','tar'])assert.deepEqual(unavailable[key],{ok:false,reason:'ENOENT'});
 assert.equal(unavailable.sqlite.ok,true);
});

test('preflight forcibly stops a version probe that ignores SIGTERM on Linux', {skip:process.platform!=='linux'}, t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-stalled-probe-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const started=join(bin,'started');
 const terminated=join(bin,'term');
 // Self-exit is a safety net even when testing the original broken implementation.
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nconst {writeFileSync}=require('node:fs');\nprocess.on('SIGTERM',()=>writeFileSync(${JSON.stringify(terminated)},''));\nwriteFileSync(${JSON.stringify(started)},'');\nsetTimeout(()=>{},8000);\n`,{mode:0o700});
 const checks=report(fixture(t,process.versions.node)([],{...process.env,PATH:bin}),1);
 assert.equal(existsSync(started),true);
 assert.deepEqual(checks.git,{ok:false,reason:'ETIMEDOUT'});
 assert.equal(existsSync(terminated),false,'timed-out probe must not receive catchable SIGTERM');
 assert.deepEqual(checks.tar,{ok:false,reason:'ENOENT'});
 assert.equal(checks.sqlite.ok,true);
});

test('preflight distinguishes signal, exit, empty and excessive version output on Linux', {skip:process.platform!=='linux'}, t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-probe-errors-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin};
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 for(const [body,reason] of [
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM'],
  ['console.log("not a successful probe");process.exitCode=7','exit-7'],
  ['console.log("   ")','missing-version-output'],
  ['process.stdout.write("x".repeat(131072))','ENOBUFS']
 ]){
  put('git',body);
  const checks=report(run([],env),1);
  assert.deepEqual(checks.git,{ok:false,reason});
  assert.deepEqual(checks.tar,{ok:true,version:'synthetic tar version'});
  assert.equal(checks.node.ok,true);
  assert.equal(checks.sqlite.ok,true);
 }
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const checks=report(run([],env),0);
 assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
});

test('preflight requires actual Git SHA-256 capability and cleans up isolated probes on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sha256-probe-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch,GIT_DIR:join(root,'caller.git'),GIT_DEFAULT_HASH:'sha1'};
 for(const [init,format,reason] of [
  ['process.exitCode=129','console.log("sha256")','sha256-init-exit-129'],
  ['','console.log("sha1")','sha256-format-mismatch'],
  ['','process.exitCode=3','sha256-format-exit-3'],
  ['','console.log("sha256")',null]
 ]){
  put('git',`
   const assert=require('node:assert/strict');
   const args=process.argv.slice(2);
   if(args[0]==='--version')console.log('synthetic git version');
   else {
    assert.equal(process.env.GIT_DIR,undefined);
    assert.equal(process.env.GIT_DEFAULT_HASH,undefined);
    assert.equal(process.env.GIT_CONFIG_NOSYSTEM,'1');
    if(args[0]==='init'){
     assert.deepEqual(args,['init','--bare','--object-format=sha256','--template=','.']);
     ${init}
    }else{
     assert.deepEqual(args,['rev-parse','--show-object-format']);
     ${format}
    }
   }
  `);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(existsSync(env.GIT_DIR),false);
 }
});

test('preflight exercises disk WAL and snapshot support and cleans up on refusal',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sqlite-preflight-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const ok=report(run([],env),0);
 assert.equal(ok.sqlite.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
 const preload=join(root,'refuse.mjs');
 writeFileSync(preload,`import {DatabaseSync} from 'node:sqlite';
 const prepare=DatabaseSync.prototype.prepare;
 DatabaseSync.prototype.prepare=function(sql){
  if(sql==='PRAGMA journal_mode=WAL')return {get:()=>({journal_mode:'delete'})};
  return prepare.call(this,sql);
 };`);
 const refused=report(run([],{...env,NODE_OPTIONS:'--import='+preload}),1);
 assert.deepEqual(refused.sqlite,{ok:false,reason:'sqlite-wal-unavailable'});
 assert.equal(refused.git.ok,true);
 assert.equal(refused.tar.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
 const absent=report(run([],{...env,TMPDIR:join(root,'absent')}),1);
 assert.deepEqual(absent.sqlite,{ok:false,reason:'ENOENT'});
 assert.equal(existsSync(join(root,'absent')),false);
});

test('preflight reports snapshot failures independently and removes scratch files',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-snapshot-preflight-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const preload=join(root,'snapshot-fault.mjs');
 writeFileSync(preload,`import {DatabaseSync} from 'node:sqlite';
 const prepare=DatabaseSync.prototype.prepare;
 DatabaseSync.prototype.prepare=function(sql){
  if(sql==='VACUUM INTO ?'&&process.env.SNAPSHOT_FAULT==='vacuum')
   return {run:()=>{throw Object.assign(new Error('injected vacuum failure'),{code:'TEST_VACUUM'});}};
  if(sql==='PRAGMA quick_check'){
   if(process.env.SNAPSHOT_FAULT==='integrity-bad')return {all:()=>[{quick_check:'corrupt'}]};
   if(process.env.SNAPSHOT_FAULT==='integrity-missing')return {all:()=>[]};
   if(process.env.SNAPSHOT_FAULT==='integrity-mixed')return {all:()=>[{quick_check:'ok'},{quick_check:'corrupt'}]};
   if(process.env.SNAPSHOT_FAULT==='integrity-error')
    return {all:()=>{throw Object.assign(new Error('injected integrity failure'),{code:'TEST_QUICK_CHECK'});}};
  }
  if(sql==='SELECT value FROM probe'&&process.env.SNAPSHOT_FAULT==='read')
   return {get:()=>{throw Object.assign(new Error('injected read failure'),{code:'TEST_READ'});}};
  if(sql==='SELECT value FROM probe'&&process.env.SNAPSHOT_FAULT==='mismatch')
   return {get:()=>({value:2})};
  if(sql==='SELECT value FROM probe'&&process.env.SNAPSHOT_FAULT==='missing')
   return {get:()=>undefined};
  if(sql==='SELECT count(*) AS count FROM probe'&&process.env.SNAPSHOT_FAULT==='extra')
   return {get:()=>({count:2})};
  if(sql==='SELECT count(*) AS count FROM probe'&&process.env.SNAPSHOT_FAULT==='missing-count')
   return {get:()=>undefined};
  return prepare.call(this,sql);
 };`);
 for(const [mode,reason] of [['vacuum','TEST_VACUUM'],['read','TEST_READ'],['mismatch','sqlite-snapshot-mismatch'],['missing','sqlite-snapshot-mismatch'],['extra','sqlite-snapshot-mismatch'],['missing-count','sqlite-snapshot-mismatch'],['integrity-bad','sqlite-snapshot-integrity'],['integrity-missing','sqlite-snapshot-integrity'],['integrity-mixed','sqlite-snapshot-integrity'],['integrity-error','TEST_QUICK_CHECK'],['control',null]]){
  const checks=report(run([],{...env,NODE_OPTIONS:'--import='+preload,SNAPSHOT_FAULT:mode}),reason?1:0);
  if(reason)assert.deepEqual(checks.sqlite,{ok:false,reason});
  else {assert.equal(checks.sqlite.ok,true);assert.ok(checks.sqlite.version);}
  for(const key of ['node','git','tar'])assert.equal(checks[key].ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('preflight rejects a real snapshot freelist inconsistency despite valid committed rows',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-real-corrupt-snapshot-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const preload=join(root,'corrupt-snapshot.mjs');
 writeFileSync(preload,`import assert from 'node:assert/strict';
 import {readFileSync,writeFileSync} from 'node:fs';
 import {DatabaseSync} from 'node:sqlite';
 const prepare=DatabaseSync.prototype.prepare;
 DatabaseSync.prototype.prepare=function(sql){
  const statement=prepare.call(this,sql);
  if(sql!=='VACUUM INTO ?')return statement;
  return {run(path){
   const result=statement.run(path);
   const bytes=readFileSync(path);
   // SQLite header offset 36: total freelist pages, unsigned big-endian.
   // VACUUM produces a compact database with an empty freelist.
   assert.equal(bytes.readUInt32BE(32),0);
   assert.equal(bytes.readUInt32BE(36),0);
   bytes.writeUInt32BE(1,36);
   writeFileSync(path,bytes);
   const check=new DatabaseSync(path,{readOnly:true});
   try{
    assert.equal(check.prepare('SELECT value FROM probe').get().value,1);
    assert.equal(check.prepare('SELECT count(*) AS count FROM probe').get().count,1);
    const integrity=check.prepare('PRAGMA quick_check').all();
    assert.ok(integrity.some(row=>/freelist/i.test(row.quick_check)));
   }finally{check.close()}
   return result;
  }};
 };`);
 const refused=report(run([],{...env,NODE_OPTIONS:'--import='+preload}),1);
 assert.deepEqual(refused.sqlite,{ok:false,reason:'sqlite-snapshot-integrity'});
 for(const key of ['node','git','tar'])assert.equal(refused[key].ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
 const control=report(run([],env),0);
 assert.equal(control.sqlite.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('preflight refuses logically wrong but structurally sound real snapshots',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-logical-snapshot-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const preload=join(root,'edit-snapshot.mjs');
 writeFileSync(preload,`import assert from 'node:assert/strict';
 import {DatabaseSync} from 'node:sqlite';
 const prepare=DatabaseSync.prototype.prepare;
 DatabaseSync.prototype.prepare=function(sql){
  const statement=prepare.call(this,sql);
  if(sql!=='VACUUM INTO ?')return statement;
  return {run(path){
   const result=statement.run(path);
   const edit=new DatabaseSync(path);
   try{
    const mode=process.env.SNAPSHOT_EDIT;
    const changes={'wrong-value':'UPDATE probe SET value=2','extra-row':'INSERT INTO probe VALUES (2)','missing-row':'DELETE FROM probe'};
    assert.ok(Object.hasOwn(changes,mode));
    edit.exec(changes[mode]);
    const integrity=edit.prepare('PRAGMA quick_check').all();
    assert.equal(integrity.length,1);
    assert.equal(integrity[0].quick_check,'ok');
    const value=edit.prepare('SELECT value FROM probe').get()?.value;
    const count=edit.prepare('SELECT count(*) AS count FROM probe').get().count;
    assert.equal(value,mode==='wrong-value'?2:mode==='extra-row'?1:undefined);
    assert.equal(count,mode==='extra-row'?2:mode==='missing-row'?0:1);
   }finally{edit.close()}
   return result;
  }};
 };`);
 for(const mode of ['wrong-value','extra-row','missing-row']){
  const refused=report(run([],{...env,NODE_OPTIONS:'--import='+preload,SNAPSHOT_EDIT:mode}),1);
  assert.deepEqual(refused.sqlite,{ok:false,reason:'sqlite-snapshot-mismatch'});
  for(const key of ['node','git','tar'])assert.equal(refused[key].ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 const control=report(run([],env),0);
 assert.equal(control.sqlite.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
});
