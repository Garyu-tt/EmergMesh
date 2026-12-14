import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance,spawnGate} from './run-lab-checks.mjs';
import {withTimedReopen} from './with-timed-reopen.mjs';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';

test('local lab runner includes every gate and reports success only at the end',()=>{
 const calls=[], logs=[];
 const status=runAcceptance({runStage:args=>{calls.push(args);return {status:0}},log:s=>logs.push(s)});
 assert.equal(status,0);
 assert.deepEqual(calls,[
  ['tools/check-architecture.mjs'],
  ['--test','tools/check-architecture.test.mjs'],
  ['sim/test.mjs'],
  ['--test','core/store.test.mjs','api/workspace-gateway.test.mjs',
   'core/wal-snapshot.test.mjs','core/receipt-atomicity.test.mjs','core/delivery.test.mjs','tools/run-lab-checks.test.mjs','tools/verify-lab-recovery.test.mjs'],
  ['tools/verify-workspace-walkthrough.mjs'],
  ['tools/verify-lab-recovery.mjs'],
  ['--test','tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs','tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs','tools/check-saved-lab-report.test.mjs']
 ]);
 assert.equal(logs.at(-1),'PASS: all 7 offline gates');
});
test('only storage and gateway receives the longer bounded timeout',()=>{
 const budgets=[];
 const status=runAcceptance({runStage:(args,timeout)=>{budgets.push(timeout);return {status:0}},log:()=>{}});
 assert.equal(status,0);
 assert.deepEqual(budgets,[60_000,60_000,60_000,120_000,60_000,60_000,60_000]);
});

test('timed out gate is forcibly terminated even if it ignores SIGTERM',()=>{
 // The child exits by itself eventually, so a regression cannot hang this test forever.
 const result=spawnGate(['-e','process.on("SIGTERM",()=>{}); console.log("ready"); setTimeout(()=>{},3500)'],'pipe',1500);
 assert.equal(result.error?.code,'ETIMEDOUT');
 assert.equal(result.status,null);
 if(process.platform!=='win32'){
  assert.equal(result.signal,'SIGKILL');
  assert.match(String(result.stdout),/ready/);
 }
});

test('storage timeout still fails closed and leaves remaining gates not run',()=>{
 let calls=0,report;
 const errors=[];
 const timeoutError=Object.assign(Error('synthetic ETIMEDOUT'),{code:'ETIMEDOUT'});
 const status=runAcceptance({
  runStage:()=>++calls===4?{status:null,error:timeoutError}:{status:0},
  log:()=>{},error:s=>errors.push(s),report:r=>{report=r}
 });
 assert.equal(status,1);
 assert.equal(calls,4);
 assert.match(errors[0],/^FAILED: storage and gateway .*ETIMEDOUT/);
 assert.deepEqual(report.stages.map(s=>s.status),['pass','pass','pass','fail','not_run','not_run','not_run']);
});

test('lab runner stops on the first nonzero exit, signal or launch failure',()=>{
 for(const [failure,wanted] of [[{status:7},7],[{status:null,signal:'SIGTERM'},1],[{status:null,error:Error('synthetic launch failure')},1]]){
  const calls=[], logs=[], errors=[];
  assert.equal(runAcceptance({runStage:args=>{calls.push(args);return calls.length===2?failure:{status:0}},
   log:s=>logs.push(s),error:s=>errors.push(s)}),wanted);
  assert.equal(calls.length,2);
  assert.match(errors[0],/^FAILED: architecture regressions/);
  assert.equal(logs.some(s=>s.startsWith('PASS:')),false);
 }
});


test('walkthrough failure prevents recovery and final success',()=>{
 const calls=[], logs=[], errors=[];
 const status=runAcceptance({runStage:args=>{calls.push(args);return {status:args[0]==='tools/verify-workspace-walkthrough.mjs'?9:0}},log:s=>logs.push(s),error:s=>errors.push(s)});
 assert.equal(status,9);
 assert.deepEqual(calls.at(-1),['tools/verify-workspace-walkthrough.mjs']);
 assert.equal(calls.some(args=>args.includes('tools/verify-lab-recovery.mjs')),false);
 assert.match(errors[0],/^FAILED: operator walkthrough/);
 assert.equal(logs.some(s=>s.startsWith('PASS:')),false);
});

