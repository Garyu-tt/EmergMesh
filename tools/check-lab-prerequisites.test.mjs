import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Simulate only the narrow tar probe contract; no real archive is needed for Git fault tests.
const fakeTar=`
 const assert=require('node:assert/strict');
 const fs=require('node:fs'),path=require('node:path');
 const args=process.argv.slice(2);
 assert.equal(process.env.TAR_OPTIONS,undefined);
 if(args[0]==='--version')console.log('synthetic tar version');
 else if(args[0]==='-cf')fs.copyFileSync(path.join(args[3],args[4]),args[1]);
 else if(args[0]==='-xf')fs.copyFileSync(args[1],path.join(args[3],'fixture.bin'));
 else process.exitCode=2;
`;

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
 put('tar',fakeTar);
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
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="rev-parse")console.log(require("node:path").basename(process.cwd()).startsWith("sha1-")?"sha1":"sha256");');
 const checks=report(run([],env),0);
 assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
});

test('preflight requires actual Git SHA-256 capability and cleans up isolated probes on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sha256-probe-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar',fakeTar);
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
    const sha1=require('node:path').basename(process.cwd()).startsWith('sha1-');
    if(args[0]==='init'){
     assert.deepEqual(args,['init','--bare','--object-format='+(sha1?'sha1':'sha256'),'--template=','.']);
     if(!sha1){${init}}
    }else{
     assert.deepEqual(args,['rev-parse','--show-object-format']);
     if(sha1)console.log('sha1');else{${format}}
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

test('preflight also requires actual Git SHA-1 capability and cleans both probes on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sha1-probe-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar',fakeTar);
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch,GIT_DIR:join(root,'caller.git'),GIT_DEFAULT_HASH:'sha256'};
 for(const [init,format,reason] of [
  ['process.exitCode=129','console.log("sha1")','sha1-init-exit-129'],
  ['','console.log("sha256")','sha1-format-mismatch'],
  ['','process.exitCode=3','sha1-format-exit-3'],
  ['','console.log("sha1")',null]
 ]){
  put('git',`
   const assert=require('node:assert/strict');
   const args=process.argv.slice(2);
   if(args[0]==='--version')console.log('synthetic git version');
   else {
    assert.equal(process.env.GIT_DIR,undefined);
    assert.equal(process.env.GIT_DEFAULT_HASH,undefined);
    assert.equal(process.env.GIT_CONFIG_NOSYSTEM,'1');
    const sha1=require('node:path').basename(process.cwd()).startsWith('sha1-');
    if(args[0]==='init'){
     assert.deepEqual(args,['init','--bare','--object-format='+(sha1?'sha1':'sha256'),'--template=','.']);
     if(sha1){${init}}
    }else{
     assert.deepEqual(args,['rev-parse','--show-object-format']);
     if(sha1){${format}}else console.log('sha256');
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

test('both Git object format probes and version run in isolated configuration', {skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-version-isolation-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),trace=join(root,'trace');
 mkdirSync(bin);mkdirSync(scratch);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\n${fakeTar}\n`,{mode:0o700});
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nconst assert=require('node:assert/strict');\nconst fs=require('node:fs');\nconst path=require('node:path');\nassert.equal(process.env.GIT_DIR,undefined);\nassert.equal(process.env.git_config_count,undefined);\nassert.equal(process.env.GIT_CONFIG_NOSYSTEM,'1');\nassert.equal(path.dirname(process.env.GIT_CONFIG_GLOBAL),process.cwd().includes('sha1-')?path.dirname(process.cwd()):process.cwd());\nassert.ok(process.cwd().startsWith(${JSON.stringify(scratch)}+path.sep));\nconst args=process.argv.slice(2);\nconst sha1=path.basename(process.cwd()).startsWith('sha1-');\nfs.appendFileSync(${JSON.stringify(trace)},args[0]+(sha1?':sha1':':sha256')+'\\n');\nif(args[0]==='--version')console.log('synthetic git');\nelse if(args[0]==='rev-parse')console.log(sha1?'sha1':'sha256');\n`,{mode:0o700});
 const cli=fileURLToPath(new URL('./check-lab-prerequisites.mjs',import.meta.url));
 const result=spawnSync(process.execPath,[cli],{cwd:root,env:{...process.env,PATH:bin,TMPDIR:scratch,GIT_DIR:join(root,'caller.git'),git_config_count:'bad'},encoding:'utf8',timeout:30000});
 assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);
 assert.equal(JSON.parse(result.stdout).checks.git.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
 assert.equal(readFileSync(trace,'utf8'),'--version:sha256\ninit:sha256\nrev-parse:sha256\ninit:sha1\nrev-parse:sha1\n');
});

test('preflight requires tar round-trip capability and removes scratch data on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch,TAR_OPTIONS:'--not-a-real-option'};
 const put=(body)=>writeFileSync(join(bin,'tar'),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 for(const [body,reason] of [
  [fakeTar.replace("fs.copyFileSync(path.join(args[3],args[4]),args[1])","process.exitCode=7"),'archive-create-exit-7'],
  [fakeTar.replace("fs.copyFileSync(args[1],path.join(args[3],'fixture.bin'))","process.exitCode=9"),'archive-extract-exit-9'],
  [fakeTar.replace("fs.copyFileSync(args[1],path.join(args[3],'fixture.bin'))","fs.writeFileSync(path.join(args[3],'fixture.bin'),'1234567')"),'archive-content-mismatch'],
  ["console.log('synthetic tar version')",'archive-create-invalid-output'],
  [fakeTar,null]
 ]){
  put(body);
  const checks=report(run([],env),1); // Git is intentionally absent from this PATH.
  assert.deepEqual(checks.tar,reason?{ok:false,version:'synthetic tar version',reason}:{ok:true,version:'synthetic tar version'});
  assert.deepEqual(checks.git,{ok:false,reason:'ENOENT'});
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('preflight rejects missing, empty or nonregular tar create output before extraction',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-output-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const create of ['void 0',"fs.writeFileSync(args[1],'')",'fs.mkdirSync(args[1])','fs.symlinkSync(path.join(args[3],args[4]),args[1])']){
  const body=fakeTar.replace('fs.copyFileSync(path.join(args[3],args[4]),args[1])',create)
   .replace("fs.copyFileSync(args[1],path.join(args[3],'fixture.bin'))","fs.writeFileSync(path.join(args[3],'fixture.bin'),Buffer.from([0,1,10,13,127,128,255]))");
  writeFileSync(join(bin,'tar'),`#!${process.execPath}\n${body}\n`,{mode:0o700});
  const checks=report(run([],env),1);
  assert.deepEqual(checks.tar,{ok:false,version:'synthetic tar version',reason:'archive-create-invalid-output'});
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('preflight rejects extra tar output and a replaced output directory',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-exact-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const extract="fs.copyFileSync(args[1],path.join(args[3],'fixture.bin'))";
 for(const [body,ok] of [
  [fakeTar.replace(extract+';',"{"+extract+";fs.writeFileSync(path.join(args[3],'extra'),'x')}"),false],
  [fakeTar.replace(extract+';',"{"+extract+";fs.mkdirSync(path.join(args[3],'extra'))}"),false],
  [fakeTar.replace(extract+';',"{fs.rmdirSync(args[3]);fs.symlinkSync(path.join(path.dirname(args[1]),'source'),args[3],'dir')}"),false],
  [fakeTar.replace(extract,"fs.copyFileSync(args[1],path.join(args[3],'wrong.bin'))"),false],
  [fakeTar.replace(extract,"fs.copyFileSync(args[1],path.join(args[3],'FIXTURE.BIN'))"),false],
  [fakeTar.replace(extract,"fs.symlinkSync(args[1],path.join(args[3],'fixture.bin'))"),false],
  [fakeTar.replace(extract,"fs.mkdirSync(path.join(args[3],'fixture.bin'))"),false],
  [fakeTar,true]
 ]){
  writeFileSync(join(bin,'tar'),`#!${process.execPath}\n${body}\n`,{mode:0o700});
  const checks=report(run([],env),1);
  assert.deepEqual(checks.tar,ok?{ok:true,version:'synthetic tar version'}:{ok:false,version:'synthetic tar version',reason:'archive-content-mismatch'});
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git capability probes stop after failure and clean scratch on signal or output overflow',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-stage-failure-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),trace=join(root,'trace');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar',fakeTar);
 const run=fixture(t,process.versions.node),env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const stage of ['init','rev-parse'])for(const [failure,reason] of [
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM'],
  ['process.stderr.write("x".repeat(131072))','ENOBUFS']
 ]){
  writeFileSync(trace,'');
  put('git',`
   const {appendFileSync}=require('node:fs');
   const stage=process.argv[2];
   appendFileSync(${JSON.stringify(trace)},stage+'\\n');
   if(stage==='--version')console.log('synthetic git version');
   else if(stage===${JSON.stringify(stage)}){${failure}}
   else if(stage==='rev-parse')console.log('sha256');
  `);
  const checks=report(run([],env),1);
  assert.deepEqual(checks.git,{ok:false,version:'synthetic git version',reason:`sha256-${stage==='init'?'init':'format'}-${reason}`});
  assert.equal(readFileSync(trace,'utf8'),stage==='init'?'--version\ninit\n':'--version\ninit\nrev-parse\n');
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(checks.node.ok,true);assert.equal(checks.sqlite.ok,true);assert.equal(checks.tar.ok,true);
 }
});
