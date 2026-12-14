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

test('preflight fails closed when only tar fails after Git capability succeeds',{skip:process.platform!=='linux'},t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const run=fixture(t,process.versions.node),env={...process.env,PATH:bin};
 for(const [body,reason] of [
  [null,'ENOENT'],
  ['console.log("synthetic tar version");process.exitCode=7','exit-7'],
  ['console.log("   ")','missing-version-output'],
  ['process.stdout.write("x".repeat(131072))','ENOBUFS'],
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM'],
  ['console.error("synthetic tar version")','missing-version-output'],
  ['console.log("synthetic tar version");process.stderr.write("x".repeat(131072))','ENOBUFS'],
  ['process.stdout.write("  synthetic tar version\\r\\nsecond line\\r\\n");console.error("warning")',null],
  ['console.log("synthetic tar version")',null]
 ]){
  if(body!==null)put('tar',body);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
  assert.deepEqual(checks.tar,reason?{ok:false,reason}:{ok:true,version:'synthetic tar version'});
  assert.equal(checks.node.ok,true);
  assert.equal(checks.sqlite.ok,true);
 }
});


test('preflight isolates a stalled tar version probe',{skip:process.platform!=='linux'},t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-tar-stall-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const run=fixture(t,process.versions.node),env={...process.env,PATH:bin};
 const started=join(bin,'started'),terminated=join(bin,'term');
 for(const [body,reason] of [
  [`const {writeFileSync}=require('node:fs');process.on('SIGTERM',()=>writeFileSync(${JSON.stringify(terminated)},''));writeFileSync(${JSON.stringify(started)},'');console.log('synthetic tar version');setTimeout(()=>{},8000);`,'ETIMEDOUT'],
  ['console.log("synthetic tar version");console.error("normal warning")',null]
 ]){
  put('tar',body);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
  assert.deepEqual(checks.tar,reason?{ok:false,reason}:{ok:true,version:'synthetic tar version'});
  assert.equal(checks.node.ok,true);
  assert.equal(checks.sqlite.ok,true);
  if(reason==='ETIMEDOUT'){
   assert.equal(existsSync(started),true);
   assert.equal(existsSync(terminated),false);
  }
 }
});

test('preflight retains independent capability evidence when the Node pin fails',{skip:process.platform!=='linux'},t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-pin-probe-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('git',`const assert=require('node:assert/strict');
 const args=process.argv.slice(2);
 if(args[0]==='--version'){assert.deepEqual(args,['--version']);console.log('synthetic git version')}
 else if(args[0]==='init'){assert.deepEqual(args,['init','--bare','--object-format=sha256','--template=','.'])}
 else {assert.deepEqual(args,['rev-parse','--show-object-format']);console.log('sha256')}`);
 const actual=process.versions.node;
 const env={...process.env,PATH:bin};
 for(const [pin,node] of [
  [undefined,{ok:false,actual,reason:'pin-unreadable'}],
  ['invalid',{ok:false,actual,reason:'pin-invalid'}],
  ['0.0.0',{ok:false,actual,required:'0.0.0'}],
  [actual,{ok:true,actual,required:actual}]
 ]){
  const run=fixture(t,pin);
  for(const tarOK of [true,false]){
   put('tar',`require('node:assert/strict').deepEqual(process.argv.slice(2),['--version']);console.log('synthetic tar version');process.exitCode=${tarOK?0:7}`);
   const checks=report(run([],env),node.ok&&tarOK?0:1);
   assert.deepEqual(checks.node,node);
   assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
   assert.deepEqual(checks.tar,tarOK?{ok:true,version:'synthetic tar version'}:{ok:false,reason:'exit-7'});
   assert.equal(checks.sqlite.ok,true);
  }
 }
});

test('preflight enforces the inclusive byte budget across version stdout and stderr',{skip:process.platform!=='linux'},t=>{
 const bin=mkdtempSync(join(tmpdir(),'emergmesh-version-budget-'));
 t.after(()=>rmSync(bin,{recursive:true,force:true}));
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 const run=fixture(t,process.versions.node),env={...process.env,PATH:bin};
 const gitPhase='if(process.argv[2]!=="--version"){if(process.argv[2]==="rev-parse")console.log("sha256");process.exit(0);}';
 for(const command of ['git','tar'])for(const stream of ['stdout','stderr'])for(const size of [65535,65536,65537]){
  put('git',gitPhase+'console.log("version");');
  put('tar','console.log("version");');
  const prefix=stream==='stdout'?'version\n':'';
  const remaining=size-8;
  const output=(stream==='stderr'?'console.log("version");':'')+
   `process.${stream}.write(${JSON.stringify(prefix)}+"é".repeat(${Math.floor(remaining/2)})+"x".repeat(${remaining%2}));`;
  put(command,(command==='git'?gitPhase:'')+output);
  const exceeded=size>65536;
  const checks=report(run([],env),exceeded?1:0);
  assert.deepEqual(checks[command],exceeded?{ok:false,reason:'ENOBUFS'}:{ok:true,version:'version'});
  assert.deepEqual(checks[command==='git'?'tar':'git'],{ok:true,version:'version'});
  assert.equal(checks.node.ok,true);
  assert.equal(checks.sqlite.ok,true);
 }
});
