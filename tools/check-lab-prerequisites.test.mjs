import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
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
 for(const [pin,reason] of [[undefined,'pin-unreadable'],['not a version','pin-invalid'],['00.0.0','pin-invalid'],['0.01.0','pin-invalid'],['0.0.01','pin-invalid'],['01.02.03','pin-invalid'],['1.2.3-rc.1','pin-invalid'],['1.2.3.4','pin-invalid']]){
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
 put('git','if(process.argv[2]==="--version")console.log("synthetic git version");else if(process.argv[2]==="init")require("node:fs").mkdirSync(process.argv[6]);else if(process.argv[2]==="rev-parse")console.log(require("node:path").basename(process.cwd()));else if(process.argv[2]==="hash-object")console.log(({"sha1":"3916f684e86f74f3afae1cb356db6fa61a6f31a6","sha256":"79a4a6a127e49fcd831b26fa62a1b8d6239ad766753fc2869b7c2cc39f8731a7"})[require("node:path").basename(process.cwd())]);else if(process.argv[2]==="cat-file")console.log("emergmesh-offline-preflight");');
 const checks=report(run([],env),0);
 assert.deepEqual(checks.git,{ok:true,version:'synthetic git version'});
});

test('preflight requires both Git object formats and cleans isolated probes on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-object-format-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const caller=join(root,'caller.config');writeFileSync(caller,'do not modify');
 const env={...process.env,PATH:bin,TMPDIR:scratch,GIT_DIR:join(root,'caller.git'),GIT_DEFAULT_HASH:'sha1',
  GIT_CONFIG_GLOBAL:caller,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.repositoryformatversion',
  GIT_CONFIG_VALUE_0:'99',gIt_CoNfIg:'mixed-case',git_work_tree:root};
 for(const [failedFormat,mode,reason] of [
  ['sha1','init','sha1-init-exit-129'],['sha256','init','sha256-init-exit-129'],
  ['sha1','mismatch','sha1-format-mismatch'],['sha256','mismatch','sha256-format-mismatch'],
  ['sha1','format','sha1-format-exit-3'],['sha256','format','sha256-format-exit-3'],
  ['sha1','hash','sha1-hash-exit-7'],['sha256','hash','sha256-hash-exit-7'],
  ['sha1','hash-mismatch','sha1-hash-mismatch'],['sha256','hash-mismatch','sha256-hash-mismatch'],
  ['sha1','read','sha1-read-exit-8'],['sha256','read','sha256-read-exit-8'],
  ['sha1','read-mismatch','sha1-read-mismatch'],['sha256','read-mismatch','sha256-read-mismatch'],
  ['sha1','init-after-create','sha1-init-exit-129'],
  ['sha256','init-after-create','sha256-init-exit-129'],
  ['sha1','format-exit-with-output','sha1-format-exit-3'],
  ['sha256','format-exit-with-output','sha256-format-exit-3'],
  ['sha1','hash-exit-with-output','sha1-hash-exit-7'],
  ['sha1','read-exit-with-output','sha1-read-exit-8'],
  ['sha256','hash-exit-with-output','sha256-hash-exit-7'],
  ['sha256','read-exit-with-output','sha256-read-exit-8'],
  [null,null,null]
 ]){
  const log=join(root,'calls');writeFileSync(log,'');
  put('git',`
   const assert=require('node:assert/strict');
   const fs=require('node:fs');const path=require('node:path');
   const args=process.argv.slice(2);
   const failed=${JSON.stringify(failedFormat)},mode=${JSON.stringify(mode)};
   if(args[0]==='--version')console.log('synthetic git version');
   else {
    const probeRoot=args[0]==='init'?process.cwd():path.dirname(process.cwd());
    assert.deepEqual(Object.keys(process.env).filter(key=>/^GIT_/i.test(key)).sort(),['GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM']);
    assert.equal(process.env.GIT_CONFIG_NOSYSTEM,'1');
    assert.equal(process.env.GIT_CONFIG_GLOBAL,path.join(probeRoot,'no-global-config'));
    if(args[0]==='init'){
     const format=args[2].split('=')[1];
     assert.ok(['sha1','sha256'].includes(format));
     assert.deepEqual(args,['init','--bare','--object-format='+format,'--template=',path.join(process.cwd(),format)]);
     fs.appendFileSync(${JSON.stringify(log)},format+'-init\\n');
     if(format===failed&&mode==='init')process.exitCode=129;
     else {
      fs.mkdirSync(args[4]);
      if(format===failed&&mode==='init-after-create')process.exitCode=129;
     }
    }else{
     const format=path.basename(process.cwd());
     const expected=({"sha1":"3916f684e86f74f3afae1cb356db6fa61a6f31a6","sha256":"79a4a6a127e49fcd831b26fa62a1b8d6239ad766753fc2869b7c2cc39f8731a7"})[format];
     if(args[0]==='hash-object'){
      assert.deepEqual(args,['hash-object','-w','--stdin']);
      assert.equal(fs.readFileSync(0,'utf8'),'emergmesh-offline-preflight\\n');
      fs.appendFileSync(${JSON.stringify(log)},format+'-hash\\n');
      if(format===failed&&mode==='hash')process.exitCode=7;
      else {
       console.log(format===failed&&mode==='hash-mismatch'?'0'.repeat(expected.length):expected);
       if(format===failed&&mode==='hash-exit-with-output')process.exitCode=7;
      }
     }else if(args[0]==='cat-file'){
      assert.deepEqual(args,['cat-file','blob',expected]);
      fs.appendFileSync(${JSON.stringify(log)},format+'-read\\n');
      if(format===failed&&mode==='read')process.exitCode=8;
      else {
       console.log(format===failed&&mode==='read-mismatch'?'wrong':'emergmesh-offline-preflight');
       if(format===failed&&mode==='read-exit-with-output')process.exitCode=8;
      }
     }else{
     assert.deepEqual(args,['rev-parse','--show-object-format']);
     fs.appendFileSync(${JSON.stringify(log)},format+'-format\\n');
     if(format===failed&&mode==='format')process.exitCode=3;
     else {
      console.log(format===failed&&mode==='mismatch'?(format==='sha1'?'sha256':'sha1'):format);
      if(format===failed&&mode==='format-exit-with-output')process.exitCode=3;
     }
     }
    }
   }
  `);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  assert.equal(checks.tar.ok,true);
  assert.equal(checks.sqlite.ok,true);
  const calls=['sha1-init','sha1-format','sha1-hash','sha1-read','sha256-init','sha256-format','sha256-hash','sha256-read'];
  const expected=failedFormat?calls.slice(0,calls.indexOf(failedFormat+'-'+(mode==='mismatch'?'format':mode.split('-')[0]))+1):calls;
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),expected);
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(existsSync(env.GIT_DIR),false);
  assert.equal(readFileSync(caller,'utf8'),'do not modify');
 }
});

