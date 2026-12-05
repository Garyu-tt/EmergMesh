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

// The Git-specific tests use a tar double that preserves the roundtrip contract.
const tarStub=`
 const fs=require('node:fs');
 const args=process.argv.slice(2);
 if(args[0]==='--version')console.log('synthetic tar version');
 else if(args[0]==='-cf')fs.copyFileSync('source/probe.bin','probe.tar');
 else if(args[0]==='-xf'){
  fs.mkdirSync('restored/source');
  fs.copyFileSync('probe.tar','restored/source/probe.bin');
 }else process.exitCode=2;
`;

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
 put('tar',tarStub);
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
 put('tar',tarStub);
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

test('preflight rejects unusable tar despite a valid version on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch,TAR_OPTIONS:'--not-a-real-option'};
 for(const [body,reason] of [
  ['','tar-probe-ENOENT'],
  ['process.exitCode=7','tar-create-exit-7'],
  ['if(process.argv[2]==="-cf")require("node:fs").writeFileSync("probe.tar","archive");else if(process.argv[2]==="-xf")process.exitCode=8','tar-extract-exit-8'],
  ['if(process.argv[2]==="-cf")require("node:fs").writeFileSync("probe.tar","archive");else if(process.argv[2]==="-xf"){const fs=require("node:fs");fs.mkdirSync("restored/source");fs.writeFileSync("restored/source/probe.bin",Buffer.from([0,65,10,254]));}','tar-content-mismatch']
 ]){
  put('tar',`if(process.env.TAR_OPTIONS!==undefined)process.exit(99);if(process.argv[2]==="--version")console.log("synthetic tar version");else{${body}}`);
  const checks=report(run([],env),1);
  assert.deepEqual(checks.tar,{ok:false,version:'synthetic tar version',reason});
  assert.equal(checks.git.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 put('tar',tarStub);
 assert.equal(report(run([],env),0).tar.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('preflight refuses non-materialized or nonregular tar archives before extraction on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-archive-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),extracted=join(root,'extracted');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const [create,reason] of [
  ['','tar-probe-ENOENT'],
  ['fs.writeFileSync("probe.tar","");','tar-archive-invalid'],
  ['fs.mkdirSync("probe.tar");','tar-archive-invalid'],
  ['fs.symlinkSync("source/probe.bin","probe.tar");','tar-archive-invalid'],
  ['fs.copyFileSync("source/probe.bin","probe.tar");',null]
 ]){
  rmSync(extracted,{force:true});
  put('tar','const fs=require("node:fs");const op=process.argv[2];'
   +'if(op==="--version")console.log("synthetic tar version");'
   +'else if(op==="-cf"){'+create+'}'
   +'else if(op==="-xf"){fs.writeFileSync('+JSON.stringify(extracted)+',"yes");'
   +'fs.mkdirSync("restored/source");fs.copyFileSync("source/probe.bin","restored/source/probe.bin");}'
   +'else process.exitCode=2;');
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.tar,reason?{ok:false,version:'synthetic tar version',reason}:{ok:true,version:'synthetic tar version'});
  assert.equal(checks.git.ok,true);
  assert.equal(existsSync(extracted),reason===null);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});