test('structured report marks the failed gate and all remaining gates not run',()=>{
 const reported=[];
 let calls=0;
 const status=runAcceptance({
  runStage:()=>({status:++calls===2?7:0}),log:()=>{},error:()=>{},report:r=>reported.push(r)
 });
 assert.equal(status,7);
 assert.equal(reported.length,1);
 const {schemaVersion,mode,exitCode,node,stages}=reported[0];
 assert.deepEqual({schemaVersion,mode,exitCode,node},{schemaVersion:1,mode:'synthetic-offline',exitCode:7,node:process.version});
 assert.deepEqual(stages.map(s=>s.status),['pass','fail','not_run','not_run','not_run','not_run','not_run']);
 assert.equal(stages[1].name,'architecture regressions');
});

test('structured report marks all seven gates as passed after a successful run',()=>{
 let report;
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
 assert.equal(report.exitCode,0);
 assert.deepEqual(report.stages.map(s=>s.status),Array(7).fill('pass'));
});

test('report records elapsed milliseconds for executed gates only, including timeout',()=>{
 let calls=0,report;
 const ticks=[100,104.6,110,111,120,120,200,120203];
 const status=runAcceptance({
  now:()=>ticks.shift(),runStage:()=>++calls===4?{status:null,error:Error('timeout')}:{status:0},
  log:()=>{},error:()=>{},report:r=>{report=r}
 });
 assert.equal(status,1);
 assert.equal(ticks.length,0);
 assert.deepEqual(report.stages.map(s=>s.durationMs),[5,1,0,120003,undefined,undefined,undefined]);
 assert.ok(report.stages.slice(4).every(s=>!Object.hasOwn(s,'durationMs')));
});
test('successful report records a finite nonnegative integer for each stage',()=>{
 let report;
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
 assert.ok(report.stages.every(s=>Number.isSafeInteger(s.durationMs)&&s.durationMs>=0));
});

test('report distinguishes failure causes and shows the configured budget even for unrun stages',()=>{
 const failures=[
  [{status:null,signal:'SIGTERM',error:Object.assign(Error('elapsed'),{code:'ETIMEDOUT'})},'timeout',1],
  [{status:null,error:Object.assign(Error('unavailable'),{code:'ENOENT'})},'launch',1],
  [{status:null,signal:'SIGTERM'},'signal',1],
  [{status:7},'exit',7],
 ];
 for(const [failure,kind,exitCode] of failures){
  let report,calls=0;
  const result=runAcceptance({
   runStage:()=>++calls===2?failure:{status:0},log:()=>{},error:()=>{},report:r=>{report=r}
  });
  assert.equal(result,exitCode);
  assert.equal(report.exitCode,exitCode);
  assert.deepEqual(report.stages.map(s=>s.timeoutMs),[60000,60000,60000,120000,60000,60000,60000]);
  assert.equal(report.stages[1].failureKind,kind);
  assert.ok(report.stages.filter((_,i)=>i!==1).every(s=>!Object.hasOwn(s,'failureKind')));
  assert.ok(report.stages.slice(2).every(s=>s.status==='not_run'&&!Object.hasOwn(s,'durationMs')));
 }
});

