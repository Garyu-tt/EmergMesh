import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,readlinkSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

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

test('real Git SHA-256 probe does not touch an inherited repository or global configuration',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-real-git-isolation-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),caller=join(root,'caller.git'),config=join(root,'global.config');
 mkdirSync(scratch);
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const init=spawnSync('git',['init','--bare','--object-format=sha1','--template=',caller],{env:{...clean,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'absent-config')},encoding:'utf8'});
 assert.ifError(init.error); assert.equal(init.status,0,init.stderr);
 const before=readFileSync(join(caller,'config'));
 writeFileSync(config,'[init]\n	defaultObjectFormat = sha1\n');
 const configBefore=readFileSync(config);
 // Command-scope configuration must also be stripped, even when invalid.
 const env={...clean,TMPDIR:scratch,GIT_DIR:caller,GIT_CONFIG_GLOBAL:config,GIT_DEFAULT_HASH:'sha1'};
 const headBefore=readFileSync(join(caller,'HEAD'));
 const callerEntries=readdirSync(caller).sort();
 const run=fixture(t,process.versions.node);
 // A malformed system config and an unusable template must also be ignored.
 const systemConfig=join(root,'system.config'),template=join(root,'template');
 const objectDir=join(root,'external-objects');
 mkdirSync(template); mkdirSync(objectDir);
 writeFileSync(systemConfig,'not a valid Git configuration\n');
 writeFileSync(join(template,'config'),'not a valid Git configuration\n');
 writeFileSync(join(objectDir,'sentinel'),'external objects\n');
 const systemBefore=readFileSync(systemConfig),templateBefore=readFileSync(join(template,'config'));
 const objectsBefore=readFileSync(join(objectDir,'sentinel'));
 // Test both command configuration forms and independently poisoned filesystem inputs.
 for(const poison of [
  {...env,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'invalid-key-without-section',GIT_CONFIG_VALUE_0:'poison'},
  {...env,GIT_CONFIG_PARAMETERS:"'invalid-key-without-section'='poison'"},
  {...env,GIT_CONFIG_SYSTEM:systemConfig,GIT_CONFIG_NOSYSTEM:'0'},
  {...env,GIT_TEMPLATE_DIR:template,GIT_OBJECT_DIRECTORY:objectDir}
 ]){
  const checks=report(run([],poison),0);
  assert.equal(checks.git.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
  assert.deepEqual(readFileSync(join(caller,'config')),before);
  assert.deepEqual(readFileSync(config),configBefore);
  assert.deepEqual(readFileSync(join(caller,'HEAD')),headBefore);
  assert.deepEqual(readdirSync(caller).sort(),callerEntries);
  assert.deepEqual(readFileSync(systemConfig),systemBefore);
  assert.deepEqual(readFileSync(join(template,'config')),templateBefore);
  assert.deepEqual(readdirSync(template),['config']);
  assert.deepEqual(readFileSync(join(objectDir,'sentinel')),objectsBefore);
  assert.deepEqual(readdirSync(objectDir),['sentinel']);
 }
 const format=spawnSync('git',['--git-dir='+caller,'rev-parse','--show-object-format'],{env:clean,encoding:'utf8'});
 assert.equal(format.status,0,format.stderr); assert.equal(format.stdout.trim(),'sha1');
 // fixture() also uses TMPDIR from this process, not the child override.
 assert.deepEqual(readdirSync(scratch),[]);
});

