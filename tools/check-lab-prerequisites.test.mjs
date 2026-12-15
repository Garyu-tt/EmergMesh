import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,readFileSync,statSync,existsSync,mkdtempSync,mkdirSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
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
 if(typeof pin==='function')pin(join(root,'.node-version'));
 else if(pin!==undefined)writeFileSync(join(root,'.node-version'),pin);
 return (args=[],env=process.env,nodeArgs=[])=>{
  const result=spawnSync(process.execPath,[...nodeArgs,script,...args],{cwd,env,encoding:'utf8',timeout:30_000,windowsHide:true});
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
test('preflight rejects noncanonical zero-padded version components',t=>{
 const actual=process.versions.node;
 for(const pin of ['01.2.3','1.02.3','1.2.03','00.0.0','0.00.0','0.0.00']){
  const checks=report(fixture(t,pin)(),1);
  assert.deepEqual(checks.node,{ok:false,actual,reason:'pin-invalid'});
  assert.equal(checks.sqlite.ok,true);
 }
 assert.deepEqual(report(fixture(t,'0.0.0')(),1).node,{ok:false,required:'0.0.0',actual});
 assert.deepEqual(report(fixture(t,actual+'\r\n')(),0).node,{ok:true,required:actual,actual});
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

test('preflight bounds pin bytes and rejects malformed UTF-8 and nonregular files',t=>{
 const version=process.versions.node;
 const exact=version+' '.repeat(128-Buffer.byteLength(version));
 assert.equal(report(fixture(t,exact)(),0).node.ok,true);
 assert.equal(report(fixture(t,exact+' ')(),1).node.reason,'pin-invalid');
 assert.equal(report(fixture(t,Buffer.concat([Buffer.from(version),Buffer.from([255])]))(),1).node.reason,'pin-unreadable');
 assert.equal(report(fixture(t,path=>mkdirSync(path))(),1).node.reason,'pin-unreadable');
 if(process.platform==='linux'){
  const run=fixture(t,path=>{
   const created=spawnSync('mkfifo',[path],{encoding:'utf8',timeout:5000});
   assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
  });
  assert.equal(report(run(),1).node.reason,'pin-unreadable');
 }
});

test('preflight rejects pin metadata changes during a same-length read',t=>{
 let pin,hook;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','touch-pin.cjs');
  writeFileSync(pin,process.versions.node);
  writeFileSync(hook,`
   const fs=require('node:fs');
   const {fileURLToPath}=require('node:url');
   const {syncBuiltinESMExports}=require('node:module');
   const pin=${JSON.stringify(pin)};
   const open=fs.openSync,read=fs.readSync;
   let target,touched=false;
   fs.openSync=function(path,...args){
    const fd=open.call(this,path,...args);
    if(path instanceof URL&&fileURLToPath(path)===pin)target=fd;
    return fd;
   };
   fs.readSync=function(fd,...args){
    const n=read.call(this,fd,...args);
    if(fd===target&&n>0&&!touched){
     touched=true;fs.utimesSync(pin,1,1);
    }
    return n;
   };
   syncBuiltinESMExports();
  `);
 });
 const before=statSync(pin,{bigint:true});
 const checks=report(run([],process.env,['--require',hook]),1);
 assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:'pin-invalid'});
 assert.notEqual(statSync(pin,{bigint:true}).mtimeNs,before.mtimeNs);
 assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight refuses a FIFO substituted at descriptor acquisition',{skip:process.platform!=='linux'},t=>{
 let pin,hook,events;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','substitute-pin.cjs');events=join(path,'..','events');
  writeFileSync(pin,process.versions.node);
  const fifo=join(path,'..','fifo');
  const created=spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});
  assert.ifError(created.error);assert.equal(created.status,0,created.stderr);
  writeFileSync(hook,`
   const fs=require('node:fs');
   const {fileURLToPath}=require('node:url');
   const {syncBuiltinESMExports}=require('node:module');
   const pin=${JSON.stringify(pin)},fifo=${JSON.stringify(fifo)},events=${JSON.stringify(events)};
   const open=fs.openSync,read=fs.readSync,close=fs.closeSync;
   let target;
   fs.openSync=function(path,flags,...args){
    if(path instanceof URL&&fileURLToPath(path)===pin){
     // Fail deterministically rather than hanging if nonblocking is lost.
     if(!(flags&fs.constants.O_NONBLOCK))throw Error('missing nonblocking flag');
     target=open.call(this,fifo,flags,...args);
     fs.appendFileSync(events,'open\\n');
     return target;
    }
    return open.call(this,path,flags,...args);
   };
   fs.readSync=function(fd,...args){
    if(fd===target){fs.appendFileSync(events,'read\\n');throw Error('unexpected FIFO read');}
    return read.call(this,fd,...args);
   };
   fs.closeSync=function(fd){
    if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}
    return close.call(this,fd);
   };
   syncBuiltinESMExports();
  `);
 });
 const checks=report(run([], {...process.env,NODE_OPTIONS:'--require '+JSON.stringify(hook)}),1);
 assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:'pin-unreadable'});
 assert.equal(readFileSync(events,'utf8'),'open\nclose\n');
 assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight refuses a different regular pin substituted at descriptor acquisition',{skip:process.platform!=='linux'},t=>{
 let pin,hook,events;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','substitute-pin.cjs');events=join(path,'..','events');
  writeFileSync(pin,process.versions.node);
  const other=join(path,'..','other-pin');
  writeFileSync(other,process.versions.node);
  writeFileSync(hook,`
   const fs=require('node:fs');
   const {fileURLToPath}=require('node:url');
   const {syncBuiltinESMExports}=require('node:module');
   const pin=${JSON.stringify(pin)},other=${JSON.stringify(other)},events=${JSON.stringify(events)};
   const open=fs.openSync,read=fs.readSync,close=fs.closeSync;
   let target;
   fs.openSync=function(path,flags,...args){
    if(path instanceof URL&&fileURLToPath(path)===pin){
     // Fail deterministically rather than hanging if nonblocking is lost.
     if(!(flags&fs.constants.O_NONBLOCK))throw Error('missing nonblocking flag');
     target=open.call(this,other,flags,...args);
     fs.appendFileSync(events,'open\\n');
     return target;
    }
    return open.call(this,path,flags,...args);
   };
   fs.readSync=function(fd,...args){
    if(fd===target){fs.appendFileSync(events,'read\\n');throw Error('unexpected substituted pin read');}
    return read.call(this,fd,...args);
   };
   fs.closeSync=function(fd){
    if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}
    return close.call(this,fd);
   };
   syncBuiltinESMExports();
  `);
 });
 const checks=report(run([], {...process.env,NODE_OPTIONS:'--require '+JSON.stringify(hook)}),1);
 assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:'pin-invalid'});
 assert.equal(readFileSync(events,'utf8'),'open\nclose\n');
 assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight rejects a pin pathname changed during the descriptor read',{skip:process.platform!=='linux'},t=>{
 for(const mode of ['retarget','remove','directory']){
  let pin,original,other,hook,events;
  const run=fixture(t,path=>{
   pin=path;original=join(path,'..','original');other=join(path,'..','other');
   hook=join(path,'..','change-path.cjs');events=join(path,'..','events');
   writeFileSync(original,process.versions.node);
   writeFileSync(other,process.versions.node);
   symlinkSync(original,pin);
   writeFileSync(hook,[
    "const fs=require('node:fs');",
    "const {fileURLToPath}=require('node:url');",
    "const {syncBuiltinESMExports}=require('node:module');",
    "const pin="+JSON.stringify(pin)+",other="+JSON.stringify(other)+",events="+JSON.stringify(events)+",mode="+JSON.stringify(mode)+";",
    "const open=fs.openSync,read=fs.readSync,close=fs.closeSync;",
    "let target,changed=false;",
    "fs.openSync=function(path,...args){const fd=open.call(this,path,...args);if(path instanceof URL&&fileURLToPath(path)===pin)target=fd;return fd;};",
    "fs.readSync=function(fd,...args){const n=read.call(this,fd,...args);if(fd===target&&n>0&&!changed){changed=true;fs.unlinkSync(pin);if(mode==='retarget')fs.symlinkSync(other,pin);if(mode==='directory')fs.mkdirSync(pin);fs.appendFileSync(events,'changed\\n');}return n;};",
    "fs.closeSync=function(fd){if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}return close.call(this,fd);};",
    "syncBuiltinESMExports();"
   ].join('\n'));
  });
  const before=statSync(original,{bigint:true});
  const checks=report(run([],process.env,['--require',hook]),1);
  assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:mode==='remove'?'pin-unreadable':'pin-invalid'});
  assert.equal(readFileSync(events,'utf8'),'changed\nclose\n');
  const after=statSync(original,{bigint:true});
  for(const field of ['dev','ino','size','mtimeNs','ctimeNs'])assert.equal(after[field],before[field]);
  assert.equal(readFileSync(original,'utf8'),process.versions.node);
  assert.equal(readFileSync(other,'utf8'),process.versions.node);
  if(mode!=='remove')rmSync(pin,{recursive:true});
  symlinkSync(original,pin);
  assert.equal(report(run(),0).node.ok,true);
 }
});

test('preflight handles fragmented pin reads and rejects premature EOF',t=>{
 for(const mode of ['fragmented','premature']){
  let pin,hook,events;
  const version=process.versions.node;
  const run=fixture(t,path=>{
   pin=path;hook=join(path,'..','short-read.cjs');events=join(path,'..','events');
   writeFileSync(pin,version+'\n');
   writeFileSync(hook,[
    "const fs=require('node:fs');",
    "const {fileURLToPath}=require('node:url');",
    "const {syncBuiltinESMExports}=require('node:module');",
    "const pin="+JSON.stringify(pin)+",events="+JSON.stringify(events)+",mode="+JSON.stringify(mode)+";",
    "const open=fs.openSync,read=fs.readSync,close=fs.closeSync;",
    "let target,reads=0;",
    "fs.openSync=function(path,...args){const fd=open.call(this,path,...args);if(path instanceof URL&&fileURLToPath(path)===pin)target=fd;return fd;};",
    "fs.readSync=function(fd,buffer,offset,length,position){if(fd!==target)return read.call(this,fd,buffer,offset,length,position);reads++;const n=mode==='premature'&&reads>1?0:read.call(this,fd,buffer,offset,Math.min(length,mode==='premature'?Buffer.byteLength(process.versions.node):2),position);fs.appendFileSync(events,'read:'+n+'\\n');return n;};",
    "fs.closeSync=function(fd){if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}return close.call(this,fd);};",
    "syncBuiltinESMExports();"
   ].join('\n'));
  });
  const checks=report(run([],process.env,['--require',hook]),mode==='fragmented'?0:1);
  assert.deepEqual(checks.node,mode==='fragmented'?{ok:true,actual:version,required:version}:{ok:false,actual:version,reason:'pin-invalid'});
  const trace=readFileSync(events,'utf8').trim().split('\n');
  assert.equal(trace.at(-1),'close');
  assert.equal(trace.filter(event=>event==='close').length,1);
  assert.equal(trace.at(-2),'read:0');
  assert.equal(trace[0],'read:'+(mode==='fragmented'?2:Buffer.byteLength(version)));
  assert.equal(trace.slice(0,-2).reduce((sum,event)=>sum+Number(event.slice(5)),0),mode==='fragmented'?Buffer.byteLength(version+'\n'):Buffer.byteLength(version));
  assert.equal(readFileSync(pin,'utf8'),version+'\n');
  assert.equal(report(run(),0).node.ok,true);
 }
});