// Exercise the actual CLI without recursively running this acceptance suite.
// Every child gate is a disposable fixture, never a real repository or lab.
function cliFixture(t,{fail=false}={}){
 const root=mkdtempSync(join(tmpdir(),'emergmesh report '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates){
  for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
   const target=join(root,path);
   mkdirSync(dirname(target),{recursive:true});
   const code=path==='tools/check-architecture.mjs'&&fail
    ? 'console.log("fixture stdout"); console.error("fixture stderr"); process.exitCode=7;\n'
    : 'console.log("fixture stdout"); console.error("fixture stderr");\n';
   writeFileSync(target,code);
  }
 }
 // Do not propagate the parent node:test worker protocol to the fixture CLI.
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 return (...args)=>{
  const result=spawnSync(process.execPath,[runner,...args],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
}

function parseSingleReport(result){
 assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
 const report=JSON.parse(result.stdout);
 assert.equal(report.schemaVersion,1);
 assert.equal(report.mode,'synthetic-offline');
 assert.equal(report.node,process.version);
 assert.equal(report.exitCode,result.status);
 for(const stage of report.stages){
  if(stage.status==='not_run')assert.equal(Object.hasOwn(stage,'durationMs'),false);
  else assert.ok(Number.isSafeInteger(stage.durationMs)&&stage.durationMs>=0);
 }
 return report;
}

test('CLI report success keeps child stdout and stderr off the JSON channel',t=>{
 const run=cliFixture(t);
 const result=run('--report');
 assert.equal(result.status,0);
 const report=parseSingleReport(result);
 assert.deepEqual(report.stages.map(s=>s.status),Array(7).fill('pass'));
 assert.match(result.stderr,/fixture stdout/);
 assert.match(result.stderr,/fixture stderr/);
 assert.match(result.stderr,/PASS: all 7 offline gates/);
});

test('CLI report preserves nonzero exit and fail-fast diagnostics; default remains human-readable',t=>{
 const run=cliFixture(t,{fail:true});
 const result=run('--report');
 assert.equal(result.status,7);
 const report=parseSingleReport(result);
 assert.deepEqual(report.stages.map(s=>s.status),['fail',...Array(6).fill('not_run')]);
 assert.match(result.stderr,/fixture stdout/);
 assert.match(result.stderr,/fixture stderr/);
 assert.match(result.stderr,/FAILED: architecture \(exit 7\)/);
 assert.doesNotMatch(result.stderr,/Checking architecture regressions|PASS: all/);
 const ordinary=run();
 assert.equal(ordinary.status,7);
 assert.match(ordinary.stdout,/Checking architecture/);
 assert.match(ordinary.stdout,/fixture stdout/);
 assert.match(ordinary.stderr,/fixture stderr/);
 assert.match(ordinary.stderr,/FAILED: architecture \(exit 7\)/);
});

test('CLI help and invalid report arguments do not execute gates',t=>{
 const run=cliFixture(t,{fail:true});
 const help=run('--help');
 assert.equal(help.status,0);
 assert.match(help.stdout,/Usage:.*--report/);
 assert.equal(help.stderr,'');
 const invalid=run('--report','--help');
 assert.equal(invalid.status,2);
 assert.equal(invalid.stdout,'');
 assert.match(invalid.stderr,/Usage:.*--report/);
 assert.doesNotMatch(invalid.stderr,/Checking|fixture/);
});

test('reopen timing closes the store on clock and inspection failures',()=>{
 const invalid=[NaN,Infinity,-Infinity,-1,'2',undefined,1n,Symbol('clock')];
 for(const start of invalid){
  let opens=0;
  assert.throws(()=>withTimedReopen(()=>{opens++;},()=>assert.fail('inspection'),()=>start),/invalid monotonic reopen clock/);
  assert.equal(opens,0);
 }
 for(const end of [...invalid,1.5]){
  let closes=0,reads=0,inspections=0;
  const store={close(){closes++;}};
  assert.throws(()=>withTimedReopen(()=>store,()=>inspections++,()=>++reads===1?2:end),/invalid monotonic reopen clock/);
  assert.deepEqual([reads,closes,inspections],[2,1,0]);
 }
 for(const phase of ['clock','inspection','success']){
  let closes=0,reads=0,inspections=0;
  const error=Error(phase),store={close(){closes++;}};
  const run=()=>withTimedReopen(()=>store,(actual,elapsed)=>{
   inspections++;assert.equal(actual,store);assert.equal(elapsed,0.25);
   if(phase==='inspection')throw error;
   return 17;
  },()=>{if(++reads===1)return 2;if(phase==='clock')throw error;return 2.25;});
  if(phase==='success')assert.equal(run(),17);else assert.throws(run,e=>e===error);
  assert.deepEqual([reads,closes,inspections],[2,1,phase==='clock'?0:1]);
 }
});

test('reopen clock failure closes a real SQLite handle',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 for(const bad of [true,false]){
  let db,reads=0;
  const run=()=>withTimedReopen(()=>{db=new DatabaseSync(':memory:');return db;},
   (store,elapsed)=>{assert.equal(elapsed,0);assert.equal(store.prepare('SELECT 1 AS n').get().n,1);},
   ()=>++reads===1?5:bad?4:5);
  if(bad)assert.throws(run,/invalid monotonic reopen clock/);else run();
  assert.throws(()=>db.prepare('SELECT 1'),/database is not open/i);
 }
});

test('reopen constructor and close failures cannot return timing evidence',()=>{
 for(const phase of ['open','close','success']){
  const calls=[],error=Error(phase);
  const store={close(){calls.push('close');if(phase==='close')throw error;}};
  const run=()=>withTimedReopen(()=>{
   calls.push('open');if(phase==='open')throw error;return store;
  },(actual,elapsed)=>{
   calls.push('inspect');assert.equal(actual,store);assert.equal(elapsed,0.5);return 17;
  },()=>{calls.push('clock');return calls.length===1?2:2.5;});
  if(phase==='success')assert.equal(run(),17);else assert.throws(run,e=>e===error);
  assert.deepEqual(calls,phase==='open'?['clock','open']:['clock','open','clock','inspect','close']);
 }
});

test('reopen inspection failure rolls back a real file transaction and releases its lock',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-timed-reopen-rollback-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const mode of ['DELETE','WAL']){
  const path=join(root,`${mode}.sqlite`);
  const observer=new DatabaseSync(path);
  let db;
  try {
   assert.equal(observer.prepare(`PRAGMA journal_mode=${mode}`).get().journal_mode,mode.toLowerCase());
   observer.exec('CREATE TABLE evidence(value INTEGER); INSERT INTO evidence VALUES(1)');
   const error=Error('inspection failed after write');
   assert.throws(()=>withTimedReopen(()=>{db=new DatabaseSync(path);return db;},(store,elapsed)=>{
    assert.equal(store,db);assert.ok(Number.isFinite(elapsed)&&elapsed>=0);
    store.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(2)');
    assert.equal(store.prepare('SELECT count(*) AS n FROM evidence').get().n,2);
    throw error;
   }),e=>e===error);
   assert.throws(()=>db.prepare('SELECT 1'),/database is not open/i);
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1]);
   observer.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(3); COMMIT');
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1,3]);
  } finally {
   if(db?.isOpen)db.close();
   observer.close();
  }
 }
});

