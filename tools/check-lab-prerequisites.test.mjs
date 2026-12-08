import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,mkdirSync,readdirSync,rmSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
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
    assert.equal(process.env.GIT_DIR,process.cwd());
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

test('real Git SHA-256 preflight ignores caller repository and config overrides',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-real-git-isolation-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),caller=join(root,'caller.git'),config=join(root,'bad-config');
 mkdirSync(scratch);writeFileSync(config,'[unterminated\n');
 const env={...process.env,TMPDIR:scratch,GIT_DIR:caller,GIT_CONFIG_GLOBAL:config,
  GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'init.defaultObjectFormat',GIT_CONFIG_VALUE_0:'invalid'};
 const run=fixture(t,process.versions.node);
 const checks=report(run([],env),0);
 assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
 assert.equal(existsSync(caller),false);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('Git preflight isolates ancestor discovery and fallback global config',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-discovery-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const caller=join(root,'caller'),scratch=join(caller,'scratch'),home=join(root,'home'),bin=join(root,'bin');
 mkdirSync(caller);mkdirSync(scratch);mkdirSync(home);mkdirSync(bin);
 const real=spawnSync('sh',['-c','command -v git'],{encoding:'utf8'});
 assert.equal(real.status,0);const git=real.stdout.trim();assert.ok(git.startsWith('/'));
 const init=spawnSync(git,['init','--quiet',caller],{encoding:'utf8'});assert.equal(init.status,0,init.stderr);
 const bad='[unterminated\n';
 const local=join(caller,'.git','config'),global=join(home,'.gitconfig');
 writeFileSync(local,bad);writeFileSync(global,bad);
 // Model a Git build that ignores GIT_CONFIG_GLOBAL and discovers configuration during version lookup.
 writeFileSync(join(bin,'git'),`#!${process.execPath}
const {spawnSync}=require('node:child_process');
const env={...process.env};delete env.GIT_CONFIG_GLOBAL;
const run=args=>spawnSync(${JSON.stringify(git)},args,{env,stdio:'inherit'});
if(process.argv[2]==='--version'){
 const config=run(['config','--list']);if(config.status!==0)process.exit(config.status??1);
}
const result=run(process.argv.slice(2));process.exitCode=result.status??1;
`,{mode:0o700});
 const run=fixture(t,process.versions.node);
 const checks=report(run([],{...process.env,PATH:bin+':'+process.env.PATH,TMPDIR:scratch,HOME:home,XDG_CONFIG_HOME:home}),0);
 assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
 assert.equal(readFileSync(local,'utf8'),bad);assert.equal(readFileSync(global,'utf8'),bad);
 assert.deepEqual(readdirSync(scratch),[]);
});


