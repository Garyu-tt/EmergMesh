import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,mkdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const drill=fileURLToPath(new URL('./verify-lab-recovery.mjs',import.meta.url));

test('recovery emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the drill-owned fixture.
 // Actually remove it before throwing, so the test leaves no synthetic database.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const result=remove(path,options);
 if(options?.recursive&&basename(String(path)).startsWith('emergmesh-recovery-')){
  throw Error('synthetic recovery cleanup failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,drill],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).ok,true);
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic recovery cleanup failure/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
});

test('synthetic operator entry points refuse caller-supplied paths before allocating fixtures',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-operator-no-input-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'fixture-create-probe.mjs');
 // The two entry points create their disposable root with mkdtempSync.
 // Intercept it before either module loads, even if a fixture would be cleaned up.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
fs.mkdtempSync=function(){throw Error('fixture creation probe reached')};
syncBuiltinESMExports();
`,{flag:'wx'});
 const candidate=join(root,'operator copy.sqlite');
 const original=Buffer.from('synthetic fixture: do not open or change');
 writeFileSync(candidate,original,{flag:'wx'});
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const cases=[
  [drill,1,/The synthetic drill takes no arguments/],
  [fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url)),2,/Usage:.*no arguments/],
 ];
 for (const [entry,code,diagnostic] of cases) {
  const invoke=args=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,entry,...args],{
   cwd:root,env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  const control=invoke([]);
  assert.ifError(control.error);
  assert.equal(control.signal,null);
  assert.notEqual(control.status,0);
  assert.match(control.stderr,/fixture creation probe reached/);
  const result=invoke([candidate]);
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.doesNotMatch(result.stderr,/fixture creation probe reached/);
  assert.equal(result.status,code,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,diagnostic);
  assert.deepEqual(readdirSync(root).sort(),['fixture-create-probe.mjs','operator copy.sqlite']);
  assert.deepEqual(readFileSync(candidate),original);
 }
});

test('walkthrough emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-walkthrough-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the walkthrough-owned fixture.
 // Actually remove it before throwing, so the test leaves no synthetic database.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const result=remove(path,options);
 if(options?.recursive&&basename(String(path)).startsWith('emergmesh-walkthrough-')){
  throw Error('synthetic walkthrough cleanup failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url))],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 assert.equal(JSON.parse(normal.stdout).mode,'synthetic-offline');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic walkthrough cleanup failure/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
});

test('reopen timing removes the created fixture when path resolution fails',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-resolution-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'resolution-fault.mjs');
 const marker=join(root,'resolved.txt');
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  fs.writeFileSync(${JSON.stringify(marker)},String(value));
  throw Error('synthetic timing path resolution failure');
 }
 return value;
},resolve);
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const script=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
 const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.notEqual(result.status,0);
 assert.match(result.stderr,/synthetic timing path resolution failure/);
 assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(root).sort(),['resolution-fault.mjs','resolved.txt']);
});


test('reopen timing cleans only its owned fixture on containment refusal',t=>{
 for(const mode of ['outside','wrong-prefix','same-prefix']){
  const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-containment-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const temp=join(root,'temp');mkdirSync(temp);
  const foreign=mode==='outside'?join(root,'emergmesh-reopen-timing-foreign'):join(temp,mode==='same-prefix'?'emergmesh-reopen-timing-foreign':'foreign');
  mkdirSync(foreign);writeFileSync(join(foreign,'sentinel'),'untouched');
  const preload=join(root,'containment-fault.mjs');
  writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  return resolve(${JSON.stringify(foreign)});
 }
 return value;
},resolve);
syncBuiltinESMExports();
`);
  const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};
  delete env.NODE_TEST_CONTEXT;
  const script=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,mode==='same-prefix'?/timing fixture identity mismatch/:/AssertionError/);
  assert.equal(result.stdout,'');
  assert.equal(readFileSync(join(foreign,'sentinel'),'utf8'),'untouched');
  assert.deepEqual(readdirSync(temp),mode==='outside'?[]:[mode==='same-prefix'?'emergmesh-reopen-timing-foreign':'foreign']);
 }
});