test('reopen end-clock failure rolls back constructor writes and releases the file lock',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-reopen-clock-rollback-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const mode of ['DELETE','WAL'])for(const throws of [false,true]){
  const observer=new DatabaseSync(join(root,`${mode}-${throws}.sqlite`));
  let db,reads=0,inspections=0;
  const error=Error('end clock failed');
  try {
   assert.equal(observer.prepare(`PRAGMA journal_mode=${mode}`).get().journal_mode,mode.toLowerCase());
   observer.exec('CREATE TABLE evidence(value INTEGER); INSERT INTO evidence VALUES(1)');
   const run=()=>withTimedReopen(()=>{
    db=new DatabaseSync(join(root,`${mode}-${throws}.sqlite`));
    db.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(2)');
    return db;
   },()=>{inspections++;},()=>{
    if(++reads===1)return 5;
    if(throws)throw error;
    return 4;
   });
   if(throws)assert.throws(run,e=>e===error);else assert.throws(run,/invalid monotonic reopen clock/);
   assert.deepEqual([reads,inspections],[2,0]);
   assert.throws(()=>db.prepare('SELECT 1'),/database is not open/i);
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1]);
   observer.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(3); COMMIT');
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1,3]);
  } finally {
   if(db?.isOpen)db.close();
   observer.close();
  }
 }
});