test('preflight rejects metadata changes between final descriptor and pathname snapshots',t=>{
 let pin,hook,events;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','late-touch.cjs');events=join(path,'..','events');
  writeFileSync(pin,process.versions.node);
  writeFileSync(hook,[
   "const fs=require('node:fs');",
   "const {fileURLToPath}=require('node:url');",
   "const {syncBuiltinESMExports}=require('node:module');",
   "const pin="+JSON.stringify(pin)+",events="+JSON.stringify(events)+";",
   "const open=fs.openSync,fstat=fs.fstatSync,close=fs.closeSync;",
   "let target,calls=0;",
   "fs.openSync=function(path,...args){const fd=open.call(this,path,...args);if(path instanceof URL&&fileURLToPath(path)===pin)target=fd;return fd;};",
   "fs.fstatSync=function(fd,...args){const result=fstat.call(this,fd,...args);if(fd===target&&++calls===2){fs.utimesSync(pin,1,1);fs.appendFileSync(events,'changed\\n');}return result;};",
   "fs.closeSync=function(fd){if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}return close.call(this,fd);};",
   "syncBuiltinESMExports();"
  ].join('\n'));
 });
 const before=statSync(pin,{bigint:true});
 assert.deepEqual(report(run([],process.env,['--require',hook]),1).node,
  {ok:false,actual:process.versions.node,reason:'pin-invalid'});
 assert.equal(readFileSync(events,'utf8'),'changed\nclose\n');
 const after=statSync(pin,{bigint:true});
 assert.equal(after.size,before.size);
 assert.notEqual(after.mtimeNs,before.mtimeNs);
 assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight rejects pin metadata drift before descriptor acquisition',t=>{
 let pin,hook,events;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','early-touch.cjs');events=join(path,'..','events');
  writeFileSync(pin,process.versions.node);
  writeFileSync(hook,[
   "const fs=require('node:fs');",
   "const {fileURLToPath}=require('node:url');",
   "const {syncBuiltinESMExports}=require('node:module');",
   "const pin="+JSON.stringify(pin)+",events="+JSON.stringify(events)+";",
   "const open=fs.openSync,read=fs.readSync,close=fs.closeSync;",
   "let target;",
   "fs.openSync=function(path,...args){if(path instanceof URL&&fileURLToPath(path)===pin){fs.utimesSync(pin,1,1);target=open.call(this,path,...args);fs.appendFileSync(events,'open\\n');return target;}return open.call(this,path,...args);};",
   "fs.readSync=function(fd,...args){if(fd===target)fs.appendFileSync(events,'read\\n');return read.call(this,fd,...args);};",
   "fs.closeSync=function(fd){if(fd===target){close.call(this,fd);target=undefined;fs.appendFileSync(events,'close\\n');return;}return close.call(this,fd);};",
   "syncBuiltinESMExports();"
  ].join('\n'));
 });
 const before=statSync(pin,{bigint:true});
 assert.deepEqual(report(run([],process.env,['--require',hook]),1).node,
  {ok:false,actual:process.versions.node,reason:'pin-invalid'});
 assert.equal(readFileSync(events,'utf8'),'open\nclose\n');
 const after=statSync(pin,{bigint:true});
 assert.equal(after.size,before.size);
 assert.notEqual(after.mtimeNs,before.mtimeNs);
 assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight refuses oversized pin before descriptor acquisition',t=>{
 let pin,hook;
 const version=process.versions.node;
 const oversized=version+' '.repeat(129-Buffer.byteLength(version));
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','deny-open.cjs');
  writeFileSync(pin,oversized);
  writeFileSync(hook,[
   "const fs=require('node:fs'),{fileURLToPath}=require('node:url');",
   "const pin="+JSON.stringify(pin)+",open=fs.openSync;",
   "fs.openSync=function(path,...args){if(path instanceof URL&&fileURLToPath(path)===pin){process.stderr.write('unexpected pin open\\n');throw Error('unexpected pin open');}return open.call(this,path,...args);};",
   "require('node:module').syncBuiltinESMExports();"
  ].join('\n'));
 });
 const result=run([],process.env,['--require',hook]);
 assert.deepEqual(report(result,1).node,{ok:false,actual:version,reason:'pin-invalid'});
 assert.doesNotMatch(result.stderr,/unexpected pin open/);
 assert.equal(readFileSync(pin,'utf8'),oversized);
 writeFileSync(pin,version+' '.repeat(128-Buffer.byteLength(version)));
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight confirms a missing Windows pathname volume serial using two handles',t=>{
 let pin,hook;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','windows-volume.cjs');
  writeFileSync(pin,process.versions.node);
  writeFileSync(hook,[
   "const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');",
   "const pin="+JSON.stringify(pin)+",mode=process.env.PIN_VOLUME_TEST;",
   "const {statSync,openSync,fstatSync,closeSync}=fs;const fds=[];let checks=0;",
   "const platform=Object.getOwnPropertyDescriptor(process,'platform');",
   "const target=p=>p instanceof URL&&fileURLToPath(p)===pin;",
   "fs.statSync=function(p,...args){const v=statSync.call(this,p,...args);if(!target(p))return v;checks++;if(checks===1)Object.defineProperty(process,'platform',{value:'win32'});v.dev=mode==='path-dev'?43n:0n;if(checks===3){if(mode==='late-error')throw Error('late stat');if(mode==='late-type')v.isFile=()=>false;else if(mode.startsWith('late-'))v[mode.slice(5)]+=1n;}return v;};",
   "fs.openSync=function(p,...args){if(!target(p))return openSync.call(this,p,...args);if(mode==='reopen-error'&&fds.length===1)throw Error('open');const fd=openSync.call(this,p,...args);fds.push(fd);return fd;};",
   "fs.fstatSync=function(fd,...args){const v=fstatSync.call(this,fd,...args);if(!fds.includes(fd))return v;v.dev=42n;if(fd===fds[1]){if(mode==='stat-error')throw Error('stat');if(mode==='type')v.isFile=()=>false;else if(['dev','ino','size','mtimeNs','ctimeNs'].includes(mode))v[mode]+=1n;}return v;};",
   "fs.closeSync=function(fd,...args){try{return closeSync.call(this,fd,...args);}finally{if(fd===fds[0])Object.defineProperty(process,'platform',platform);}};",
   "require('node:module').syncBuiltinESMExports();",
   "process.on('exit',()=>{assert.equal(process.platform,platform.value);assert.equal(fds.length,['path-dev','reopen-error'].includes(mode)?1:2);for(const fd of fds)assert.throws(()=>fstatSync(fd),{code:'EBADF'});process.stderr.write('pin handles closed\\n');});"
  ].join('\n'));
 });
 for(const mode of ['clean','dev','ino','size','mtimeNs','ctimeNs','type','reopen-error','stat-error','late-dev','late-ino','late-size','late-mtimeNs','late-ctimeNs','late-type','late-error','path-dev']){
  const result=run([],{...process.env,PIN_VOLUME_TEST:mode},['--require',hook]);
  const checks=report(result,mode==='clean'?0:1);
  const actual=process.versions.node;
  const reason=['reopen-error','stat-error','late-error'].includes(mode)?'pin-unreadable':'pin-invalid';
  assert.deepEqual(checks.node,mode==='clean'?{ok:true,required:actual,actual}:{ok:false,actual,reason},mode);
  for(const key of ['sqlite','git','tar'])assert.equal(checks[key].ok,true,`${mode}: ${key}`);
  assert.match(result.stderr,/pin handles closed/);
  assert.equal(readFileSync(pin,'utf8'),process.versions.node);
 }
});

test('preflight pin I/O failures respect descriptor ownership',t=>{
 for(const mode of ['stat','open','read']){
  let pin,hook,events;
  const run=fixture(t,path=>{
   pin=path;hook=join(path,'..','pin-fault.cjs');events=join(path,'..','events');
   writeFileSync(pin,process.versions.node);
   writeFileSync(hook,[
    "const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');",
    "const pin="+JSON.stringify(pin)+",events="+JSON.stringify(events)+",mode="+JSON.stringify(mode)+";",
    "const {statSync,openSync,readSync,closeSync,fstatSync}=fs;let fd;",
    "const target=p=>p instanceof URL&&fileURLToPath(p)===pin;",
    "const note=s=>fs.appendFileSync(events,s+'\\n');",
    "fs.statSync=function(p,...a){if(target(p)){note('stat');if(mode==='stat')throw Error('injected stat');}return statSync.call(this,p,...a);};",
    "fs.openSync=function(p,...a){if(!target(p))return openSync.call(this,p,...a);note('open');if(mode==='open')throw Error('injected open');fd=openSync.call(this,p,...a);return fd;};",
    "fs.readSync=function(n,...a){if(fd!==undefined&&n===fd){note('read');throw Error('injected read');}return readSync.call(this,n,...a);};",
    "fs.closeSync=function(n,...a){if(fd!==undefined&&n===fd){note('close');const result=closeSync.call(this,n,...a);assert.throws(()=>fstatSync(n),{code:'EBADF'});fd=undefined;return result;}return closeSync.call(this,n,...a);};",
    "require('node:module').syncBuiltinESMExports();"
   ].join('\n'));
  });
  const checks=report(run([],process.env,['--require',hook]),1);
  assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:'pin-unreadable'});
  for(const key of ['sqlite','git','tar'])assert.equal(checks[key].ok,true,key);
  assert.equal(readFileSync(events,'utf8'),{stat:'stat\n',open:'stat\nopen\n',read:'stat\nopen\nread\nclose\n'}[mode]);
  assert.equal(readFileSync(pin,'utf8'),process.versions.node);
  assert.equal(report(run(),0).node.ok,true);
 }
});