test('missing Git scratch parent is a structured failure before command execution on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-missing-scratch-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const missing=join(root,'missing'),bin=join(root,'bin'),trace=join(root,'trace');
 mkdirSync(bin);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar version');\n`,{mode:0o700});
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(trace)},'called');\n`,{mode:0o700});
 const run=fixture(t,process.versions.node);
 const checks=report(run([],{...process.env,PATH:bin,TMPDIR:missing}),1);
 assert.deepEqual(checks.git,{ok:false,reason:'sha256-probe-ENOENT'});
 assert.equal(checks.tar.ok,true);
 assert.equal(checks.sqlite.ok,true);
 assert.equal(existsSync(trace),false);
 assert.equal(existsSync(missing),false);
});

test('Git scratch parent that is a file fails without mutation and can be retried on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-scratch-retry-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');
 const sentinel=Buffer.from([0,255,10,10]);
 writeFileSync(scratch,sentinel);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const failed=report(run([],env),1);
 assert.deepEqual(failed.git,{ok:false,reason:'sha256-probe-ENOTDIR'});
 assert.equal(failed.tar.ok,true);
 assert.equal(failed.sqlite.ok,true);
 assert.deepEqual(readFileSync(scratch),sentinel);
 rmSync(scratch);
 mkdirSync(scratch);
 const recovered=report(run([],env),0);
 assert.equal(recovered.git.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('dangling Git scratch alias fails without creating its target and recovers on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-scratch-alias-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),target=join(root,'target');
 symlinkSync('target',scratch,'dir');
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const failed=report(run([],env),1);
 assert.deepEqual(failed.git,{ok:false,reason:'sha256-probe-ENOENT'});
 assert.equal(failed.tar.ok,true);
 assert.equal(failed.sqlite.ok,true);
 assert.equal(readlinkSync(scratch),'target');
 assert.equal(existsSync(target),false);
 mkdirSync(target);
 const recovered=report(run([],env),0);
 assert.equal(recovered.git.ok,true);
 assert.equal(readlinkSync(scratch),'target');
 assert.deepEqual(readdirSync(target),[]);
});

test('cyclic Git scratch alias fails without mutation and recovers on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-scratch-cycle-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),peer=join(root,'peer');
 symlinkSync('peer',scratch,'dir');
 symlinkSync('scratch',peer,'dir');
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const failed=report(run([],env),1);
 assert.deepEqual(failed.git,{ok:false,reason:'sha256-probe-ELOOP'});
 assert.equal(failed.tar.ok,true);
 assert.equal(failed.sqlite.ok,true);
 assert.equal(readlinkSync(scratch),'peer');
 assert.equal(readlinkSync(peer),'scratch');
 rmSync(peer);
 mkdirSync(peer);
 const recovered=report(run([],env),0);
 assert.equal(recovered.git.ok,true);
 assert.equal(readlinkSync(scratch),'peer');
 assert.deepEqual(readdirSync(peer),[]);
});

test('Git scratch alias to a file refuses without changing bytes and recovers on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-scratch-file-alias-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),target=join(root,'target');
 const bytes=Buffer.from([0,255,10,10]);
 writeFileSync(target,bytes);
 symlinkSync('target',scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const failed=report(run([],env),1);
 assert.deepEqual(failed.git,{ok:false,reason:'sha256-probe-ENOTDIR'});
 assert.equal(failed.tar.ok,true);
 assert.equal(failed.sqlite.ok,true);
 assert.equal(readlinkSync(scratch),'target');
 assert.deepEqual(readFileSync(target),bytes);
 rmSync(target);
 mkdirSync(target);
 const recovered=report(run([],env),0);
 assert.equal(recovered.git.ok,true);
 assert.equal(readlinkSync(scratch),'target');
 assert.deepEqual(readdirSync(target),[]);
});

test('real Git scratch probe preserves a literal whitespace alias and unrelated target contents on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-literal-scratch-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const target=join(root,'target with spaces [x]\n'),scratch=join(root,'scratch alias \t');
 mkdirSync(target);
 const sentinel=Buffer.from([0,255,10,13]);
 writeFileSync(join(target,'unrelated'),sentinel);
 symlinkSync('target with spaces [x]\n',scratch,'dir');
 const run=fixture(t,process.versions.node);
 for(let attempt=0;attempt<2;attempt++){
  const checks=report(run([],{...process.env,TMPDIR:scratch}),0);
  assert.equal(checks.git.ok,true);
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.equal(readlinkSync(scratch),'target with spaces [x]\n');
  assert.deepEqual(readdirSync(target),['unrelated']);
  assert.deepEqual(readFileSync(join(target,'unrelated')),sentinel);
 }
});

test('Git init and format timeout clean scratch and allow same-path recovery on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-stage-timeout-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),trace=join(root,'trace');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const stage of ['init','rev-parse',null]){
  writeFileSync(trace,'');
  put('git','const fs=require("node:fs"),a=process.argv[2];fs.appendFileSync('+JSON.stringify(trace)+',a+"\\n");if(a==="--version"){console.log("synthetic git");}else{fs.writeFileSync("partial","probe");if(a==="rev-parse")console.log("sha256");if(a==='+JSON.stringify(stage)+'){process.on("SIGTERM",()=>fs.appendFileSync('+JSON.stringify(trace)+',"TERM\\n"));setTimeout(()=>{},8000)}}');
  const checks=report(run([],env),stage?1:0);
  assert.deepEqual(checks.git,stage?{ok:false,version:'synthetic git',reason:'sha256-'+(stage==='init'?'init':'format')+'-ETIMEDOUT'}:{ok:true,version:'synthetic git'});
  assert.equal(readFileSync(trace,'utf8'),stage==='init'?'--version\ninit\n':'--version\ninit\nrev-parse\n');
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});

test('Git SHA-256 init and format overflow clean isolated scratch on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-overflow-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const stage of ['init','rev-parse',null]){
  put('git',`const a=process.argv[2];if(a==="--version")console.log("synthetic git");else {require("node:fs").writeFileSync("partial","probe");if(a===${JSON.stringify(stage)})process.stderr.write("x".repeat(131072));else if(a==="rev-parse")console.log("sha256");}`);
  const checks=report(run([],env),stage?1:0);
  assert.deepEqual(checks.git,stage?{ok:false,version:'synthetic git',reason:'sha256-'+(stage==='init'?'init':'format')+'-ENOBUFS'}:{ok:true,version:'synthetic git'});
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});

test('Git SHA-256 init and format signal termination clean isolated scratch on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-signal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const stage of ['init','rev-parse',null]){
  put('git',`const a=process.argv[2];if(a==="--version")console.log("synthetic git");else {require("node:fs").writeFileSync("partial","probe");if(a===${JSON.stringify(stage)})process.kill(process.pid,"SIGKILL");else if(a==="rev-parse")console.log("sha256");}`);
  const checks=report(run([],env),stage?1:0);
  assert.deepEqual(checks.git,stage?{ok:false,version:'synthetic git',reason:'sha256-'+(stage==='init'?'init':'format')+'-signal-SIGKILL'}:{ok:true,version:'synthetic git'});
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});

test('TAR version refusal preserves independent successful Git and SQLite checks on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-refusal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('git','if(process.argv[2]==="--version")console.log("synthetic git");else if(process.argv[2]==="rev-parse")console.log("sha256");');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const [body,reason] of [
  ['console.log("plausible tar version");process.exitCode=7','exit-7'],
  ['console.log("   ")','missing-version-output'],
  ['process.kill(process.pid,"SIGKILL")','signal-SIGKILL'],
  ['process.stderr.write("x".repeat(131072))','ENOBUFS'],
  ['process.stdout.write("x".repeat(131072))','ENOBUFS'],
  ['console.log("plausible tar version");process.on("SIGTERM",()=>{});setTimeout(()=>{},8000)','ETIMEDOUT'],
  ['console.log("synthetic tar")',null]
 ]){
  put('tar',body);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.tar,reason?{ok:false,reason}:{ok:true,version:'synthetic tar'});
  assert.deepEqual(checks.git,{ok:true,version:'synthetic git'});
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
 // A non-executable candidate and a missing candidate must fail independently
 // of Git and SQLite. Recreating an executable at the same path recovers.
 const tarPath=join(bin,'tar');
 for(const reason of ['EACCES','ENOENT',null]){
  rmSync(tarPath,{force:true});
  if(reason==='EACCES')writeFileSync(tarPath,'#!'+process.execPath+'\nconsole.log("synthetic tar")\n',{mode:0o600});
  if(reason===null)put('tar','console.log("synthetic tar")');
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.tar,reason?{ok:false,reason}:{ok:true,version:'synthetic tar'});
  assert.deepEqual(checks.git,{ok:true,version:'synthetic git'});
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});


test('Git SHA-256 rejects valid-looking output on failed commands and stops before later stages on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-exit-output-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),trace=join(root,'trace');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const stage of ['--version','init','rev-parse',null]){
  writeFileSync(trace,'');
  put('git','const fs=require("node:fs"),a=process.argv[2];fs.appendFileSync('+JSON.stringify(trace)+',a+"\\n");fs.writeFileSync("partial","probe");console.log(a==="--version"?"synthetic git":a==="rev-parse"?"sha256":"Initialized empty Git repository");if(a==='+JSON.stringify(stage)+')process.exitCode=7;');
  const checks=report(run([],env),stage?1:0);
  const expected=stage==='--version'?{ok:false,reason:'exit-7'}:stage?{ok:false,version:'synthetic git',reason:'sha256-'+(stage==='init'?'init':'format')+'-exit-7'}:{ok:true,version:'synthetic git'};
  assert.deepEqual(checks.git,expected);
  assert.equal(readFileSync(trace,'utf8'),stage==='--version'?'--version\n':stage==='init'?'--version\ninit\n':'--version\ninit\nrev-parse\n');
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});

test('Git and TAR failures are reported together and recover independently on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-dual-refusal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 const run=fixture(t,process.versions.node),env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const [gitFails,tarFails] of [[true,true],[false,true],[true,false],[false,false]]){
  put('git','const a=process.argv[2]; if(a==="--version")console.log("synthetic git");else if(a==="init")require("node:fs").writeFileSync("partial","probe");else console.log('+JSON.stringify(gitFails?'sha1':'sha256')+');');
  put('tar','console.log("synthetic tar");'+(tarFails?'process.exitCode=9;':''));
  const checks=report(run([],env),gitFails||tarFails?1:0);
  assert.deepEqual(checks.git,gitFails?{ok:false,version:'synthetic git',reason:'sha256-format-mismatch'}:{ok:true,version:'synthetic git'});
  assert.deepEqual(checks.tar,tarFails?{ok:false,reason:'exit-9'}:{ok:true,version:'synthetic tar'});
  assert.equal(checks.sqlite.ok,true);assert.equal(checks.node.ok,true);
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});

test('Node pin, SQLite, Git and TAR failures are reported independently on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sqlite-refusal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);
 writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 const runs=[fixture(t,'0.0.0'),fixture(t,process.versions.node)],env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const pinMismatch of [true,false]){
 const run=runs[pinMismatch?0:1];
 for(const [sqliteDisabled,gitFails,tarFails] of [[true,true,true],[true,true,false],[true,false,true],[true,false,false],[false,true,true],[false,true,false],[false,false,true],[false,false,false]]){
  put('git','const a=process.argv[2];if(a==="--version")console.log("synthetic git");else if(a==="init")require("node:fs").writeFileSync("partial","probe");else console.log('+JSON.stringify(gitFails?'sha1':'sha256')+');');
  put('tar','console.log("synthetic tar");'+(tarFails?'process.exitCode=9;':''));
  const checks=report(run([],{...env,NODE_OPTIONS:sqliteDisabled?'--no-experimental-sqlite':''}),pinMismatch||sqliteDisabled||gitFails||tarFails?1:0);
  if(sqliteDisabled)assert.deepEqual(checks.sqlite,{ok:false,reason:'ERR_UNKNOWN_BUILTIN_MODULE'});
  else {assert.equal(checks.sqlite.ok,true);assert.ok(checks.sqlite.version)}
  assert.deepEqual(checks.git,gitFails?{ok:false,version:'synthetic git',reason:'sha256-format-mismatch'}:{ok:true,version:'synthetic git'});
  assert.deepEqual(checks.tar,tarFails?{ok:false,reason:'exit-9'}:{ok:true,version:'synthetic tar'});
  assert.deepEqual(checks.node,{ok:!pinMismatch,required:pinMismatch?'0.0.0':process.versions.node,actual:process.versions.node});
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
 }
});

test('relative Git scratch uses an absolute isolated global config in every probe',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-relative-scratch-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch space'),trace=join(root,'trace');
 mkdirSync(bin);mkdirSync(scratch);
 const sentinel=Buffer.from([0,255,10]);writeFileSync(join(scratch,'unrelated'),sentinel);
 const put=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body+'\n',{mode:0o700});
 put('tar','console.log("synthetic tar")');
 put('git','const p=require("node:path"),fs=require("node:fs"),a=process.argv[2];fs.appendFileSync('+JSON.stringify(trace)+',a+"\\n");if(process.env.GIT_CONFIG_GLOBAL!==p.join(process.cwd(),"no-global-config"))process.exit(8);if(a==="--version")console.log("synthetic git");else if(a==="rev-parse")console.log("sha256");');
 const script=new URL('./check-lab-prerequisites.mjs',import.meta.url);
 for(const temp of ['scratch space','./scratch space',scratch]){
  writeFileSync(trace,'');
  const result=spawnSync(process.execPath,[fileURLToPath(script)],{cwd:root,env:{...process.env,PATH:bin,TMPDIR:temp},encoding:'utf8',timeout:30_000});
  assert.ifError(result.error);
  const checks=report(result,0);
  assert.deepEqual(checks.git,{ok:true,version:'synthetic git'});
  assert.equal(readFileSync(trace,'utf8'),'--version\ninit\nrev-parse\n');
  assert.deepEqual(readdirSync(scratch),['unrelated']);
  assert.deepEqual(readFileSync(join(scratch,'unrelated')),sentinel);
 }
});