test('reopen reports both primary and cleanup failures without returning evidence',()=>{
 for(const phase of ['clock','inspection'])for(const primary of [Error(phase),undefined,null]){
  const cleanup=Error('close failed');
  let reads=0,inspections=0,closes=0;
  const store={close(){closes++;throw cleanup;}};
  assert.throws(()=>withTimedReopen(()=>store,()=>{
   inspections++;throw primary;
  },()=>{if(++reads===1)return 2;if(phase==='clock')throw primary;return 3;}),error=>{
   assert.ok(error instanceof AggregateError);
   assert.deepEqual(error.errors,[primary,cleanup]);
   assert.equal(error.cause,primary);
   return true;
  });
  assert.deepEqual([reads,inspections,closes],[2,phase==='clock'?0:1,1]);
 }
});

test('reopen preserves primitive cleanup failures and invalid end-clock diagnostics',()=>{
 const cleanupValues=[undefined,null,false,0,'cleanup',Symbol('cleanup')];
 for(const cleanup of cleanupValues)for(const phase of ['invalid-clock','inspection','success']){
  const calls=[],primary=Error('inspection failed');
  const run=()=>withTimedReopen(()=>{
   calls.push('open');return {close(){calls.push('close');throw cleanup;}};
  },()=>{
   calls.push('inspect');if(phase==='inspection')throw primary;return 17;
  },()=>{calls.push('clock');return calls.length===1?2:phase==='invalid-clock'?1:3;});
  let caught=false;
  try {run();} catch(error){
   caught=true;
   if(phase==='success')assert.equal(error,cleanup);
   else {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length,2);
    assert.equal(error.errors[1],cleanup);
    assert.equal(error.cause,error.errors[0]);
    if(phase==='inspection')assert.equal(error.errors[0],primary);
    else assert.match(error.errors[0].message,/invalid monotonic reopen clock/);
   }
  }
  assert.equal(caught,true,'cleanup failure must prevent returning evidence');
  assert.deepEqual(calls,phase==='invalid-clock'?['clock','open','clock','close']:['clock','open','clock','inspect','close']);
 }
});

test('reopen retains both thrown primitive identities even when the primary is falsy',()=>{
 const values=[undefined,null,false,0,-0,NaN,'',Symbol('failure')];
 for(const primary of values)for(const cleanup of values)for(const phase of ['clock','inspection']){
  const calls=[];
  const run=()=>withTimedReopen(()=>{
   calls.push('open');return {close(){calls.push('close');throw cleanup;}};
  },()=>{calls.push('inspect');throw primary;},()=>{
   calls.push('clock');if(calls.length===1)return 2;
   if(phase==='clock')throw primary;return 3;
  });
  assert.throws(run,error=>{
   assert.ok(error instanceof AggregateError);
   assert.equal(error.errors.length,2);
   assert.ok(Object.is(error.errors[0],primary));
   assert.ok(Object.is(error.errors[1],cleanup));
   assert.ok(Object.hasOwn(error,'cause'));
   assert.ok(Object.is(error.cause,primary));
   return true;
  });
  assert.deepEqual(calls,phase==='clock'?['clock','open','clock','close']:['clock','open','clock','inspect','close']);
 }
});

test('reopen propagates pre-acquisition primitive failures without inspecting or closing',()=>{
 for(const value of [undefined,null,false,0,-0,NaN,'',Symbol('failure')])for(const phase of ['clock','open']){
  const calls=[];
  let caught=false;
  try {
   withTimedReopen(()=>{calls.push('open');throw value;},()=>assert.fail('unexpected inspect'),()=>{
    calls.push('clock');if(phase==='clock')throw value;return 2;
   });
  } catch(error){caught=true;assert.ok(Object.is(error,value));}
  assert.equal(caught,true);
  assert.deepEqual(calls,phase==='clock'?['clock']:['clock','open']);
 }
});