for(const field of ['type','dev','ino'])test(`preflight refuses post-read pin descriptor ${field} drift`,t=>{
 let pin,hook;
 const version=process.versions.node;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','post-read-identity.cjs');
  writeFileSync(pin,version);
  writeFileSync(hook,[
   "const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');",
   "const pin="+JSON.stringify(pin)+",field="+JSON.stringify(field)+";",
   "const {openSync,fstatSync,closeSync}=fs;const fds=[];let snapshots=0,closed=0;",
   "fs.openSync=function(p,...args){const fd=openSync.call(this,p,...args);if(p instanceof URL&&fileURLToPath(p)===pin)fds.push(fd);return fd;};",
   "fs.fstatSync=function(fd,...args){const v=fstatSync.call(this,fd,...args);if(fd===fds[0]&&++snapshots===2){if(field==='type')v.isFile=()=>false;else v[field]+=1n;}return v;};",
   "fs.closeSync=function(fd,...args){if(fd===fds[0])closed++;return closeSync.call(this,fd,...args);};",
   "require('node:module').syncBuiltinESMExports();",
   "process.on('exit',()=>{assert.equal(fds.length,1);assert.equal(snapshots,2);assert.equal(closed,1);assert.throws(()=>fstatSync(fds[0]),{code:'EBADF'});process.stderr.write('pin descriptor closed\\n');});"
  ].join('\n'));
 });
 const result=run([],process.env,['--require',hook]);
 const checks=report(result,1);
 assert.deepEqual(checks.node,{ok:false,actual:version,reason:'pin-invalid'});
 for(const key of ['sqlite','git','tar'])assert.equal(checks[key].ok,true,key);
 assert.match(result.stderr,/pin descriptor closed/);
 assert.equal(readFileSync(pin,'utf8'),version);
 assert.equal(report(run(),0).node.ok,true);
});

test('preflight closes each pin handle on snapshot and cleanup faults',t=>{
 for(const simulate of [false,true])for(const mode of ['first-stat','second-stat','close-first',...(simulate?['close-second']:[])]){
  let pin,hook;
  const run=fixture(t,path=>{
   pin=path;hook=join(path,'..','descriptor-fault.cjs');
   writeFileSync(pin,process.versions.node);
   writeFileSync(hook,[
    "const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');",
    "const pin="+JSON.stringify(pin)+",mode="+JSON.stringify(mode)+",simulate="+JSON.stringify(simulate)+";",
    "const {statSync,openSync,fstatSync,readSync,closeSync}=fs;const fds=[],closed=[],stats=[];let initial,reads=0,needsVerify=false,injected=false;",
    "const platform=Object.getOwnPropertyDescriptor(process,'platform');const target=p=>p instanceof URL&&fileURLToPath(p)===pin;",
    "fs.statSync=function(p,...args){const v=statSync.call(this,p,...args);if(target(p)){if(simulate){Object.defineProperty(process,'platform',{value:'win32'});v.dev=0n;}if(initial===undefined)initial=v.dev;}return v;};",
    "fs.openSync=function(p,...args){const fd=openSync.call(this,p,...args);if(target(p)){fds.push(fd);stats.push(0);}return fd;};",
    "fs.fstatSync=function(fd,...args){const i=fds.indexOf(fd);if(i<0||closed.includes(fd))return fstatSync.call(this,fd,...args);stats[i]++;if(i===0&&stats[i]===(mode==='first-stat'?1:mode==='second-stat'?2:0)){injected=true;throw Error('injected stat');}const v=fstatSync.call(this,fd,...args);if(simulate)v.dev=42n;if(i===0&&stats[i]===1)needsVerify=process.platform==='win32'&&initial===0n&&v.dev!==0n;return v;};",
    "fs.readSync=function(fd,...args){if(fds.includes(fd)&&!closed.includes(fd))reads++;return readSync.call(this,fd,...args);};",
    "fs.closeSync=function(fd,...args){const i=fds.indexOf(fd);if(i<0||closed.includes(fd))return closeSync.call(this,fd,...args);try{const result=closeSync.call(this,fd,...args);assert.throws(()=>fstatSync(fd),{code:'EBADF'});closed.push(fd);if(mode===(i===0?'close-first':'close-second')){injected=true;throw Error('injected close');}return result;}finally{if(i===0)Object.defineProperty(process,'platform',platform);}};",
    "require('node:module').syncBuiltinESMExports();",
    "process.on('exit',()=>{const two=mode.startsWith('close-')&&needsVerify;assert.equal(injected,true);assert.equal(fds.length,two?2:1);assert.deepEqual(closed,[...fds].reverse());assert.deepEqual(stats,two?[2,1]:[mode==='first-stat'?1:2]);assert.equal(reads===0,mode==='first-stat');assert.equal(process.platform,platform.value);if(simulate&&mode.startsWith('close-'))assert.equal(two,true);process.stderr.write('pin fault verified\\n');});"
   ].join('\n'));
  });
  const result=run([],process.env,['--require',hook]);
  const checks=report(result,1);
  assert.deepEqual(checks.node,{ok:false,actual:process.versions.node,reason:'pin-unreadable'},`${simulate}: ${mode}`);
  for(const key of ['sqlite','git','tar'])assert.equal(checks[key].ok,true,key);
  assert.match(result.stderr,/pin fault verified/,`${simulate}: ${mode}: ${result.stderr}`);
  assert.equal(readFileSync(pin,'utf8'),process.versions.node);
  assert.equal(report(run(),0).node.ok,true);
 }
});

test('preflight refuses malformed UTF-8 sequences without modifying the pin',t=>{
 const actual=process.versions.node;
 for(const [name,sequence] of [
  ['isolated continuation',[0x80]],
  ['overlong encoding',[0xc0,0xae]],
  ['truncated multibyte',[0xe2,0x82]],
  ['encoded surrogate',[0xed,0xa0,0x80]],
  ['out of Unicode range',[0xf4,0x90,0x80,0x80]],
 ]){
  let pin;
  const invalid=Buffer.concat([Buffer.from(actual),Buffer.from(sequence)]);
  const run=fixture(t,path=>{pin=path;writeFileSync(pin,invalid);});
  const checks=report(run(),1);
  assert.deepEqual(checks.node,{ok:false,actual,reason:'pin-unreadable'},name);
  for(const key of ['sqlite','git','tar'])assert.equal(checks[key].ok,true, name+': '+key);
  assert.deepEqual(readFileSync(pin),invalid,name);
  writeFileSync(pin,actual+'\r\n');
  assert.deepEqual(report(run(),0).node,{ok:true,actual,required:actual},name);
 }
});

test('preflight keeps Git and SQLite ready when tar alone fails on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin+':'+process.env.PATH,TMPDIR:scratch};
 const marker=join(root,'tar-ran');
 const control=report(run([],env),0);
 for(const [body,reason] of [
  ['console.log("not a successful probe");process.exitCode=7','exit-7'],
  ['console.log("   ")','missing-version-output'],
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM'],
  ['process.stdout.write("x".repeat(131072))','ENOBUFS'],
  ['console.log("synthetic tar version")',null]
 ]){
  rmSync(marker,{force:true});
  writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconst assert=require('node:assert/strict');\nassert.deepEqual(process.argv.slice(2),['--version']);\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');\n${body}\n`,{mode:0o700});
  const checks=report(run([],env),reason?1:0);
  assert.equal(existsSync(marker),true);
  assert.deepEqual(checks.tar,reason?{ok:false,reason}:{ok:true,version:'synthetic tar version'});
  for(const key of ['node','sqlite','git'])assert.deepEqual(checks[key],control[key]);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('preflight refuses Git readiness when probe cleanup reports failure on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-cleanup-error-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const preload=join(root,'cleanup.cjs'),marker=join(root,'removed');
 writeFileSync(preload,`
  const fs=require('node:fs'),path=require('node:path');
  const remove=fs.rmSync;
  fs.rmSync=function(p,...args){
   const result=remove.call(this,p,...args);
   if(typeof p==='string'&&path.dirname(p)===${JSON.stringify(scratch)}&&path.basename(p).startsWith('emergmesh-git-probe-')){
    fs.writeFileSync(${JSON.stringify(marker)},'removed');
    throw Object.assign(new Error('injected cleanup failure'),{code:'EIO'});
   }
   return result;
  };
  require('node:module').syncBuiltinESMExports();
 `);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const control=report(run([],env),0);
 assert.equal(control.git.ok,true);
 assert.deepEqual(readdirSync(scratch),[]);
 const checks=report(run([],env,['--require',preload]),1);
 assert.deepEqual(checks.git,{...control.git,ok:false,reason:'sha256-probe-EIO'});
 assert.equal(existsSync(marker),true);
 assert.deepEqual(readdirSync(scratch),[]);
 for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],control[key]);
 assert.deepEqual(report(run([],env),0),control);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('preflight closes the SQLite version probe on query and close faults',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sqlite-version-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'inject.mjs');
 writeFileSync(preload,`import {DatabaseSync} from 'node:sqlite';
 import assert from 'node:assert/strict';
 const prepare=DatabaseSync.prototype.prepare,close=DatabaseSync.prototype.close;
 const targets=new WeakSet(),mode=process.env.PROBE_MODE;
 const fail=code=>{throw Object.assign(new Error('injected'),{code});};
 DatabaseSync.prototype.prepare=function(sql){
  if(sql!=='SELECT sqlite_version() AS version')return prepare.call(this,sql);
  targets.add(this);
  if(['prepare','prepare-close','prepare-close-null','prepare-close-undefined'].includes(mode))fail('TEST_PREPARE');
  if(['null','null-close'].includes(mode))throw null;
  if(['undefined','undefined-close'].includes(mode))throw undefined;
  const stmt=prepare.call(this,sql);
  if(['get','get-close'].includes(mode))return {get:()=>fail('TEST_GET')};
  if(['missing','missing-close','missing-close-null','missing-close-undefined'].includes(mode))return {get:()=>undefined};
  const invalidVersions={'getter-number':42,'getter-number-close':42,'getter-blank-close':'   ','getter-boolean':true,'getter-object':{},'getter-array':['3.0.0'],'getter-blank':'   ','getter-bigint':1n,'getter-value-null':null,'getter-value-undefined':undefined};
  if(Object.hasOwn(invalidVersions,mode))return {get:()=>({get version(){
   console.error('version-probe-accessed');
   return invalidVersions[mode];
  }})};
  if(['getter-once','getter-empty','getter-empty-close','getter-empty-close-null','getter-empty-close-undefined'].includes(mode)){
   const row=stmt.get();let accessed=false;
   return {get:()=>({get version(){
    console.error('version-probe-accessed');
    if(accessed)fail('DUPLICATE');
    accessed=true;
    return mode.startsWith('getter-empty')?'':row.version;
   }})};
  }
  if(['getter','getter-null','getter-undefined','getter-close','getter-null-close','getter-undefined-close'].includes(mode))return {get:()=>({get version(){
   console.error('version-probe-accessed');
   if(['getter-null','getter-null-close'].includes(mode))throw null;
   if(['getter-undefined','getter-undefined-close'].includes(mode))throw undefined;
   fail('TEST_VERSION');
  }})};
  return stmt;
 };
 DatabaseSync.prototype.close=function(){
  const value=close.call(this);
  if(targets.has(this)){
   assert.throws(()=>prepare.call(this,'SELECT 1'),{code:'ERR_INVALID_STATE'});
   console.error('version-probe-closed');
   if(['close-null','missing-close-null','prepare-close-null','getter-empty-close-null'].includes(mode))throw null;
   if(['close-undefined','missing-close-undefined','prepare-close-undefined','getter-empty-close-undefined'].includes(mode))throw undefined;
   if(['close','prepare-close','null-close','undefined-close','get-close','getter-close','getter-null-close','getter-undefined-close','missing-close','getter-empty-close','getter-blank-close','getter-number-close'].includes(mode))fail('TEST_CLOSE');
  }
  return value;
 };`);
 const run=fixture(t,process.versions.node);
 const control=report(run(),0);
 for(const [mode,reason] of [['prepare','TEST_PREPARE'],['null','sqlite-unavailable'],['undefined','sqlite-unavailable'],['get','TEST_GET'],['missing','missing-version-output'],['getter-once',null],['getter-empty','missing-version-output'],['getter-number','missing-version-output'],['getter-boolean','missing-version-output'],['getter-object','missing-version-output'],['getter-array','missing-version-output'],['getter-blank','missing-version-output'],['getter-bigint','missing-version-output'],['getter-value-null','missing-version-output'],['getter-value-undefined','missing-version-output'],['getter','TEST_VERSION'],['getter-null','sqlite-unavailable'],['getter-undefined','sqlite-unavailable'],['prepare-close','TEST_PREPARE'],['null-close','sqlite-unavailable'],['undefined-close','sqlite-unavailable'],['get-close','TEST_GET'],['getter-close','TEST_VERSION'],['getter-null-close','sqlite-unavailable'],['getter-undefined-close','sqlite-unavailable'],['missing-close','missing-version-output'],['getter-empty-close','missing-version-output'],['getter-blank-close','missing-version-output'],['getter-number-close','missing-version-output'],['close-null','sqlite-unavailable'],['close-undefined','sqlite-unavailable'],['missing-close-null','missing-version-output'],['missing-close-undefined','missing-version-output'],['prepare-close-null','TEST_PREPARE'],['prepare-close-undefined','TEST_PREPARE'],['getter-empty-close-null','missing-version-output'],['getter-empty-close-undefined','missing-version-output'],['close','TEST_CLOSE'],['control',null]]){
  const result=run([],{...process.env,PROBE_MODE:mode},['--import',preload]);
  const checks=report(result,reason?1:0);
  if(reason)assert.deepEqual(checks.sqlite,{ok:false,reason});
  else assert.deepEqual(checks.sqlite,control.sqlite);
  for(const key of ['node','git','tar'])assert.deepEqual(checks[key],control[key]);
  assert.deepEqual(result.stderr.split(/\r?\n/).filter(line=>line.startsWith('version-probe-')),
   mode.startsWith('getter')?['version-probe-accessed','version-probe-closed']:['version-probe-closed']);
  assert.deepEqual(report(run(),0),control);
 }
 assert.deepEqual(report(run(),0),control);
});

