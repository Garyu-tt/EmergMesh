import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,readFileSync,existsSync,mkdtempSync,mkdirSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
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
 for(const [mode,reason] of [['vacuum','TEST_VACUUM'],['read','TEST_READ'],['mismatch','sqlite-snapshot-mismatch'],['missing','sqlite-snapshot-mismatch'],['extra','sqlite-snapshot-mismatch'],['missing-count','sqlite-snapshot-mismatch'],['control',null]]){
  const checks=report(run([],{...env,NODE_OPTIONS:'--import='+preload,SNAPSHOT_FAULT:mode}),reason?1:0);
  if(reason)assert.deepEqual(checks.sqlite,{ok:false,reason});
  else {assert.equal(checks.sqlite.ok,true);assert.ok(checks.sqlite.version);}
  for(const key of ['node','git','tar'])assert.equal(checks[key].ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});


test('preflight snapshots while a writer really holds an uncommitted row',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-live-writer-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const preload=join(root,'observe.mjs'),evidence=join(root,'observed');
 writeFileSync(preload,`import assert from 'node:assert/strict';
 import {appendFileSync} from 'node:fs';
 import {DatabaseSync} from 'node:sqlite';
 const {exec,prepare,close}=DatabaseSync.prototype;
 let writer,reader;
 const values=db=>prepare.call(db,'SELECT value FROM probe ORDER BY value').all().map(row=>row.value);
 DatabaseSync.prototype.exec=function(sql){
  const result=exec.call(this,sql);
  if(sql.startsWith('CREATE TABLE probe('))writer=this;
  return result;
 };
 DatabaseSync.prototype.prepare=function(sql){
  if(sql==='VACUUM INTO ?'){
   reader=this;
   const statement=prepare.call(this,sql);
   return {run(...args){
    assert.ok(writer&&writer!==reader);
    assert.equal(writer.isTransaction,true);
    assert.deepEqual(values(writer),[1,2]);
    assert.deepEqual(values(reader),[1]);
    appendFileSync(process.env.WRITER_EVIDENCE,'snapshot\\n');
    if(process.env.SNAPSHOT_FAULT==='1')throw Object.assign(new Error('injected execution failure'),{code:'TEST_VACUUM_RUN'});
    return statement.run(...args);
   }};
  }
  return prepare.call(this,sql);
 };
 DatabaseSync.prototype.close=function(){
  if(this===reader){
   assert.equal(writer.isTransaction,true);
   appendFileSync(process.env.WRITER_EVIDENCE,'reader-close\\n');
  }
  if(this===writer){
   assert.equal(this.isTransaction,false);
   assert.deepEqual(values(this),[1]);
   appendFileSync(process.env.WRITER_EVIDENCE,'rollback\\n');
  }
  return close.call(this);
 };`;
 const run=fixture(t,process.versions.node);
 for(const fault of ['0','1']){
  const checks=report(run([],{...process.env,TMPDIR:scratch,NODE_OPTIONS:'--import='+preload,WRITER_EVIDENCE:evidence,SNAPSHOT_FAULT:fault}),Number(fault));
  if(fault==='1')assert.deepEqual(checks.sqlite,{ok:false,reason:'TEST_VACUUM_RUN'});
  else assert.equal(checks.sqlite.ok,true);
  for(const key of ['node','git','tar'])assert.equal(checks[key].ok,true);
  assert.equal(readFileSync(evidence,'utf8'),'snapshot\nreader-close\nrollback\n');
  assert.deepEqual(readdirSync(scratch),[]);
  rmSync(evidence);
 }
});