test('reopen preserves dual errors after real SQLite cleanup and releases the lock',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-reopen-dual-rollback-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const mode of ['DELETE','WAL'])for(const phase of ['clock','inspection']){
  const path=join(root,`${mode}-${phase}.sqlite`);
  const observer=new DatabaseSync(path);
  let db,reads=0,inspections=0,closes=0;
  const primary=Error(phase),cleanup=Error('after close');
  try {
   assert.equal(observer.prepare(`PRAGMA journal_mode=${mode}`).get().journal_mode,mode.toLowerCase());
   observer.exec('CREATE TABLE evidence(value INTEGER); INSERT INTO evidence VALUES(1)');
   const run=()=>withTimedReopen(()=>{
    db=new DatabaseSync(path);
    db.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(2)');
    return {close(){closes++;db.close();throw cleanup;}};
   },()=>{inspections++;throw primary;},()=>{
    if(++reads===1)return 2;
    if(phase==='clock')throw primary;
    return 3;
   });
   assert.throws(run,error=>{
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length,2);
    assert.equal(error.errors[0],primary);
    assert.equal(error.errors[1],cleanup);
    assert.equal(error.cause,primary);
    return true;
   });
   assert.deepEqual([reads,inspections,closes],[2,phase==='clock'?0:1,1]);
   assert.throws(()=>db.prepare('SELECT 1'),/database is not open/i);
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1]);
   observer.exec('BEGIN IMMEDIATE; INSERT INTO evidence VALUES(3); COMMIT');
   assert.deepEqual(observer.prepare('SELECT value FROM evidence ORDER BY value').all().map(row=>row.value),[1,3]);
  } finally {
   if(db?.isOpen)db.close();
   observer.close();
  }
 }
});

test('reopen retains invalid end-clock diagnostics when cleanup also throws',()=>{
 const invalid=[NaN,Infinity,-Infinity,-1,1.5,'2',undefined,null,1n,Symbol('clock')];
 const failures=[Error('cleanup failed'),undefined,null,-0,NaN];
 for(const end of invalid)for(const cleanup of failures){
  let reads=0,opens=0,closes=0,inspections=0;
  assert.throws(()=>withTimedReopen(()=>{
   opens++;return {close(){closes++;throw cleanup;}};
  },()=>{inspections++;},()=>++reads===1?2:end),error=>{
   assert.ok(error instanceof AggregateError);
   assert.equal(error.errors.length,2);
   const [primary,secondary]=error.errors;
   assert.equal(primary.code,'ERR_ASSERTION');
   assert.match(primary.message,/invalid monotonic reopen clock/);
   assert.equal(error.cause,primary);
   assert.ok(Object.is(secondary,cleanup));
   return true;
  });
  assert.deepEqual([reads,opens,closes,inspections],[2,1,1,0]);
 }
});

test('reopen timing never coerces clock objects and preserves representable intervals',()=>{
 for(const phase of ['start','end']){
  let coercions=0,reads=0,opens=0,closes=0,inspections=0;
  const value={ [Symbol.toPrimitive](){coercions++;return 2;} };
  const invalid=[value,new Number(2),null,true,[]];
  for(const bad of invalid){
   reads=opens=closes=inspections=0;
   assert.throws(()=>withTimedReopen(()=>{
    opens++;return {close(){closes++;}};
   },()=>{inspections++;},()=>{
    reads++;return phase==='start'||reads===2?bad:1;
   }),/invalid monotonic reopen clock/);
   assert.deepEqual([reads,opens,closes,inspections,coercions],phase==='start'?[1,0,0,0,0]:[2,1,1,0,0]);
  }
 }
 for(const [start,end,elapsed] of [
  [0,Number.MIN_VALUE,Number.MIN_VALUE],
  [1,1+Number.EPSILON,Number.EPSILON],
  [Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,1],
  [Number.MAX_VALUE,Number.MAX_VALUE,0],
  [0,Number.MAX_VALUE,Number.MAX_VALUE]
 ]){
  const calls=[],result={elapsed};
  const store={close(){calls.push('close');}};
  assert.equal(withTimedReopen(()=>{calls.push('open');return store;},(actual,ms)=>{
   calls.push('inspect');assert.equal(actual,store);assert.equal(ms,elapsed);return result;
  },()=>{calls.push('clock');return calls.length===1?start:end;}),result);
  assert.deepEqual(calls,['clock','open','clock','inspect','close']);
 }
});