test('real Git preflight isolates version lookup from caller configuration on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-real-git-isolation-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),caller=join(root,'caller.git'),config=join(root,'bad-config');
 mkdirSync(scratch);writeFileSync(config,'[unterminated\n');
 const env={...process.env,TMPDIR:scratch,GIT_DIR:caller,GIT_CONFIG_GLOBAL:config,
  GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'init.defaultObjectFormat',GIT_CONFIG_VALUE_0:'invalid'};
 const run=fixture(t,process.versions.node);
 const control=report(run(),0);
 const checks=report(run([],env),0);
 assert.deepEqual(checks,control);
 assert.match(checks.git.version,/^git version /);
 assert.equal(existsSync(caller),false);
 assert.equal(readFileSync(config,'utf8'),'[unterminated\n');
 assert.deepEqual(readdirSync(scratch),[]);
 assert.deepEqual(report(run(),0),control);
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


test('preflight reports Git scratch acquisition failure without launching Git',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-acquire-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),preload=join(root,'inject.cjs');
 mkdirSync(scratch);
 writeFileSync(preload,`const fs=require('node:fs'),cp=require('node:child_process');
 const create=fs.mkdtempSync,spawn=cp.spawnSync;
 fs.mkdtempSync=function(prefix,...args){
  if(String(prefix).startsWith(${JSON.stringify(join(scratch,'emergmesh-git-probe-'))})){
   console.error('git-scratch-attempt');
   if(process.env.PROBE_MODE==='control')return create.call(this,prefix,...args);
   if(process.env.PROBE_MODE==='null')throw null;
   if(process.env.PROBE_MODE==='undefined')throw undefined;
   const error=new Error('injected scratch acquisition failure');
   if(process.env.PROBE_MODE==='coded')error.code='EACCES';
   throw error;
  }
  return create.call(this,prefix,...args);
 };
 cp.spawnSync=function(command,...args){
  if(command==='git')console.error('unexpected-git-launch');
  return spawn.call(this,command,...args);
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node),env={...process.env,TMPDIR:scratch};
 const control=report(run([],env),0);
 // The negative assertions below are meaningful only if this preload sees real launches.
 const observed=run([],{...env,PROBE_MODE:'control'},['--require',preload]);
 assert.deepEqual(report(observed,0),control);
 assert.equal(observed.stderr.split(/\r?\n/).filter(line=>line==='git-scratch-attempt').length,1);
 assert.equal(observed.stderr.split(/\r?\n/).filter(line=>line==='unexpected-git-launch').length,3);
 assert.deepEqual(readdirSync(scratch),[]);
 for(const [mode,reason] of [['coded','sha256-probe-EACCES'],['uncoded','sha256-probe-failed'],['null','sha256-probe-failed'],['undefined','sha256-probe-failed']]){
  const result=run([],{...env,PROBE_MODE:mode},['--require',preload]);
  const checks=report(result,1);
  assert.deepEqual(checks.git,{ok:false,reason});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],control[key]);
  assert.equal(result.stderr.split(/\r?\n/).filter(line=>line==='git-scratch-attempt').length,1);
  assert.doesNotMatch(result.stderr,/unexpected-git-launch/);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 assert.deepEqual(report(run([],env),0),control);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('isolated Git version failures stop before object commands and clean scratch on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-version-failures-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const config=join(root,'caller-config');writeFileSync(config,'[unterminated\n');
 const env={...process.env,PATH:bin,TMPDIR:scratch,GIT_CONFIG_GLOBAL:config,GIT_DIR:join(root,'caller.git')};
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 for(const [body,reason] of [
  ['console.log("git version 9.9");process.exitCode=7','exit-7'],
  ['process.kill(process.pid,"SIGTERM")','signal-SIGTERM'],
  ['console.log("   ")','missing-version-output'],
  ['process.stderr.write("x".repeat(131072))','ENOBUFS'],
  ['process.stdout.write("x".repeat(131072))','ENOBUFS']
 ]){
  writeFileSync(log,'');
  put('git',`
   const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
   fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n');
   assert.equal(path.dirname(process.cwd()),${JSON.stringify(scratch)});
   assert.deepEqual(Object.keys(process.env).filter(key=>/^GIT_/i.test(key)).sort(),['GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','GIT_DIR']);
   assert.equal(process.env.GIT_CONFIG_GLOBAL,path.join(process.cwd(),'no-global-config'));
   assert.equal(process.env.GIT_CONFIG_NOSYSTEM,'1');
   assert.equal(process.env.GIT_DIR,process.cwd());
   assert.equal(process.env.HOME,process.cwd());
   assert.equal(process.env.XDG_CONFIG_HOME,process.cwd());
   ${body}
  `);
  const checks=report(run([],env),1);
  assert.deepEqual(checks.git,{ok:false,reason});
  assert.equal(checks.node.ok,true);assert.equal(checks.sqlite.ok,true);
  assert.deepEqual(checks.tar,{ok:true,version:'synthetic tar version'});
  assert.equal(readFileSync(log,'utf8'),JSON.stringify(['--version'])+'\n');
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(readFileSync(config,'utf8'),'[unterminated\n');
  assert.equal(existsSync(env.GIT_DIR),false);
 }
});

test('preflight cleans partially initialized Git repositories on Linux',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-partial-git-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch');
 mkdirSync(bin);mkdirSync(scratch);
 const put=(name,body)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${body}\n`,{mode:0o700});
 put('tar','console.log("synthetic tar version")');
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 for(const [initExit,formatExit,format,reason] of [[7,0,'sha256','sha256-init-exit-7'],[0,3,'sha256','sha256-format-exit-3'],[0,0,'sha1','sha256-format-mismatch'],[0,0,'sha256',null]]){
  const marker=join(root,'executed');
  rmSync(marker,{force:true});
  put('git',`
   const fs=require('node:fs');
   if(process.argv[2]==='--version')console.log('synthetic git version');
   else if(process.argv[2]==='init'){
    fs.mkdirSync('objects/pack',{recursive:true});
    fs.writeFileSync('objects/pack/partial','synthetic');
    fs.writeFileSync(${JSON.stringify(marker)},'init');
    process.exitCode=${initExit};
   }else{
    if(!fs.existsSync('objects/pack/partial'))process.exit(99);
    fs.appendFileSync(${JSON.stringify(marker)},' format');
    console.log(${JSON.stringify(format)});process.exitCode=${formatExit};
   }
  `);
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  assert.equal(readFileSync(marker,'utf8'),initExit?'init':'init format');
  assert.deepEqual(readdirSync(scratch),[]);
  for(const key of ['node','sqlite','tar'])assert.equal(checks[key].ok,true);
 }
});

test('Git preflight preserves symlink traversal in POSIX TMPDIR',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-symlink-tmp-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools'),nested=join(root,'nested'),child=join(nested,'child'),scratch=join(nested,'scratch');
 mkdirSync(tools);mkdirSync(nested);mkdirSync(child);mkdirSync(scratch);
 symlinkSync(child,join(root,'link'));
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 let control;
 // Do not use path.join for the absolute case: it would remove the traversal.
 for(const temp of [scratch,'link/../scratch',root+'/link/../scratch',scratch]){
  const result=spawnSync(process.execPath,[script],{cwd:root,env:{...process.env,TMPDIR:temp},encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.signal,null);
  const checks=report(result,0);
  assert.match(checks.git.version,/^git version /);
  if(control)assert.deepEqual(checks,control);else control=checks;
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(existsSync(join(root,'scratch')),false);
 }
});