test('Git version failure cleans its isolated directory before any init',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-version-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),bin=join(root,'bin'),calls=join(root,'calls');
 mkdirSync(scratch);mkdirSync(bin);
 const run=fixture(t,process.versions.node);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar version');\n`,{mode:0o700});
 for(const [body,reason] of [
  ['process.exitCode=19','exit-19'],
  ['console.log("   ")','missing-version-output'],
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM']
 ]){
  writeFileSync(calls,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const assert=require('node:assert/strict');
const {appendFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
appendFileSync(${JSON.stringify(calls)},process.argv[2]+'\\n');
assert.equal(process.env.GIT_DIR,process.cwd());
assert.equal(process.env.HOME,process.cwd());
assert.equal(process.env.XDG_CONFIG_HOME,process.cwd());
assert.equal(process.env.GIT_CONFIG_PARAMETERS,undefined);
assert.equal(process.argv[2],'--version');
writeFileSync(join(process.cwd(),'probe-marker'),'temporary');
${body}
`,{mode:0o700});
  const checks=report(run([],{...process.env,PATH:bin,TMPDIR:scratch,GIT_CONFIG_PARAMETERS:'invalid'}),1);
  assert.deepEqual(checks.git,{ok:false,reason});
  assert.equal(checks.tar.ok,true);assert.equal(checks.sqlite.ok,true);
  assert.equal(readFileSync(calls,'utf8'),'--version\n');
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git probe removes partially initialized repositories on init failure',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-init-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),bin=join(root,'bin'),calls=join(root,'calls');
 mkdirSync(scratch);mkdirSync(bin);
 const run=fixture(t,process.versions.node);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar version');\n`,{mode:0o700});
 for(const [body,reason] of [
  ['process.exitCode=19','sha256-init-exit-19'],
  ['process.kill(process.pid,"SIGTERM")','sha256-init-signal-SIGTERM'],
  ['process.stdout.write("x".repeat(131072))','sha256-init-ENOBUFS']
 ]){
  writeFileSync(calls,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const assert=require('node:assert/strict');
const {appendFileSync,mkdirSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const args=process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)},args[0]+'\\n');
assert.equal(process.env.GIT_DIR,process.cwd());
assert.equal(process.env.HOME,process.cwd());
if(args[0]==='--version'){console.log('synthetic git version');}
else{
 assert.deepEqual(args,['init','--bare','--object-format=sha256','--template=','.']);
 mkdirSync(join(process.cwd(),'objects','pack'),{recursive:true});
 writeFileSync(join(process.cwd(),'objects','pack','partial'),'temporary');
 ${body}
}
`,{mode:0o700});
  const checks=report(run([],{...process.env,PATH:bin,TMPDIR:scratch}),1);
  assert.deepEqual(checks.git,{ok:false,version:'synthetic git version',reason});
  assert.equal(checks.tar.ok,true);assert.equal(checks.sqlite.ok,true);
  assert.equal(readFileSync(calls,'utf8'),'--version\ninit\n');
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git probe removes initialized repositories after format verification',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-format-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),bin=join(root,'bin'),calls=join(root,'calls');
 mkdirSync(scratch);mkdirSync(bin);
 const run=fixture(t,process.versions.node);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar version');\n`,{mode:0o700});
 for(const [body,reason] of [
  ['process.exitCode=19','sha256-format-exit-19'],
  ['process.kill(process.pid,"SIGTERM")','sha256-format-signal-SIGTERM'],
  ['process.stdout.write("x".repeat(131072))','sha256-format-ENOBUFS'],
  ['process.on("SIGTERM",()=>{});setTimeout(()=>{},8000);','sha256-format-ETIMEDOUT'],
  ['console.log("sha1")','sha256-format-mismatch'],
  ['console.log("sha256")',null]
 ]){
  writeFileSync(calls,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const assert=require('node:assert/strict');
const {appendFileSync,mkdirSync,writeFileSync,existsSync}=require('node:fs');
const {join}=require('node:path');
const args=process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)},args[0]+'\\n');
assert.equal(process.env.GIT_DIR,process.cwd());
assert.equal(process.env.HOME,process.cwd());
const marker=join(process.cwd(),'objects','pack','partial');
if(args[0]==='--version'){console.log('synthetic git version');}
else if(args[0]==='init'){
 assert.deepEqual(args,['init','--bare','--object-format=sha256','--template=','.']);
 mkdirSync(join(process.cwd(),'objects','pack'),{recursive:true});
 writeFileSync(marker,'temporary');
}else{
 assert.deepEqual(args,['rev-parse','--show-object-format']);
 assert.equal(existsSync(marker),true);
 ${body}
}
`,{mode:0o700});
  const checks=report(run([],{...process.env,PATH:bin,TMPDIR:scratch}),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  assert.equal(checks.tar.ok,true);assert.equal(checks.sqlite.ok,true);
  assert.equal(readFileSync(calls,'utf8'),'--version\ninit\nrev-parse\n');
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('real Git preflight resolves relative temporary directories before changing cwd',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-relative-tmp-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools'),cwd=join(root,'other cwd'),scratch=join(cwd,'scratch space');
 mkdirSync(tools);mkdirSync(cwd);mkdirSync(scratch);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 for(const temp of ['scratch space','./scratch space',scratch]){
  const result=spawnSync(process.execPath,[script],{cwd,env:{...process.env,TMPDIR:temp},encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.signal,null);
  const checks=report(result,0);
  assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git preflight retains caller-relative PATH lookup after changing cwd',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-relative-path-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin space'),scratch=join(root,'scratch'),tools=join(root,'tools');
 mkdirSync(bin);mkdirSync(scratch);mkdirSync(tools);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 for(const command of ['git','tar']){
  const found=spawnSync('sh',['-c','command -v '+command],{encoding:'utf8'});
  assert.equal(found.status,0);const executable=found.stdout.trim();assert.ok(executable.startsWith('/'));
  symlinkSync(executable,join(bin,command));
 }
 const nested=join(root,'nested');mkdirSync(nested);mkdirSync(join(nested,'child'));symlinkSync(join(nested,'child'),join(root,'link'));symlinkSync(bin,join(nested,'other bin'));
 for(const path of ['bin space','./bin space',bin,'link/../other bin','']){
  const cwd=path===''?bin:root;
  const result=spawnSync(process.execPath,[script],{cwd,env:{...process.env,PATH:path,TMPDIR:scratch},encoding:'utf8',timeout:30_000});
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.equal(result.status,0,result.stdout+result.stderr);
  const checks=JSON.parse(result.stdout).checks;
  assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
  assert.equal(checks.tar.ok,true);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git preflight preserves PATH precedence and does not fall through on capability failure',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-path-order-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const first=join(root,'first'),second=join(root,'second'),scratch=join(root,'scratch'),tools=join(root,'tools'),log=join(root,'calls');
 for(const dir of [first,second,scratch,tools])mkdirSync(dir);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 for(const command of ['git','tar']){
  const found=spawnSync('sh',['-c','command -v '+command],{encoding:'utf8'});
  assert.equal(found.status,0);const executable=found.stdout.trim();assert.ok(executable.startsWith('/'));
  symlinkSync(executable,join(second,command));
 }
 writeFileSync(join(first,'git'),`#!${process.execPath}
const fs=require('node:fs');const command=process.argv[2];
fs.appendFileSync(${JSON.stringify(log)},command+'\\n');
if(command==='--version')console.log('synthetic first Git');
else if(command==='init')process.exitCode=0;
else if(command==='rev-parse')console.log('sha1');
else process.exitCode=9;
`,{mode:0o700});
 for(const [path,pass] of [['first:'+second,false],[second+':first',true]]){
  writeFileSync(log,'');
  const result=spawnSync(process.execPath,[script],{cwd:root,env:{...process.env,PATH:path,TMPDIR:scratch},encoding:'utf8',timeout:30_000});
  assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,pass?0:1,result.stdout+result.stderr);
  const report=JSON.parse(result.stdout);assert.equal(report.ok,pass);assert.equal(report.checks.tar.ok,true);
  if(pass){assert.equal(report.checks.git.ok,true);assert.match(report.checks.git.version,/^git version /);assert.equal(readFileSync(log,'utf8'),'');}
  else{assert.deepEqual(report.checks.git,{ok:false,version:'synthetic first Git',reason:'sha256-format-mismatch'});assert.equal(readFileSync(log,'utf8'),'--version\ninit\nrev-parse\n');}
  assert.deepEqual(readdirSync(scratch),[]);
 }
});