test('reopen timing retains path failure when owned-directory cleanup also fails',t=>{
 for(const afterRemoval of [false,true]){
  const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-dual-failure-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const temp=join(root,'temp');mkdirSync(temp);
  const preload=join(root,'dual-fault.mjs');
  const marker=join(root,'cleanup.txt');
  writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const resolve=fs.realpathSync,remove=fs.rmSync;
let owned;
fs.realpathSync=Object.assign(function(path,...args){
 const value=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  owned=String(path);
  throw Error('synthetic primary path failure');
 }
 return value;
},resolve);
fs.rmSync=function(path,...args){
 if(String(path)!==owned)return remove(path,...args);
 fs.appendFileSync(${JSON.stringify(marker)},'cleanup\\n');
 if(${afterRemoval})remove(path,...args);
 throw Error('synthetic directory cleanup failure');
};
syncBuiltinESMExports();
`);
  const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};
  delete env.NODE_TEST_CONTEXT;
  const script=fileURLToPath(new URL('./measure-offline-reopen.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.notEqual(result.status,0);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/AggregateError: timing fixture and cleanup failed/);
  assert.match(result.stderr,/synthetic primary path failure/);
  assert.match(result.stderr,/synthetic directory cleanup failure/);
  assert.equal(readFileSync(marker,'utf8'),'cleanup\n');
  const remaining=readdirSync(temp);
  assert.equal(remaining.length,afterRemoval?0:1);
  if(!afterRemoval)assert.match(remaining[0],/^emergmesh-reopen-timing-/);
 }
});

test('reopen timing fixture population preserves both errors and closes exactly once',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 // Execute the actual synchronous population block; no full timing workload
 // or real application data is needed to inject arbitrary thrown identities.
 const source=readFileSync(new URL('./measure-offline-reopen.mjs',import.meta.url),'utf8');
 const begin=source.indexOf(' const fixture=new ControlStore(path,');
 const end=source.indexOf(' const databaseBytes=',begin);
 assert.ok(begin>=0&&end>begin);
 const run=new Function('ControlStore','path','fixtureHandlers','events','actor','kind','reserved','delivered','consumer','digestFor','assert',source.slice(begin,end));
 for(const primary of [Error('primary'),undefined,null,false,0,NaN])for(const fail of [false,true])for(const closeFail of [false,true]){
  const cleanup=Error('close');let db,closes=0,caught=false,actual;
  class ControlStore {
   constructor(){db=new DatabaseSync(':memory:');}
   execute(){if(fail)throw primary;return {ok:true,revision:1};}
   close(){closes++;db.close();if(closeFail)throw cleanup;}
  }
  try {
   run(ControlStore,'',{},[{id:'a',revision:1}],{},'x',[],[],'x',()=>'',assert);
  } catch(error){caught=true;actual=error;}
  assert.equal(closes,1);
  assert.throws(()=>db.prepare('SELECT 1'));
  assert.equal(caught,fail||closeFail);
  if(fail&&closeFail){
   assert.ok(actual instanceof AggregateError);
   assert.equal(actual.errors.length,2);
   assert.ok(Object.is(actual.cause,primary));
   assert.ok(Object.is(actual.errors[0],primary));
   assert.equal(actual.errors[1],cleanup);
  }else if(caught)assert.ok(Object.is(actual,fail?primary:cleanup));
 }
});

test('reopen timing retains primitive directory failures and cleanup identity',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-primitive-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const temp=join(root,'temp');mkdirSync(temp);
 const runner=join(root,'runner.mjs');
 const entry=new URL('./measure-offline-reopen.mjs',import.meta.url).href;
 writeFileSync(runner,`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const values=[undefined,null,false,0,-0,NaN,'',Symbol('failure')];
const resolve=fs.realpathSync,remove=fs.rmSync;
let primary,cleanup,dual,owned,calls;
fs.realpathSync=Object.assign(function(path,...args){
 const result=resolve(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){
  owned=String(path);throw primary;
 }
 return result;
},resolve);
fs.rmSync=function(path,...args){
 if(String(path)!==owned)return remove(path,...args);
 calls++;remove(path,...args);
 if(dual)throw cleanup;
};
syncBuiltinESMExports();
let index=0;
for(primary of values)for(const secondary of [false,true])for(cleanup of secondary?values:[undefined]){
 dual=secondary;owned=undefined;calls=0;
 let caught=false;
 try {await import(${JSON.stringify(entry)}+'?case='+index++);}
 catch(error){
  caught=true;
  if(dual){
   assert.ok(error instanceof AggregateError);
   assert.equal(error.errors.length,2);
   assert.ok(Object.is(error.errors[0],primary));
   assert.ok(Object.is(error.errors[1],cleanup));
   assert.ok(Object.hasOwn(error,'cause'));
   assert.ok(Object.is(error.cause,primary));
  }else assert.ok(Object.is(error,primary));
 }
 assert.equal(caught,true);assert.equal(calls,1);assert.ok(owned);
 assert.equal(fs.existsSync(owned),false);
}
assert.equal(index,72);
`);
 const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,[runner],{env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true});
 assert.ifError(result.error);assert.equal(result.signal,null);
 assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(temp),[]);
});

test('reopen timing population preserves arbitrary dual failures at each stage',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const source=readFileSync(new URL('./measure-offline-reopen.mjs',import.meta.url),'utf8');
 const begin=source.indexOf(' const fixture=new ControlStore(path,');
 const end=source.indexOf(' const databaseBytes=',begin);
 assert.ok(begin>=0&&end>begin);
 const run=new Function('ControlStore','path','fixtureHandlers','events','actor','kind','reserved','delivered','consumer','digestFor','assert',source.slice(begin,end));
 const values=[undefined,null,false,0,-0,NaN,'',Symbol('failure')];
 for(const stage of ['execute','reserveDelivery','finishDelivery'])for(const primary of values)for(const cleanup of values){
  let db,closes=0,caught=false;
  class ControlStore {
   constructor(){db=new DatabaseSync(':memory:');}
   execute(){if(stage==='execute')throw primary;return {ok:true,revision:1};}
   reserveDelivery(){if(stage==='reserveDelivery')throw primary;return {ok:true,state:'reserved'};}
   finishDelivery(){if(stage==='finishDelivery')throw primary;return {ok:true,replayed:false};}
   close(){closes++;db.close();throw cleanup;}
  }
  const event={id:'a',revision:1};
  try {run(ControlStore,'',{},[event],{},'x',[event],[event],'x',()=>'',assert);}
  catch(error){
   caught=true;assert.ok(error instanceof AggregateError);assert.equal(error.errors.length,2);
   assert.ok(Object.is(error.errors[0],primary));assert.ok(Object.is(error.errors[1],cleanup));
   assert.ok(Object.is(error.cause,primary));
  }
  assert.equal(caught,true);assert.equal(closes,1);assert.throws(()=>db.prepare('SELECT 1'));
 }
});

test('reopen timing retains nested failures across handle and directory cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timing-nested-failures-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const temp=join(root,'temp');mkdirSync(temp);
 const runner=join(root,'runner.mjs');
 const entry=new URL('./measure-offline-reopen.mjs',import.meta.url).href;
 const store=new URL('../core/store.mjs',import.meta.url).href;
 writeFileSync(runner,`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
import {ControlStore} from ${JSON.stringify(store)};
const close=ControlStore.prototype.close,execute=ControlStore.prototype.execute,snapshot=ControlStore.prototype.snapshot;
const remove=fs.rmSync;
let target,stage,primary,handleError,directoryError,closed,removed;
ControlStore.prototype.execute=function(...args){
 if(stage==='execute'){target=this;throw primary;}
 return execute.apply(this,args);
};
ControlStore.prototype.snapshot=function(...args){
 if(stage==='snapshot'){target=this;throw primary;}
 return snapshot.apply(this,args);
};
ControlStore.prototype.close=function(...args){
 const result=close.apply(this,args);
 if(this===target){closed++;throw handleError;}
 return result;
};
fs.rmSync=function(path,...args){
 const result=remove(path,...args);
 if(basename(String(path)).startsWith('emergmesh-reopen-timing-')){removed++;throw directoryError;}
 return result;
};
syncBuiltinESMExports();
let index=0;
for(stage of ['execute','snapshot'])for(const value of [Error('primary'),undefined]){
 target=undefined;closed=0;removed=0;primary=value;handleError=Error('handle close');directoryError=Error('directory cleanup');
 let caught=false;
 try {await import(${JSON.stringify(entry)}+'?nested='+index++);}
 catch(error){
  caught=true;assert.ok(error instanceof AggregateError);assert.equal(error.errors.length,2);
  const [inner,outerCleanup]=error.errors;
  assert.equal(error.cause,inner);assert.equal(outerCleanup,directoryError);
  assert.ok(inner instanceof AggregateError);assert.equal(inner.errors.length,2);
  assert.ok(Object.is(inner.cause,primary));assert.ok(Object.is(inner.errors[0],primary));
  assert.equal(inner.errors[1],handleError);
 }
 assert.equal(caught,true);assert.ok(target);assert.equal(closed,1);assert.equal(removed,1);
}
assert.equal(index,4);
`);
 const env={...process.env,TMPDIR:temp,TMP:temp,TEMP:temp};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,[runner],{env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true});
 assert.ifError(result.error);assert.equal(result.signal,null);
 assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'');
 assert.deepEqual(readdirSync(temp),[]);
});