test('Git preflight reports physical scratch resolution failures without launching Git',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-realpath-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),file=join(root,'file'),missing=join(root,'missing'),dangling=join(root,'dangling'),cycle=join(root,'cycle');
 mkdirSync(scratch);writeFileSync(file,'unchanged');symlinkSync(missing,dangling);symlinkSync(cycle,cycle);
 const preload=join(root,'inject.cjs');
 writeFileSync(preload,`const cp=require('node:child_process'),spawn=cp.spawnSync;
 cp.spawnSync=function(command,...args){
  if(command==='git')console.error('unexpected-git-launch');
  return spawn.call(this,command,...args);
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node);
 const env={...process.env,TMPDIR:scratch};
 const control=report(run([],env),0);
 // Prove the same preload observes all three real Git subprocesses.
 const observed=run([],env,['--require',preload]);
 assert.deepEqual(report(observed,0),control);
 assert.equal(observed.stderr.split(/\r?\n/).filter(line=>line==='unexpected-git-launch').length,3);
 assert.deepEqual(readdirSync(scratch),[]);
 for(const [temp,code] of [[missing,'ENOENT'],[join(file,'child'),'ENOTDIR'],[dangling,'ENOENT'],[cycle,'ELOOP']]){
  const result=run([],{...env,TMPDIR:temp},['--require',preload]);
  const checks=report(result,1);
  assert.deepEqual(checks.git,{ok:false,reason:'sha256-probe-'+code});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],control[key]);
  assert.doesNotMatch(result.stderr,/unexpected-git-launch/);
  assert.equal(readFileSync(file,'utf8'),'unchanged');
  assert.equal(existsSync(missing),false);
  assert.deepEqual(report(run([],env),0),control);
  assert.deepEqual(readdirSync(scratch),[]);
 }
});

test('Git preflight retains readiness evidence when a launch throws and cleans scratch',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-launch-throw-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),preload=join(root,'inject.cjs');
 mkdirSync(scratch);
 writeFileSync(preload,`const cp=require('node:child_process'),spawn=cp.spawnSync;
 cp.spawnSync=function(command,args,...rest){
  if(command==='git'){
   console.error('git-attempt:'+args[0]);
   if(args[0]===process.env.FAIL_STAGE){
    if(process.env.FAIL_MODE==='null')throw null;
    const error=new Error('injected launch failure');error.code='EIO';throw error;
   }
  }
  return spawn.call(this,command,args,...rest);
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node),env={...process.env,TMPDIR:scratch,FAIL_STAGE:''};
 const stages=['--version','init','rev-parse'];
 const attempts=result=>result.stderr.split(/\r?\n/).filter(line=>line.startsWith('git-attempt:')).map(line=>line.slice('git-attempt:'.length));
 const control=report(run([],env),0);
 for(const [index,stage] of stages.entries()){
  for(const [mode,reason] of [['coded','sha256-probe-EIO'],['null','sha256-probe-failed']]){
   const result=run([],{...env,FAIL_STAGE:stage,FAIL_MODE:mode},['--require',preload]);
   const checks=report(result,1);
   assert.deepEqual(checks.git,{...(index?control.git:{}),ok:false,reason});
   for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],control[key]);
   assert.deepEqual(attempts(result),stages.slice(0,index+1));
   assert.deepEqual(readdirSync(scratch),[]);
   const retry=run([],env,['--require',preload]);
   assert.deepEqual(report(retry,0),control);
   assert.deepEqual(attempts(retry),stages);
   assert.deepEqual(readdirSync(scratch),[]);
  }
 }
});

test('preflight retains structured readiness when tar launch throws',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tar-launch-throw-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'inject.cjs');
 writeFileSync(preload,`const cp=require('node:child_process'),spawn=cp.spawnSync;
 cp.spawnSync=function(command,args,...rest){
  if(command==='tar'){
   console.error('tar-attempt');
   if(process.env.TAR_FAIL_MODE==='null')throw null;
   if(process.env.TAR_FAIL_MODE==='coded'||process.env.TAR_FAIL_MODE==='uncoded'){
    const error=new Error('injected tar launch failure');
    if(process.env.TAR_FAIL_MODE==='coded')error.code='EIO';
    throw error;
   }
  }
  return spawn.call(this,command,args,...rest);
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node),env={...process.env,TAR_FAIL_MODE:''};
 const control=report(run([],env),0);
 const count=result=>result.stderr.split(/\r?\n/).filter(line=>line==='tar-attempt').length;
 const observed=run([],env,['--require',preload]);
 assert.deepEqual(report(observed,0),control);
 assert.equal(count(observed),1);
 for(const [mode,reason] of [['coded','EIO'],['uncoded','probe-failed'],['null','probe-failed']]){
  const result=run([],{...env,TAR_FAIL_MODE:mode},['--require',preload]);
  assert.deepEqual(report(result,1),{...control,tar:{ok:false,reason}});
  assert.equal(count(result),1);
  const retry=run([],env,['--require',preload]);
  assert.deepEqual(report(retry,0),control);
  assert.equal(count(retry),1);
 }
});

test('preflight refuses SQLite acquisition faults before owning a descriptor',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-sqlite-acquire-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'inject.cjs');
 writeFileSync(preload,`const sqlite=require('node:sqlite'),original=sqlite.DatabaseSync;
 const close=original.prototype.close;
 original.prototype.close=function(...args){console.error('sqlite-close');return close.apply(this,args);};
 sqlite.DatabaseSync=function(...args){
  console.error('sqlite-acquire');
  if(process.env.PROBE_MODE==='coded')throw Object.assign(new Error('injected constructor failure'),{code:'TEST_CONSTRUCTOR'});
  if(process.env.PROBE_MODE==='null')throw null;
  if(process.env.PROBE_MODE==='undefined')throw undefined;
  return new original(...args);
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node);
 const control=report(run(),0);
 const trace=(result,label)=>result.stderr.split(/\r?\n/).filter(line=>line===label).length;
 const invoke=mode=>run([],{...process.env,PROBE_MODE:mode},['--require',preload]);
 const observed=invoke('control');
 assert.deepEqual(report(observed,0),control);
 assert.equal(trace(observed,'sqlite-acquire'),1);
 assert.equal(trace(observed,'sqlite-close'),1);
 for(const [mode,reason] of [['coded','TEST_CONSTRUCTOR'],['null','sqlite-unavailable'],['undefined','sqlite-unavailable']]){
  const result=invoke(mode),checks=report(result,1);
  assert.deepEqual(checks.sqlite,{ok:false,reason});
  for(const key of ['node','git','tar'])assert.deepEqual(checks[key],control[key]);
  assert.equal(trace(result,'sqlite-acquire'),1);
  assert.equal(trace(result,'sqlite-close'),0);
  const retry=invoke('control');
  assert.deepEqual(report(retry,0),control);
  assert.equal(trace(retry,'sqlite-acquire'),1);
  assert.equal(trace(retry,'sqlite-close'),1);
 }
});

test('preflight preserves primary Git diagnostics when cleanup also fails',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-dual-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch');mkdirSync(scratch);
 const preload=join(root,'inject.cjs');
 writeFileSync(preload,`const cp=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
 const spawn=cp.spawnSync,remove=fs.rmSync;
 cp.spawnSync=function(command,args,...rest){
  if(command==='git'){
   console.error('git-attempt:'+args[0]);
   if(args[0]===process.env.FAIL_STAGE){
    if(args[0]==='rev-parse')throw Object.assign(new Error('injected launch failure'),{code:'EACCES'});
    return {status:7,stdout:'',signal:null};
   }
  }
  return spawn.call(this,command,args,...rest);
 };
 fs.rmSync=function(p,...args){
  const value=remove.call(this,p,...args);
  if(typeof p==='string'&&path.dirname(p)===${JSON.stringify(scratch)}&&path.basename(p).startsWith('emergmesh-git-probe-')){
   console.error('git-cleanup');
   if(process.env.FAIL_CLEANUP==='yes')throw Object.assign(new Error('injected cleanup failure'),{code:'EIO'});
  }
  return value;
 };
 require('node:module').syncBuiltinESMExports();`);
 const run=fixture(t,process.versions.node),env={...process.env,TMPDIR:scratch,FAIL_STAGE:'',FAIL_CLEANUP:''};
 const control=report(run([],env),0);
 const stages=['--version','init','rev-parse'];
 const invoke=(stage,dual)=>run([],{...env,FAIL_STAGE:stage,FAIL_CLEANUP:dual?'yes':''},['--require',preload]);
 const trace=result=>result.stderr.split(/\r?\n/).filter(line=>line.startsWith('git-attempt:')||line==='git-cleanup');
 const all=stages.map(stage=>'git-attempt:'+stage).concat('git-cleanup');
 for(const [index,reason] of ['exit-7','sha256-init-exit-7','sha256-probe-EACCES'].entries()){
  for(const dual of [false,true]){
   const result=invoke(stages[index],dual);
   const checks=report(result,1);
   assert.deepEqual(checks.git,{...(index?control.git:{}),ok:false,reason:reason+(dual?';sha256-cleanup-EIO':'')});
   for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],control[key]);
   assert.deepEqual(trace(result),all.slice(0,index+1).concat('git-cleanup'));
   assert.deepEqual(readdirSync(scratch),[]);
   const retry=invoke('',false);
   assert.deepEqual(report(retry,0),control);
   assert.deepEqual(trace(retry),all);
   assert.deepEqual(readdirSync(scratch),[]);
  }
 }
 const cleanupOnly=invoke('',true);
 assert.deepEqual(report(cleanupOnly,1),{...control,git:{...control.git,ok:false,reason:'sha256-probe-EIO'}});
 assert.deepEqual(trace(cleanupOnly),all);
 assert.deepEqual(readdirSync(scratch),[]);
 assert.deepEqual(report(invoke('',false),0),control);
});