test('real dual-format Git probe preserves caller repositories on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-real-dual-git-probe-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const isolated={...clean,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'no-global-config')};
 const git=args=>{
  const result=spawnSync('git',args,{env:isolated,encoding:'utf8',timeout:5000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return result.stdout.trim();
 };
 const callers=['sha1','sha256'].map(format=>{
  const dir=join(root,format+'.git');git(['init','--bare','--object-format='+format,'--template=',dir]);
  return {dir,format};
 });
 const snapshot=()=>callers.map(({dir})=>({files:readdirSync(dir,{recursive:true}).sort(),config:readFileSync(join(dir,'config')),head:readFileSync(join(dir,'HEAD'))}));
 const before=snapshot(),run=fixture(t,process.versions.node);
 for(const {dir,format} of callers)for(const pollution of [
  {GIT_DIR:dir,GIT_DEFAULT_HASH:format},
  {GIT_DIR:dir,GIT_CONFIG_COUNT:'not-a-number'}
 ]){
  const checks=report(run([],{...clean,TMPDIR:scratch,...pollution}),0);
  assert.equal(checks.git.ok,true);
  assert.deepEqual(snapshot(),before);
  for(const caller of callers)assert.equal(git(['--git-dir='+caller.dir,'rev-parse','--show-object-format']),caller.format);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('all dual-format Git object stages bound both output streams on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-object-output-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const stages=['sha1','sha256'].flatMap(format=>['init','format','hash','read'].map(stage=>format+'-'+stage));
 // spawnSync on pinned Node counts stdout and stderr together.
 const outputBytes=stage=>{
  const [format,command]=stage.split('-');
  return ({init:0,format:format.length+1,hash:format==='sha1'?41:65,read:Buffer.byteLength('emergmesh-offline-preflight\n')})[command];
 };
 for(const [target,stream,size] of [...stages.flatMap(stage=>[['stdout',131072],['stderr',131072],['stderr',65536-outputBytes(stage)],['stderr',65537-outputBytes(stage)]].map(([stream,size])=>[stage,stream,size])),[null,null,0]]){
  const overflow=target!==null&&size+outputBytes(target)>65536;
  writeFileSync(log,'');
  put('git',`
   const fs=require('node:fs'),path=require('node:path');
   const args=process.argv.slice(2);
   if(args[0]==='--version')console.log('synthetic git version');
   else{
    const init=args[0]==='init',format=init?args[2].split('=')[1]:path.basename(process.cwd());
    const stage=format+'-'+({init:'init','rev-parse':'format','hash-object':'hash','cat-file':'read'})[args[0]];
    fs.appendFileSync(${JSON.stringify(log)},stage+'\\n');
    if(init)fs.mkdirSync(args[4]);
    else if(args[0]==='rev-parse')console.log(format);
    else if(args[0]==='hash-object'){
     fs.readFileSync(0);
     console.log(({sha1:'3916f684e86f74f3afae1cb356db6fa61a6f31a6',sha256:'79a4a6a127e49fcd831b26fa62a1b8d6239ad766753fc2869b7c2cc39f8731a7'})[format]);
    }else if(args[0]==='cat-file')console.log('emergmesh-offline-preflight');
    if(stage===${JSON.stringify(target)})fs.writeSync(${stream==='stderr'?2:1},'x'.repeat(${size}));
   }
  `);
  const checks=report(run([],env),overflow?1:0);
  assert.deepEqual(checks.git,overflow?{ok:false,version:'synthetic git version',reason:target+'-ENOBUFS'}:{ok:true,version:'synthetic git version'});
  assert.equal(checks.sqlite.ok,true);assert.equal(checks.tar.ok,true);assert.equal(checks.node.ok,true);
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),overflow?stages.slice(0,stages.indexOf(target)+1):stages);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git object-stage timeouts reject even correct output and clean scratch on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-object-timeout-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls'),term=join(root,'term');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const stages=['sha1','sha256'].flatMap(format=>['init','format','hash','read'].map(stage=>format+'-'+stage));
 for(const target of [...stages,null]){
  writeFileSync(log,'');
  put('git',`
   const fs=require('node:fs'),path=require('node:path');
   const args=process.argv.slice(2);
   if(args[0]==='--version')console.log('synthetic git version');
   else{
    const init=args[0]==='init',format=init?args[2].split('=')[1]:path.basename(process.cwd());
    const stage=format+'-'+({init:'init','rev-parse':'format','hash-object':'hash','cat-file':'read'})[args[0]];
    fs.appendFileSync(${JSON.stringify(log)},stage+'\\n');
    if(init)fs.mkdirSync(args[4]);
    else if(args[0]==='rev-parse')console.log(format);
    else if(args[0]==='hash-object'){
     fs.readFileSync(0);
     console.log(({sha1:'3916f684e86f74f3afae1cb356db6fa61a6f31a6',sha256:'79a4a6a127e49fcd831b26fa62a1b8d6239ad766753fc2869b7c2cc39f8731a7'})[format]);
    }else if(args[0]==='cat-file')console.log('emergmesh-offline-preflight');
    if(stage===${JSON.stringify(target)}){
     process.on('SIGTERM',()=>fs.writeFileSync(${JSON.stringify(term)},''));
     setTimeout(()=>{},8000);
    }
   }
  `);
  const checks=report(run([],env),target?1:0);
  assert.deepEqual(checks.git,target?{ok:false,version:'synthetic git version',reason:target+'-ETIMEDOUT'}:{ok:true,version:'synthetic git version'});
  assert.equal(checks.sqlite.ok,true);assert.equal(checks.tar.ok,true);assert.equal(checks.node.ok,true);
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),target?stages.slice(0,stages.indexOf(target)+1):stages);
  assert.equal(existsSync(term),false,'timed-out probe must not receive catchable SIGTERM');
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('dual-format preflight isolates Git version from caller configuration and cleans failures',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-version-isolation-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),caller=join(root,'caller.git'),config=join(root,'bad-config'),empty=join(root,'empty-path');
 mkdirSync(scratch);mkdirSync(empty);const bad='[unterminated\n';writeFileSync(config,bad);
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const env={...clean,TMPDIR:scratch};
 const global={GIT_DIR:caller,GIT_CONFIG_GLOBAL:config};
 const inline={GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'',GIT_CONFIG_VALUE_0:'invalid'};
 const run=fixture(t,process.versions.node);
 for(const extra of [{},global,inline,{...global,...inline}]){
  const checks=report(run([],{...env,...extra}),0);
  assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
  assert.equal(existsSync(caller),false);assert.equal(readFileSync(config,'utf8'),bad);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 const unavailable=report(run([],{...env,PATH:empty}),1);
 assert.deepEqual(unavailable.git,{ok:false,reason:'ENOENT'});
 assert.deepEqual(readdirSync(scratch),[]);
});


test('real dual-format Git preflight resolves relative scratch before changing cwd',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-relative-tmp-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools'),cwd=join(root,'other cwd'),scratch=join(cwd,'scratch space');
 mkdirSync(tools);mkdirSync(cwd);mkdirSync(scratch);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const caller=join(root,'caller.config');writeFileSync(caller,'[unterminated\n');
 for(const temp of ['scratch space','./scratch space',scratch]){
  const result=spawnSync(process.execPath,[script],{cwd,env:{...clean,TMPDIR:temp,GIT_CONFIG_GLOBAL:caller},encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.signal,null);
  const checks=report(result,0);
  assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
  assert.equal(checks.sqlite.ok,true);assert.equal(checks.tar.ok,true);
  assert.equal(readFileSync(caller,'utf8'),'[unterminated\n');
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

test('preflight refuses nonregular pins and a FIFO substituted after stat on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-pin-kind-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools'),pin=join(root,'.node-version');mkdirSync(tools);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 const fifo=()=>{
  const p=spawnSync('mkfifo',[pin],{encoding:'utf8',timeout:5000});
  assert.ifError(p.error);assert.equal(p.status,0,p.stderr);
 };
 const check=(args,status)=>{
  const p=spawnSync(process.execPath,[...args,script],{cwd:root,encoding:'utf8',timeout:3000,killSignal:'SIGKILL'});
  assert.ifError(p.error);assert.equal(p.signal,null);
  const checks=report(p,status);
  assert.equal(checks.git.ok,true);assert.equal(checks.tar.ok,true);assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(checks.node,status?{ok:false,actual:process.versions.node,reason:'pin-unreadable'}:{ok:true,actual:process.versions.node,required:process.versions.node});
 };
 mkdirSync(pin);check([],1);rmSync(pin,{recursive:true});
 fifo();check([],1);rmSync(pin);
 writeFileSync(pin,process.versions.node+'\n');check([],0);
 const preload=`import fs from 'node:fs';import {spawnSync} from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {fileURLToPath} from 'node:url';
const stat=fs.statSync,pin=${JSON.stringify(pin)};
fs.statSync=function(path,...args){
 const result=stat.call(this,path,...args);
 if((path instanceof URL?fileURLToPath(path):path)===pin){
  fs.unlinkSync(pin);const made=spawnSync('mkfifo',[pin]);if(made.error||made.status!==0)throw Error('fixture failed');
 }
 return result;
};syncBuiltinESMExports();`;
 check(['--import=data:text/javascript,'+encodeURIComponent(preload)],1);
 rmSync(pin);writeFileSync(pin,process.versions.node+'\n');check([],0);
});

test('preflight bounds pin bytes, including growth beyond the stat size',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-pin-budget-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools'),pin=join(root,'.node-version');mkdirSync(tools);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 const version=process.versions.node;
 const preload=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const stat=fs.fstatSync;
fs.fstatSync=function(fd,...args){const result=stat.call(this,fd,...args);if(result.isFile())result.size=1;return result};
syncBuiltinESMExports();`;
 for(const [size,stale] of [[version.length,false],[4095,false],[4096,false],[4097,false],[65536,false],[4096,true],[4097,true]]){
  writeFileSync(pin,version+' '.repeat(size-version.length));
  const args=stale?['--import=data:text/javascript,'+encodeURIComponent(preload),script]:[script];
  const p=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:30000,windowsHide:true});
  assert.ifError(p.error);assert.equal(p.signal,null);
  const expected=size<=4096;
  assert.equal(p.status,expected?0:1,p.stderr+p.stdout);
  const checks=JSON.parse(p.stdout).checks;
  assert.deepEqual(checks.node,expected?{ok:true,required:version,actual:version}:{ok:false,actual:version,reason:'pin-invalid'});
  for(const key of ['git','tar','sqlite'])assert.equal(checks[key].ok,true);
 }
});

test('dual-format Git preflight isolates version discovery and fallback global config',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-dual-git-discovery-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const caller=join(root,'caller'),scratch=join(caller,'scratch'),home=join(root,'home'),bin=join(root,'bin');
 mkdirSync(caller);mkdirSync(scratch);mkdirSync(home);mkdirSync(bin);
 const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(GIT_|HOME$|XDG_CONFIG_HOME$)/i.test(key)));
 const real=spawnSync('sh',['-c','command -v git'],{env:clean,encoding:'utf8'});
 assert.equal(real.status,0);const git=real.stdout.trim();assert.ok(git.startsWith('/'));
 const setupHome=join(root,'setup-home');mkdirSync(setupHome);
 const init=spawnSync(git,['init','--quiet',caller],{cwd:setupHome,env:{...clean,HOME:setupHome,XDG_CONFIG_HOME:setupHome,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'no-config')},encoding:'utf8'});
 assert.equal(init.status,0,init.stderr);
 const bad='[unterminated\n',local=join(caller,'.git','config'),global=join(home,'.gitconfig');
 writeFileSync(local,bad);writeFileSync(global,bad);
 // Model a Git build that reads configuration during --version and ignores GIT_CONFIG_GLOBAL.
 writeFileSync(join(bin,'git'),`#!${process.execPath}
const {spawnSync}=require('node:child_process');
const env={...process.env};delete env.GIT_CONFIG_GLOBAL;
if(process.argv[2]==='--version'){
 const config=spawnSync(${JSON.stringify(git)},['config','--list'],{env,stdio:'ignore'});
 if(config.status!==0)process.exit(config.status??1);
}
const result=spawnSync(${JSON.stringify(git)},process.argv.slice(2),{env,stdio:'inherit'});
process.exitCode=result.status??1;
`,{mode:0o700});
 const run=fixture(t,process.versions.node);
 for(const [temp,userHome] of [[scratch,root],[root,home],[scratch,home]]){
  const checks=report(run([],{...clean,PATH:bin+':'+clean.PATH,TMPDIR:temp,HOME:userHome,XDG_CONFIG_HOME:userHome}),0);
  assert.equal(checks.git.ok,true);assert.match(checks.git.version,/^git version /);
  assert.equal(readFileSync(local,'utf8'),bad);assert.equal(readFileSync(global,'utf8'),bad);
  assert.deepEqual(readdirSync(temp).filter(name=>name.startsWith('emergmesh-git-probe-')),[]);
 }
});