test('preflight reports every combination of independent probe failures',{skip:process.platform!=='linux'},t=>{
 let pin,hook,scratch;
 const actual=process.versions.node;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','combined-fault.cjs');scratch=join(path,'..','scratch');
  mkdirSync(scratch);writeFileSync(pin,actual);
  writeFileSync(hook,`
   const assert=require('node:assert/strict');
   const cp=require('node:child_process'),{DatabaseSync}=require('node:sqlite');
   const mask=Number(process.env.PROBE_MASK);
   const spawn=cp.spawnSync,prepare=DatabaseSync.prototype.prepare,close=DatabaseSync.prototype.close;
   const targets=new WeakSet();
   cp.spawnSync=function(command,args,...rest){
    if(command==='git'&&(mask&4)){
     assert.deepEqual(args,['--version']);return {status:7,stdout:'',stderr:'',signal:null};
    }
    if(command==='tar'&&(mask&8)){
     assert.deepEqual(args,['--version']);return {status:9,stdout:'',stderr:'',signal:null};
    }
    return spawn.call(this,command,args,...rest);
   };
   DatabaseSync.prototype.prepare=function(sql,...rest){
    if((mask&2)&&sql==='SELECT sqlite_version() AS version'){
     targets.add(this);return {get:()=>undefined};
    }
    return prepare.call(this,sql,...rest);
   };
   DatabaseSync.prototype.close=function(...args){
    const result=close.call(this,...args);
    if(targets.has(this)){
     assert.throws(()=>prepare.call(this,'SELECT 1'),{code:'ERR_INVALID_STATE'});
     console.error('combined SQLite closed');
    }
    return result;
   };
   require('node:module').syncBuiltinESMExports();
  `);
 });
 const env={...process.env,TMPDIR:scratch};
 const control=report(run([],env),0);
 for(let mask=0;mask<16;mask++){
  const text=mask&1?'not-a-version':actual;
  writeFileSync(pin,text);
  const result=run([],{...env,PROBE_MASK:String(mask)},['--require',hook]);
  const checks=report(result,mask?1:0);
  assert.deepEqual(checks,{
   node:mask&1?{ok:false,actual,reason:'pin-invalid'}:control.node,
   sqlite:mask&2?{ok:false,reason:'missing-version-output'}:control.sqlite,
   git:mask&4?{ok:false,reason:'exit-7'}:control.git,
   tar:mask&8?{ok:false,reason:'exit-9'}:control.tar,
  },`mask ${mask}`);
  assert.equal((result.stderr.match(/combined SQLite closed/g)||[]).length,mask&2?1:0);
  assert.equal(readFileSync(pin,'utf8'),text);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 writeFileSync(pin,actual);
 assert.deepEqual(report(run([],env),0),control);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('preflight preserves independent dual-fault cleanup diagnostics in one run',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-combined-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),preload=join(root,'inject.cjs');
 mkdirSync(scratch);
 writeFileSync(preload,`
  const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
  const cp=require('node:child_process'),{DatabaseSync}=require('node:sqlite');
  const mask=Number(process.env.CLEANUP_MASK),spawn=cp.spawnSync,remove=fs.rmSync;
  const prepare=DatabaseSync.prototype.prepare,close=DatabaseSync.prototype.close,targets=new WeakSet();
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  DatabaseSync.prototype.prepare=function(sql,...args){
   if((mask&1)&&sql==='SELECT sqlite_version() AS version'){targets.add(this);fail('TEST_PREPARE');}
   return prepare.call(this,sql,...args);
  };
  DatabaseSync.prototype.close=function(...args){
   const result=close.call(this,...args);
   if(targets.has(this)){assert.throws(()=>prepare.call(this,'SELECT 1'),{code:'ERR_INVALID_STATE'});console.error('sqlite-cleaned');fail('TEST_CLOSE');}
   return result;
  };
  cp.spawnSync=function(command,args,...rest){
   if(command==='git'&&(mask&2)&&args[0]==='init'){console.error('git-init-failed');return {status:7,stdout:'',stderr:'',signal:null};}
   if(command==='tar'&&(mask&4)){assert.deepEqual(args,['--version']);console.error('tar-launch-failed');fail('EACCES');}
   return spawn.call(this,command,args,...rest);
  };
  fs.rmSync=function(p,...args){
   const result=remove.call(this,p,...args);
   if((mask&2)&&typeof p==='string'&&path.dirname(p)===process.env.TMPDIR&&path.basename(p).startsWith('emergmesh-git-probe-')){console.error('git-cleaned');fail('EIO');}
   return result;
  };
  require('node:module').syncBuiltinESMExports();
 `);
 let pin;
 const actual=process.versions.node;
 const run=fixture(t,path=>{pin=path;writeFileSync(pin,actual)}),env={...process.env,TMPDIR:scratch};
 const control=report(run([],env),0);
 const mismatch=actual==='0.0.0'?'0.0.1':'0.0.0';
 const exact=actual.padEnd(128,' '),oversized=actual.padEnd(129,' '),directoryPin=Symbol('directory');
 for(const pinText of [actual,'not-a-version',mismatch,undefined,exact,oversized,directoryPin])for(let mask=0;mask<8;mask++){
  if(pinText===directoryPin){rmSync(pin,{force:true});mkdirSync(pin);writeFileSync(join(pin,'sentinel'),'unchanged');}
  else if(pinText===undefined)rmSync(pin,{force:true});else writeFileSync(pin,pinText);
  const result=run([],{...env,CLEANUP_MASK:String(mask)},['--require',preload]);
  const scenario=`pin ${pinText===directoryPin?'directory':pinText===exact?'128 bytes':pinText===oversized?'129 bytes':pinText??'missing'}, mask ${mask}`;
  const validPin=pinText===actual||pinText===exact;
  assert.deepEqual(report(result,mask||!validPin?1:0),{
   ...control,
   node:pinText===undefined||pinText===directoryPin?{ok:false,actual,reason:'pin-unreadable'}:pinText===mismatch?{ok:false,actual,required:mismatch}:!validPin?{ok:false,actual,reason:'pin-invalid'}:control.node,
   sqlite:mask&1?{ok:false,reason:'TEST_PREPARE'}:control.sqlite,
   git:mask&2?{...control.git,ok:false,reason:'sha256-init-exit-7;sha256-cleanup-EIO'}:control.git,
   tar:mask&4?{ok:false,reason:'EACCES'}:control.tar,
  },scenario);
  for(const [flag,label] of [[1,'sqlite-cleaned'],[2,'git-init-failed'],[2,'git-cleaned'],[4,'tar-launch-failed']]){
   assert.equal(result.stderr.split(/\r?\n/).filter(line=>line===label).length,mask&flag?1:0,`${scenario}: ${label}`);
  }
  if(pinText===directoryPin){
   assert.equal(statSync(pin).isDirectory(),true,scenario);
   assert.deepEqual(readdirSync(pin),['sentinel'],scenario);
   assert.equal(readFileSync(join(pin,'sentinel'),'utf8'),'unchanged',scenario);
   rmSync(pin,{recursive:true});
  }else if(pinText===undefined)assert.equal(existsSync(pin),false,scenario);else assert.equal(readFileSync(pin,'utf8'),pinText,scenario);
  assert.deepEqual(readdirSync(scratch),[],scenario);
 }
 writeFileSync(pin,actual);
 assert.deepEqual(report(run([],env),0),control);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('preflight keeps tar and pin I/O faults independent and closes the pin once',{skip:process.platform!=='linux'},t=>{
 let pin,hook;
 const actual=process.versions.node;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','pin-tar-fault.cjs');writeFileSync(pin,actual);
  writeFileSync(hook,`
   const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');
   const {fileURLToPath}=require('node:url');
   const mask=Number(process.env.PIN_TAR_MASK),pin=${JSON.stringify(pin)};
   const {openSync,readSync,closeSync,fstatSync}=fs,spawn=cp.spawnSync;
   let fd,opened=0,reads=0,closed=0,tar=0;
   fs.openSync=function(p,...args){const n=openSync.call(this,p,...args);if(p instanceof URL&&fileURLToPath(p)===pin){fd=n;opened++;}return n;};
   fs.readSync=function(n,...args){if(n===fd&&closed===0){reads++;if(mask&1)throw Error('injected read');}return readSync.call(this,n,...args);};
   fs.closeSync=function(n,...args){if(n===fd&&closed===0){const result=closeSync.call(this,n,...args);closed++;assert.throws(()=>fstatSync(n),{code:'EBADF'});if(mask&2)throw Error('injected close');return result;}return closeSync.call(this,n,...args);};
   cp.spawnSync=function(command,args,...rest){if(command==='tar'){tar++;if(mask&4)return {status:9,stdout:'',stderr:'',signal:null};}return spawn.call(this,command,args,...rest);};
   require('node:module').syncBuiltinESMExports();
   process.on('exit',()=>{assert.equal(opened,1);assert.ok(reads>0);assert.equal(closed,1);assert.equal(tar,1);console.error('pin-tar ownership verified');});
  `);
 });
 const control=report(run(),0);
 for(let mask=0;mask<8;mask++){
  const result=run([],{...process.env,PIN_TAR_MASK:String(mask)},['--require',hook]);
  assert.deepEqual(report(result,mask?1:0),{
   ...control,
   node:mask&3?{ok:false,actual,reason:'pin-unreadable'}:control.node,
   tar:mask&4?{ok:false,reason:'exit-9'}:control.tar,
  },`mask ${mask}`);
  assert.match(result.stderr,/pin-tar ownership verified/,`mask ${mask}`);
  assert.equal(readFileSync(pin,'utf8'),actual);
 }
 assert.deepEqual(report(run(),0),control);
});

test('preflight counts UTF-8 pin bytes rather than JavaScript string length',t=>{
 let pin;
 const actual=process.versions.node;
 const padding=128-Buffer.byteLength(actual);
 const exact=actual+'\u00a0'.repeat(Math.floor(padding/2))+' '.repeat(padding%2);
 const oversized=exact+' ';
 assert.equal(Buffer.byteLength(exact),128);
 assert.equal(Buffer.byteLength(oversized),129);
 assert.ok(oversized.length<128);
 const run=fixture(t,path=>{pin=path;writeFileSync(pin,actual);});
 const control=report(run(),0);
 for(const [text,valid] of [[exact,true],[oversized,false]]){
  const bytes=Buffer.from(text,'utf8');
  writeFileSync(pin,bytes);
  assert.deepEqual(report(run(),valid?0:1),{
   ...control,node:valid?control.node:{ok:false,actual,reason:'pin-invalid'},
  });
  assert.deepEqual(readFileSync(pin),bytes);
  writeFileSync(pin,actual);
  assert.deepEqual(report(run(),0),control);
 }
});

test('preflight bounds actual pin reads despite stale size snapshots',{skip:process.platform!=='linux'},t=>{
 let pin,hook;
 const actual=process.versions.node;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','stale-pin-size.cjs');writeFileSync(pin,actual);
  writeFileSync(hook,`
   const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');
   const pin=${JSON.stringify(pin)},reported=BigInt(process.env.PIN_REPORTED_SIZE);
   const {statSync,fstatSync,openSync,readSync,closeSync}=fs;
   const target=p=>p instanceof URL&&fileURLToPath(p)===pin;
   let fd,opened=0,closed=0,total=0;
   fs.statSync=function(p,...args){const info=statSync.call(this,p,...args);if(target(p))info.size=reported;return info;};
   fs.openSync=function(p,...args){const n=openSync.call(this,p,...args);if(target(p)){fd=n;opened++;}return n;};
   fs.fstatSync=function(n,...args){const info=fstatSync.call(this,n,...args);if(n===fd&&!closed)info.size=reported;return info;};
   fs.readSync=function(n,buffer,offset,length,position){if(n!==fd||closed)return readSync.call(this,n,buffer,offset,length,position);assert.equal(offset,total);assert.ok(length<=129-total);const count=readSync.call(this,n,buffer,offset,Math.min(length,7),position);total+=count;return count;};
   fs.closeSync=function(n,...args){const result=closeSync.call(this,n,...args);if(n===fd&&!closed){closed++;assert.throws(()=>fstatSync(n),{code:'EBADF'});}return result;};
   require('node:module').syncBuiltinESMExports();
   process.on('exit',()=>{assert.equal(opened,1);assert.equal(closed,1);console.error('pin bytes read: '+total);});
  `);
 });
 const control=report(run(),0);
 for(const [reported,size] of [[128,127],[128,128],[128,129],[128,130],[127,128]]){
  const bytes=Buffer.from(actual.padEnd(size,' '));
  writeFileSync(pin,bytes);
  const valid=reported===size&&size<=128;
  const result=run([],{...process.env,PIN_REPORTED_SIZE:String(reported)},['--require',hook]);
  assert.deepEqual(report(result,valid?0:1),{...control,node:valid?control.node:{ok:false,actual,reason:'pin-invalid'}},`${reported}/${size}`);
  assert.match(result.stderr,new RegExp('pin bytes read: '+Math.min(size,129)+'\\b'));
  assert.deepEqual(readFileSync(pin),bytes);
  writeFileSync(pin,actual);
  assert.deepEqual(report(run(),0),control);
 }
});

test('preflight rejects a read error after a valid version prefix', {skip:process.platform!=='linux'},t=>{
 let pin,hook,events;
 const actual=process.versions.node, bytes=Buffer.from(actual+'\n');
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','late-read-error.cjs');events=join(path,'..','events');
  writeFileSync(pin,bytes);
  writeFileSync(hook,`
   const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');
   const pin=${JSON.stringify(pin)},events=${JSON.stringify(events)},limit=Number(process.env.PIN_PREFIX_LIMIT);
   const {statSync,openSync,fstatSync,readSync,closeSync}=fs;
   let fd,reads=0;
   const target=p=>p instanceof URL&&fileURLToPath(p)===pin;
   const note=s=>fs.appendFileSync(events,s+'\\n');
   fs.statSync=function(p,...a){if(target(p))note('stat');return statSync.call(this,p,...a);};
   fs.openSync=function(p,...a){const n=openSync.call(this,p,...a);if(target(p)){fd=n;note('open');}return n;};
   fs.fstatSync=function(n,...a){if(n===fd)note('fstat');return fstatSync.call(this,n,...a);};
   fs.readSync=function(n,buffer,offset,length,position){if(n!==fd)return readSync.call(this,n,buffer,offset,length,position);if(++reads===1){const count=readSync.call(this,n,buffer,offset,Math.min(limit,length),position);note('read:'+count);return count;}if(process.env.PIN_READ_ERROR==='1'){note('error');throw Object.assign(Error('injected late read'),{code:'EIO'});}const count=readSync.call(this,n,buffer,offset,length,position);note('read:'+count);return count;};
   fs.closeSync=function(n,...a){const result=closeSync.call(this,n,...a);if(n===fd){assert.throws(()=>fstatSync(n),{code:'EBADF'});note('closed');fd=undefined;if(process.env.PIN_CLOSE_ERROR==='1'){note('close-error');throw Object.assign(Error('injected close'),{code:'EIO'});}}return result;};
   require('node:module').syncBuiltinESMExports();
  `);
 });
 const control=report(run(),0);
 for(const readError of ['0','1'])for(const closeError of ['0','1'])for(const limit of [1,Buffer.byteLength(actual),bytes.length]){
  writeFileSync(events,'');
  const valid=readError==='0'&&closeError==='0';
  assert.deepEqual(report(run([],{...process.env,PIN_PREFIX_LIMIT:String(limit),PIN_READ_ERROR:readError,PIN_CLOSE_ERROR:closeError},['--require',hook]),valid?0:1),
   {...control,node:valid?control.node:{ok:false,actual,reason:'pin-unreadable'}});
  const readTrace=readError==='1'?'error\n':(limit<bytes.length?`read:${bytes.length-limit}\n`:'')+'read:0\nfstat\nstat\n';
  assert.equal(readFileSync(events,'utf8'),`stat\nopen\nfstat\nread:${limit}\n`+readTrace+'closed\n'+(closeError==='1'?'close-error\n':''));
  assert.deepEqual(readFileSync(pin),bytes);
  assert.deepEqual(report(run(),0),control);
 }
});

test('preflight decodes fragmented multibyte pin bytes only after complete read',{skip:process.platform!=='linux'},t=>{
 let pin,hook,events;
 const actual=process.versions.node;
 const run=fixture(t,path=>{
  pin=path;hook=join(path,'..','bytewise-pin.cjs');events=join(path,'..','events');
  writeFileSync(pin,actual);
  writeFileSync(hook,`
   const fs=require('node:fs'),assert=require('node:assert/strict'),{fileURLToPath}=require('node:url');
   const pin=${JSON.stringify(pin)},events=${JSON.stringify(events)};
   const {openSync,readSync,closeSync,fstatSync}=fs;
   let fd,offset=0;
   const note=s=>fs.appendFileSync(events,s+'\\n');
   fs.openSync=function(p,...a){const n=openSync.call(this,p,...a);if(p instanceof URL&&fileURLToPath(p)===pin){fd=n;note('open');}return n;};
   fs.readSync=function(n,buffer,start,length,position){if(n!==fd)return readSync.call(this,n,buffer,start,length,position);assert.equal(start,offset);assert.equal(position,null);const count=readSync.call(this,n,buffer,start,Math.min(1,length),position);offset+=count;note('read:'+count);return count;};
   fs.closeSync=function(n,...a){const result=closeSync.call(this,n,...a);if(n===fd){assert.throws(()=>fstatSync(n),{code:'EBADF'});note('closed');fd=undefined;}return result;};
   require('node:module').syncBuiltinESMExports();
  `);
 });
 const control=report(run(),0);
 const valid=Buffer.from('\u00a0'+actual+'\u3000');
 const cases=[
  [valid,null],[valid.subarray(0,-1),'pin-unreadable'],[Buffer.from(actual+'\u00e9'),'pin-invalid'],
  [Buffer.concat([Buffer.alloc(128-valid.length,0x20),valid]),null],
  [Buffer.concat([Buffer.alloc(129-valid.length,0x20),valid.subarray(0,-1)]),'pin-unreadable'],
  [Buffer.concat([Buffer.alloc(129-valid.length,0x20),valid]),'pin-invalid'],
  [Buffer.from(actual+'\0'),'pin-invalid'],
  [Buffer.concat([Buffer.from(actual.slice(0,1)),Buffer.from([0x80]),Buffer.from(actual.slice(1))]),'pin-unreadable'],
  [Buffer.concat([Buffer.from(actual.slice(0,1)),Buffer.from([0xc0,0xae]),Buffer.from(actual.slice(1))]),'pin-unreadable'],
  [Buffer.from(actual.slice(0,1)+'\ufffd'+actual.slice(1)),'pin-invalid'],
  [Buffer.from(actual.slice(0,1)+'\ufeff'+actual.slice(1)),'pin-invalid'],
  [Buffer.from(actual+'\u200b'),'pin-invalid'],
 ];
 // Integrate the remaining malformed scalar classes from #1270 into the
 // bytewise witness, including precedence of the byte budget over decoding.
 for(const sequence of [[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80]]){
  const malformed=Buffer.concat([Buffer.from(actual.slice(0,1)),Buffer.from(sequence),Buffer.from(actual.slice(1))]);
  cases.push(
   [malformed,'pin-unreadable'],
   [Buffer.concat([Buffer.alloc(128-malformed.length,0x20),malformed]),'pin-unreadable'],
   [Buffer.concat([Buffer.alloc(129-malformed.length,0x20),malformed]),'pin-invalid'],
  );
 }
 // Additional malformed sequence classes and a well-formed supplementary
 // scalar distinguish decoding failures from semantic version rejection.
 for(const [sequence,reason] of [
  [[0xe0,0x80,0xae],'pin-unreadable'],
  [[0xf0,0x80,0x80,0xae],'pin-unreadable'],
  [[0xff],'pin-unreadable'],
  [[0xe2,0x28,0xa1],'pin-unreadable'],
  [[0xf0,0x9f,0x98,0x80],'pin-invalid'],
 ]){
  const bytes=Buffer.concat([Buffer.from(actual.slice(0,1)),Buffer.from(sequence),Buffer.from(actual.slice(1))]);
  for(const size of [bytes.length,128,129])
   cases.push([Buffer.concat([Buffer.alloc(size-bytes.length,0x20),bytes]),size>128?'pin-invalid':reason]);
 }
 // ECMAScript trim accepts BOM but not NEL, even with fragmented UTF-8.
 for(const [value,reason] of [
  ['\ufeff'+actual,null],[actual+'\ufeff',null],
  ['\u0085'+actual,'pin-invalid'],[actual+'\u0085','pin-invalid'],
 ]){
  const bytes=Buffer.from(value);
  for(const size of [bytes.length,128,129])
   cases.push([Buffer.concat([Buffer.alloc(size-bytes.length,0x20),bytes]),size>128?'pin-invalid':reason]);
 }
 // Preserve the exact required version string on a syntactically valid mismatch.
 const other=actual==='0.0.0'?'0.0.1':'0.0.0';
 for(const required of [other,'9'.repeat(120)+'.0.0']){
  const bytes=Buffer.from(required);
  for(const size of [bytes.length,128,129])
   cases.push([Buffer.concat([Buffer.alloc(size-bytes.length,0x20),bytes]),size>128?'pin-invalid':null,required]);
 }
 // A version numerically equal to the runtime is still invalid if any
 // component is zero-padded. Exercise this after a complete bytewise read.
 for(const index of [0,1,2]){
  const parts=actual.split('.');parts[index]='0'+parts[index];
  const bytes=Buffer.from(parts.join('.'));
  for(const size of [bytes.length,128,129])
   cases.push([Buffer.concat([Buffer.alloc(size-bytes.length,0x20),bytes]),'pin-invalid']);
 }
 for(const [bytes,reason,required] of cases){
  writeFileSync(pin,bytes);writeFileSync(events,'');
  assert.deepEqual(report(run([],process.env,['--require',hook]),reason||required?1:0),{
   ...control,node:reason?{ok:false,actual,reason}:required?{ok:false,actual,required}:control.node,
  });
  assert.equal(readFileSync(events,'utf8'),bytes.length>128?'':'open\n'+'read:1\n'.repeat(bytes.length)+'read:0\nclosed\n');
  assert.deepEqual(readFileSync(pin),bytes);
  writeFileSync(pin,actual);assert.deepEqual(report(run(),0),control);
 }
});

test('Git preflight preserves multi-entry PATH order and fallback after changing cwd',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-path-fallback-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const blocked=join(root,'blocked'),bin=join(root,'bin space'),scratch=join(root,'scratch'),tools=join(root,'tools'),late=join(root,'late');
 for(const dir of [blocked,bin,scratch,tools,late])mkdirSync(dir);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 const pin=join(root,'.node-version');writeFileSync(pin,process.versions.node);
 for(const command of ['git','tar']){
  const found=spawnSync('sh',['-c','command -v '+command],{encoding:'utf8'});
  assert.equal(found.status,0);const executable=found.stdout.trim();assert.ok(executable.startsWith('/'));
  symlinkSync(executable,join(bin,command));symlinkSync(executable,join(root,command));
  writeFileSync(join(blocked,command),'not executable',{mode:0o600});
  writeFileSync(join(late,command),'#!/bin/sh\nexit 23\n',{mode:0o700});
 }
 const paths=[bin,'missing:blocked:bin space:late','blocked:'+bin,'missing:blocked::late',':blocked','blocked:missing:./bin space'];
 let control;
 for(const path of paths){
  const result=spawnSync(process.execPath,[script],{cwd:root,env:{...process.env,PATH:path,TMPDIR:scratch},encoding:'utf8',timeout:30_000});
  assert.ifError(result.error);assert.equal(result.signal,null);
  assert.equal(result.status,0,result.stdout+result.stderr);
  const value=JSON.parse(result.stdout);
  assert.equal(value.ok,true,path);
  for(const key of ['node','sqlite','git','tar'])assert.equal(value.checks[key].ok,true,path+': '+key);
  assert.match(value.checks.git.version,/^git version /);
  if(control===undefined)control=value;else assert.deepEqual(value,control,path);
  assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(readFileSync(pin,'utf8'),process.versions.node);
  for(const command of ['git','tar'])assert.equal(readFileSync(join(blocked,command),'utf8'),'not executable');
 }
});

test('Git preflight strips case variants from every isolated Git launch',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-case-env-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const scratch=join(root,'scratch'),preload=join(root,'inject.cjs'),log=join(root,'calls');
 mkdirSync(scratch);
 const variants={git_dir:'caller.git',Git_Config_Global:'bad-config',home:'caller-home',Home:'caller-home',xdg_config_home:'caller-xdg',Xdg_Config_Home:'caller-xdg'};
 const run=fixture(t,process.versions.node),env={...process.env,TMPDIR:scratch};
 writeFileSync(preload,`
  const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path'),assert=require('node:assert/strict');
  const spawn=cp.spawnSync,variants=${JSON.stringify(variants)},log=${JSON.stringify(log)};
  for(const [key,value] of Object.entries(variants))assert.equal(process.env[key],value);
  cp.spawnSync=function(command,args,options){
   if(command==='git'){
    const env=options.env,dir=options.cwd;
    assert.equal(path.dirname(dir),${JSON.stringify(scratch)});
    assert.deepEqual(Object.keys(env).filter(key=>/^(GIT_|HOME$|XDG_CONFIG_HOME$)/i.test(key)).sort(),['GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','GIT_DIR','HOME','XDG_CONFIG_HOME']);
    assert.equal(env.GIT_DIR,dir);assert.equal(env.HOME,dir);assert.equal(env.XDG_CONFIG_HOME,dir);
    assert.equal(env.GIT_CONFIG_GLOBAL,path.join(dir,'no-global-config'));assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');
    fs.appendFileSync(log,JSON.stringify(args)+'\\n');
   }
   return spawn.call(this,command,args,options);
  };
  require('node:module').syncBuiltinESMExports();
 `);
 const control=report(run([],env),0);
 assert.deepEqual(report(run([],{...env,...variants},['--require',preload]),0),control);
 assert.deepEqual(readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)),[
  ['--version'],['init','--bare','--object-format=sha256','--template=','.'],['rev-parse','--show-object-format'],
 ]);
 assert.deepEqual(readdirSync(scratch),[]);
 assert.deepEqual(report(run([],env),0),control);
});

test('Git preflight bounds stdout and stderr in both SHA-256 object probes',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-late-output-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const found=spawnSync('sh',['-c','command -v tar'],{encoding:'utf8'});
 assert.equal(found.status,0);assert.ok(found.stdout.trim().startsWith('/'));
 symlinkSync(found.stdout.trim(),join(bin,'tar'));
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const baseline=report(run([],{...process.env,TMPDIR:scratch}),0);
 for(const [phase,stream] of [['init','stdout'],['init','stderr'],['rev-parse','stdout'],['rev-parse','stderr'],[null,null]]){
  writeFileSync(log,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const fs=require('node:fs');
const phase=process.argv[2];fs.appendFileSync(${JSON.stringify(log)},phase+String.fromCharCode(10));
if(phase==='--version')console.log('synthetic git version');
else if(phase===${JSON.stringify(phase)})process[${JSON.stringify(stream)}].write('x'.repeat(131072));
else if(phase==='rev-parse')console.log('sha256');
`,{mode:0o700});
  const reason=phase?'sha256-'+(phase==='init'?'init':'format')+'-ENOBUFS':null;
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],baseline[key]);
  assert.deepEqual(readFileSync(log,'utf8').trim().split(String.fromCharCode(10)),phase==='init'?['--version','init']:['--version','init','rev-parse']);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 assert.deepEqual(report(run([],{...process.env,TMPDIR:scratch}),0),baseline);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('Git preflight enforces the combined byte budget at both SHA-256 object probes',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-late-output-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const found=spawnSync('sh',['-c','command -v tar'],{encoding:'utf8'});
 assert.equal(found.status,0);assert.ok(found.stdout.trim().startsWith('/'));
 symlinkSync(found.stdout.trim(),join(bin,'tar'));
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const baseline=report(run([],{...process.env,TMPDIR:scratch}),0);
 for(const phase of ['init','rev-parse'])for(const stream of ['stdout','stderr'])for(const size of [65535,65536,65537]){
  writeFileSync(log,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const fs=require('node:fs');
const phase=process.argv[2];fs.appendFileSync(${JSON.stringify(log)},phase+String.fromCharCode(10));
if(phase==='--version')console.log('synthetic git version');
else if(phase===${JSON.stringify(phase)}){
 const stream=${JSON.stringify(stream)},size=${size};
 if(phase==='rev-parse'&&stream==='stdout')process.stdout.write('sha256'+' '.repeat(size-6));
 else {
  process[stream].write('x'.repeat(size-(phase==='rev-parse'&&stream==='stderr'?7:0)));
  if(phase==='rev-parse')console.log('sha256');
 }
}
else if(phase==='rev-parse')console.log('sha256');
`,{mode:0o700});
  const reason=size>65536?'sha256-'+(phase==='init'?'init':'format')+'-ENOBUFS':null;
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],baseline[key]);
  assert.deepEqual(readFileSync(log,'utf8').trim().split(String.fromCharCode(10)),phase==='init'&&reason?['--version','init']:['--version','init','rev-parse']);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 assert.deepEqual(report(run([],{...process.env,TMPDIR:scratch}),0),baseline);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('Git preflight reports signals and cleans partial files in both SHA-256 object probes',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-late-signal-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const found=spawnSync('sh',['-c','command -v tar'],{encoding:'utf8'});
 assert.equal(found.status,0);assert.ok(found.stdout.trim().startsWith('/'));
 symlinkSync(found.stdout.trim(),join(bin,'tar'));
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const baseline=report(run([],{...process.env,TMPDIR:scratch}),0);
 for(const [phase,signal] of [['init','SIGTERM'],['init','SIGKILL'],['rev-parse','SIGTERM'],['rev-parse','SIGKILL'],[null,null]]){
  writeFileSync(log,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const fs=require('node:fs');
const phase=process.argv[2];fs.appendFileSync(${JSON.stringify(log)},phase+String.fromCharCode(10));
if(phase==='--version')console.log('synthetic git version');
else if(phase===${JSON.stringify(phase)}){fs.writeFileSync('partial','probe');process.kill(process.pid,${JSON.stringify(signal)});}
else if(phase==='rev-parse')console.log('sha256');
`,{mode:0o700});
  const reason=phase?'sha256-'+(phase==='init'?'init':'format')+'-signal-'+signal:null;
  const checks=report(run([],env),reason?1:0);
  assert.deepEqual(checks.git,reason?{ok:false,version:'synthetic git version',reason}:{ok:true,version:'synthetic git version'});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],baseline[key]);
  assert.deepEqual(readFileSync(log,'utf8').trim().split(String.fromCharCode(10)),phase==='init'?['--version','init']:['--version','init','rev-parse']);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 assert.deepEqual(report(run([],{...process.env,TMPDIR:scratch}),0),baseline);
 assert.deepEqual(readdirSync(scratch),[]);
});

test('Git preflight requires one exact SHA-256 format on stdout',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-format-exact-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),log=join(root,'calls');
 mkdirSync(bin);mkdirSync(scratch);
 const found=spawnSync('sh',['-c','command -v tar'],{encoding:'utf8'});
 assert.equal(found.status,0);assert.ok(found.stdout.trim().startsWith('/'));
 symlinkSync(found.stdout.trim(),join(bin,'tar'));
 const run=fixture(t,process.versions.node);
 const env={...process.env,PATH:bin,TMPDIR:scratch};
 const baseline=report(run([],{...process.env,TMPDIR:scratch}),0);
 for(const [stdout,stderr,ok] of [
  ['', 'sha256\n',false],['sha1\n','sha256\n',false],
  ['sha256\nsha1\n','',false],['sha1\nsha256\n','',false],
  ['sha256\nsha256\n','',false],['sha256extra\n','',false],
  ['SHA256\n','',false],['sha256\0\n','',false],
  ['sha256\n','sha1\n',true],[' \tsha256\r\n','',true]
 ]){
  writeFileSync(log,'');
  writeFileSync(join(bin,'git'),`#!${process.execPath}
const fs=require('node:fs');
const phase=process.argv[2];fs.appendFileSync(${JSON.stringify(log)},phase+String.fromCharCode(10));
if(phase==='--version')console.log('synthetic git version');
else if(phase==='rev-parse'){
 process.stdout.write(${JSON.stringify(stdout)});
 process.stderr.write(${JSON.stringify(stderr)});
}
`,{mode:0o700});
  const checks=report(run([],env),ok?0:1);
  assert.deepEqual(checks.git,ok?{ok:true,version:'synthetic git version'}:{ok:false,version:'synthetic git version',reason:'sha256-format-mismatch'});
  for(const key of ['node','sqlite','tar'])assert.deepEqual(checks[key],baseline[key]);
  assert.deepEqual(readFileSync(log,'utf8').trim().split(String.fromCharCode(10)),['--version','init','rev-parse']);
  assert.deepEqual(readdirSync(scratch),[]);
 }
 assert.deepEqual(report(run([],{...process.env,TMPDIR:scratch}),0),baseline);
 assert.deepEqual(readdirSync(scratch),[]);
});
