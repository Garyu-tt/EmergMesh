import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance,spawnGate} from './run-lab-checks.mjs';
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

test('a thrown stage launch failure still produces one complete fail-closed report',()=>{
 for(let index=0;index<7;index++)for(const [cause,kind] of [
  [Error('launch threw'),'launch'],[Object.assign(Error('elapsed'),{code:'ETIMEDOUT'}),'timeout'],[null,'launch']
 ]){
  let calls=0,clock=0;const reports=[],logs=[],errors=[];
  const status=runAcceptance({
   runStage:()=>{if(calls++===index)throw cause;return {status:0}},
   now:()=>clock++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)
  });
  assert.equal(status,1);assert.equal(calls,index+1);assert.equal(reports.length,1);
  const {exitCode,stages}=reports[0];assert.equal(exitCode,1);
  assert.deepEqual(stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(stages[index].failureKind,kind);assert.equal(stages[index].durationMs,1);
  assert.ok(stages.slice(index+1).every(s=>!Object.hasOwn(s,'durationMs')));
  assert.equal(errors.length,1);assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  const retry=[];
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>retry.push(r)}),0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'));
  assert.equal(stages[index].status,'fail');
 }
});

test('non-object stage results fail closed and produce one report',()=>{
 for(let index=0;index<7;index++)for(const invalid of [null,undefined,false,0,'pass',Symbol('invalid')]){
  let calls=0,clock=0;const reports=[],logs=[],errors=[];
  const status=runAcceptance({runStage:()=>calls++===index?invalid:{status:0},now:()=>clock++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(status,1);assert.equal(calls,index+1);assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  const stages=reports[0].stages;
  assert.deepEqual(stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(stages[index].failureKind,'launch');assert.equal(stages[index].durationMs,1);
  assert.ok(stages.slice(index+1).every(s=>!Object.hasOwn(s,'durationMs')));
  assert.equal(errors.length,1);assert.match(errors[0],/invalid stage runner result/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  const retry=[];
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>retry.push(r)}),0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'));
 }
});

test('nonzero native status outside portable exit range never becomes process success',()=>{
 for(let index=0;index<7;index++)for(const native of [1,7,255,256,257,512,65536,2147483647,4294967295,-1,1.5,NaN,Infinity,null]){
  const wanted=Number.isInteger(native)&&native>0&&native<=255?native:1;
  let calls=0;const reports=[],logs=[],errors=[];
  const status=runAcceptance({runStage:()=>({status:calls++===index?native:0}),log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(status,wanted);assert.equal(calls,index+1);assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,wanted);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'exit');
  assert.match(errors[0],/\(exit /);assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('malformed status diagnostics never coerce caller values or omit the failure report',()=>{
 let coercions=0;
 const hostile={ [Symbol.toPrimitive](){coercions++;throw Error('coercion')} };
 for(let index=0;index<7;index++)for(const invalid of [Symbol('bad'),hostile,Object.create(null),false,'0','\x1b[2J',1n,{}]){
  let calls=0;const reports=[],errors=[];
  assert.equal(runAcceptance({runStage:()=>({status:calls++===index?invalid:0}),log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'exit');
  assert.match(errors[0],/exit invalid status/);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
 assert.equal(coercions,0);
});

test('malformed launch and signal details cannot suppress the failure report',()=>{
 let coercions=0;
 const hostile={ [Symbol.toPrimitive](){coercions++;throw Error('coercion')} };
 for(let index=0;index<7;index++)for(const value of [Symbol('bad'),hostile,Object.create(null),42,true,1n,{}]){
  for(const [failure,kind] of [[{status:null,error:{message:value}},'launch'],[{status:null,signal:value},'signal']]){
   let calls=0;const reports=[],errors=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(reports[0].stages[index].failureKind,kind);
   assert.match(errors[0],/invalid failure detail/);
   assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
  }
 }
 assert.equal(coercions,0);
});
test('ordinary native failure diagnostics remain unchanged',()=>{
 for(const [failure,detail,code] of [[{status:null,signal:'SIGTERM'},'SIGTERM',1],[{status:null,error:Error('launch')},'launch',1],[{status:7},'exit 7',7]]){
  const errors=[];
  assert.equal(runAcceptance({runStage:()=>failure,log:()=>{},error:s=>errors.push(s)}),code);
  assert.equal(errors[0],'FAILED: architecture ('+detail+')');
 }
});

test('nested failure diagnostics and thrown proxies cannot execute hooks or suppress reports',()=>{
 let hooks=0;
 const touch=()=>{hooks++;throw Error('unexpected error hook')};
 const revoked=()=>{const p=Proxy.revocable(Error('revoked'),{});p.revoke();return p.proxy};
 const proxy=()=>new Proxy(Error('proxy'),{get:touch,getPrototypeOf:touch,getOwnPropertyDescriptor:touch});
 const cases=[
  [()=>({status:null,error:{get code(){return touch()},message:'own message'}}),false,'own message'],
  [()=>({status:null,error:{get message(){return touch()}}}),false,'invalid failure detail'],
  [()=>({status:null,error:Object.create({get code(){return touch()},get message(){return touch()}})}),false,'invalid failure detail'],
  [()=>({status:null,error:proxy()}),false,'invalid failure detail'],
  [()=>({status:null,error:revoked()}),false,'invalid failure detail'],
  [proxy,true,'stage runner threw'],[revoked,true,'stage runner threw'],
  [()=>Object.defineProperty(Error('own error'),'code',{get:touch}),true,'own error']
 ];
 for(let index=0;index<7;index++)for(const [make,throws,detail] of cases){
  let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>{if(calls++!==index)return {status:0};const value=make();if(throws)throw value;return value;},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'launch');assert.equal(errors.length,1);assert.ok(errors[0].endsWith('('+detail+')'));
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));assert.equal(hooks,0);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('top-level stage result records cannot execute hooks or suppress reports',()=>{
 let hooks=0;
 const touch=()=>{hooks++;throw Error('unexpected result hook')};
 const revoked=()=>{const p=Proxy.revocable({status:0},{});p.revoke();return p.proxy};
 const cases=[
  ...['status','error','signal'].map(key=>()=>Object.defineProperty({status:0},key,{get:touch})),
  ()=>new Proxy({status:0},{get:touch,getPrototypeOf:touch,getOwnPropertyDescriptor:touch}),
  revoked,()=>Object.create({status:0}),()=>Object.create({get error(){return touch()}}),
  ()=>Object.assign([],{status:0})
 ];
 for(let index=0;index<7;index++)for(const make of cases){
  let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?make():{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'launch');assert.match(errors[0],/invalid stage runner result/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));assert.equal(hooks,0);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
 assert.equal(runAcceptance({runStage:()=>Object.assign(Object.create(null),{status:0}),log:()=>{}}),0);
 assert.equal(runAcceptance({runStage:()=>spawnSync(process.execPath,['-e','']),log:()=>{}}),0);
 assert.equal(runAcceptance({runStage:()=>spawnSync(process.execPath,['-e','process.exit(7)']),log:()=>{},error:()=>{}}),7);
});

test('present falsy failure fields never turn a malformed stage into success',()=>{
 for(let index=0;index<7;index++)for(const key of ['error','signal'])for(const value of [false,0,-0,NaN,0n,'']){
  let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status:0,[key]:value}:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,key==='error'?'launch':'signal');
  assert.equal(errors.length,1);assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0,error:undefined,signal:null}),log:()=>{}}),0);
 }
 assert.equal(runAcceptance({runStage:()=>spawnSync(process.execPath,['-e','']),log:()=>{}}),0);
});

test('native timeout survives stage result snapshot at every gate',()=>{
 const timed=spawnGate(['-e','setTimeout(()=>{},10000)'],'pipe',100);
 assert.equal(timed.error?.code,'ETIMEDOUT');
 for(let index=0;index<7;index++){
  let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?timed:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,'timeout');
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(errors.length,1);assert.match(errors[0],/ETIMEDOUT/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('native pipe overflow remains a launch failure at every gate',()=>{
 for(const fd of [1,2]){
  const overflow=spawnGate(['-e',`require('node:fs').writeFileSync(${fd},Buffer.alloc(2*1024*1024,65))`],'pipe',10000);
  assert.equal(overflow.error?.code,'ENOBUFS');
  const clean=spawnGate(['-e',`require('node:fs').writeFileSync(${fd},'ok')`],'pipe',10000);
  assert.ifError(clean.error);
  assert.equal(clean.status,0);
  assert.equal(String(fd===1?clean.stdout:clean.stderr),'ok');
  for(let index=0;index<7;index++){
   let calls=0;const reports=[],errors=[],logs=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?overflow:clean,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   assert.equal(reports[0].stages[index].failureKind,'launch');
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(errors.length,1);assert.match(errors[0],/ENOBUFS/);
   assert.ok(!logs.some(s=>s.startsWith('PASS:')));
   assert.equal(runAcceptance({runStage:()=>clean,log:()=>{}}),0);
  }
 }
});

test('invalid monotonic clock cannot produce successful acceptance evidence',()=>{
 for(const [ticks,expectedCalls] of [
  [[NaN],0],[[Infinity],0],[[-1],0],[['0'],0],
  [[0,NaN],1],[[0,Infinity],1],[[1,0],1],[[0,'1'],1],[[0,Symbol('clock')],1],[[0,1n],1],
  [[0,Number.MAX_SAFE_INTEGER+1],1],[[0,1,2,NaN],2]
 ]){
  const logs=[], reports=[], errors=[]; let calls=0;
  const status=runAcceptance({now:()=>ticks.shift(),runStage:()=>{calls++;return {status:0}},
   log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(status,1);
  assert.equal(calls,expectedCalls);
  assert.deepEqual(reports,[]);
  assert.ok(errors.some(s=>s.includes('invalid monotonic clock')));
  assert.equal(logs.some(s=>s.startsWith('PASS:')),false);
 }
 const ticks=Array.from({length:14},(_,i)=>i*0.5); let report;
 assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
 assert.deepEqual(report.stages.map(s=>s.durationMs),Array(7).fill(1));
});

test('clock cannot move backward between successful gates',()=>{
 for(let index=1;index<7;index++){
  const ticks=Array.from({length:14},(_,i)=>i+1);
  ticks[2*index]=ticks[2*index-1]-0.25;
  const logs=[],errors=[],reports=[];let calls=0;
  assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>{calls++;return {status:0}},
   log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index);
  assert.equal(ticks.length,13-2*index);
  assert.deepEqual(reports,[]);
  assert.match(errors[0],/invalid monotonic clock/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
 }
 for(const ticks of [Array(14).fill(0),Array.from({length:14},(_,i)=>Math.ceil(i/2)*0.5)]){
  let report;assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
  assert.equal(report.stages.length,7);
  assert.ok(report.stages.every(s=>s.status==='pass'));
 }
});

test('clock evidence failure takes precedence over every gate failure kind',()=>{
 const failures=[
  [{status:7},'exit',7],
  [{status:null,signal:'SIGTERM'},'signal',1],
  [{status:null,error:Object.assign(Error('elapsed'),{code:'ETIMEDOUT'})},'timeout',1],
  [{status:null,error:Object.assign(Error('unavailable'),{code:'ENOENT'})},'launch',1],
  [{status:0,error:false},'launch',1],
  [{status:null,signal:0},'signal',1],
  [null,'launch',1]
 ];
 for(let index=0;index<7;index++)for(const [failure,kind,exitCode] of failures){
  for(const invalid of [NaN,Infinity,-Infinity,'1',undefined,Symbol('clock'),1n,2*index+0.75,Number.MAX_SAFE_INTEGER+32]){
   const ticks=Array.from({length:14},(_,i)=>i+1);
   ticks[2*index+1]=invalid;
   let calls=0;const reports=[],logs=[],errors=[];
   assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>++calls===index+1?failure:{status:0},
    log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);
   assert.equal(ticks.length,12-2*index);
   assert.deepEqual(reports,[]);
   assert.equal(errors.length,1);
   assert.match(errors[0],/invalid monotonic clock/);
   assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  }
  const ticks=Array.from({length:14},(_,i)=>i+1);
  let calls=0;const reports=[];
  assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>++calls===index+1?failure:{status:0},
   log:()=>{},error:()=>{},report:r=>reports.push(r)}),exitCode);
  assert.equal(calls,index+1);
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,exitCode);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.equal(reports[0].stages[index].durationMs,1);
 }
});

test('invalid stage fallback ignores inherited signal accessor',()=>{
 for(let index=0;index<7;index++)for(const make of [()=>null,()=>[],()=>Object.create({status:0}),()=>Object.defineProperty({},'status',{get(){throw Error('unexpected status getter')}})]){
  const reports=[],errors=[],logs=[];let calls=0,hooks=0,status;
  const original=Object.getOwnPropertyDescriptor(Object.prototype,'signal');
  Object.defineProperty(Object.prototype,'signal',{configurable:true,get(){hooks++;throw Error('unexpected inherited signal getter')}});
  try{
   status=runAcceptance({runStage:()=>calls++===index?make():{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  }finally{
   if(original)Object.defineProperty(Object.prototype,'signal',original);else delete Object.prototype.signal;
  }
  assert.equal(hooks,0);assert.equal(status,1);assert.equal(calls,index+1);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'launch');
  assert.equal(errors.length,1);assert.match(errors[0],/invalid stage runner result/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('native exit and signal retain distinct report classifications at every gate',()=>{
 const cases=[1,7,255].map(code=>({args:['-e',`process.exit(${code})`],code,kind:'exit',detail:`exit ${code}`}));
 if(process.platform!=='win32')for(const signal of ['SIGTERM','SIGKILL']){
  cases.push({args:['-e',`process.kill(process.pid,'${signal}')`],code:1,kind:'signal',detail:signal});
 }
 const clean=spawnGate(['-e',''],'pipe',10000);
 assert.ifError(clean.error);assert.equal(clean.status,0);
 for(const {args,code,kind,detail} of cases){
  const failure=spawnGate(args,'pipe',10000);
  assert.ifError(failure.error);
  assert.equal(failure.status,kind==='exit'?code:null);
  assert.equal(failure.signal,kind==='signal'?detail:null);
  for(let index=0;index<7;index++){
   let calls=0;const reports=[],errors=[],logs=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:clean,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),code);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
   assert.equal(reports[0].stages[index].failureKind,kind);
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(errors.length,1);assert.ok(errors[0].endsWith(`(${detail})`));
   assert.ok(!logs.some(s=>s.startsWith('PASS:')));
   assert.equal(runAcceptance({runStage:()=>clean,log:()=>{}}),0);
  }
 }
});

test('thrown clock reads fail closed at every gate boundary and allow fresh retry',()=>{
 const revoked=Proxy.revocable({},{});revoked.revoke();
 const failures=[undefined,null,Symbol('clock'),Error('clock failed'),revoked.proxy];
 for(let boundary=0;boundary<14;boundary++)for(const failure of failures){
  const reports=[],errors=[],logs=[];let reads=0,calls=0;
  const rc=runAcceptance({now:()=>{if(reads++===boundary)throw failure;return reads},
   runStage:()=>{calls++;return {status:0}},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(rc,1);assert.equal(reads,boundary+1);assert.equal(calls,Math.ceil(boundary/2));
  assert.deepEqual(reports,[]);assert.equal(errors.length,1);assert.match(errors[0],/invalid monotonic clock/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  let retry, tick=0;
  assert.equal(runAcceptance({now:()=>tick++,runStage:()=>({status:0}),log:()=>{},report:r=>{retry=r}}),0);
  assert.equal(retry.exitCode,0);assert.deepEqual(retry.stages.map(s=>s.durationMs),Array(7).fill(1));
 }
});

test('throwing end clock overrides simultaneous gate failure without inspecting diagnostics',()=>{
 let hooks=0;
 const poison=new Proxy({}, {get(){hooks++;throw Error('diagnostic get')},getOwnPropertyDescriptor(){hooks++;throw Error('diagnostic descriptor')}});
 const failures=[()=>({status:7}),()=>({status:null,signal:'SIGTERM'}),
  ()=>({status:null,error:poison}),()=>{throw Error('stage failed')},()=>{throw poison}];
 for(let index=0;index<7;index++)for(const fail of failures){
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>{if(reads++===2*index+1)throw poison;return reads},
   runStage:()=>++calls===index+1?fail():{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reads,2*index+2);assert.equal(hooks,0);
  assert.deepEqual(reports,[]);assert.equal(errors.length,1);assert.match(errors[0],/invalid monotonic clock/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  let retry,tick=0;
  assert.equal(runAcceptance({now:()=>tick++,runStage:()=>({status:0}),log:()=>{},report:r=>{retry=r}}),0);
  assert.equal(retry.exitCode,0);assert.deepEqual(retry.stages.map(s=>s.durationMs),Array(7).fill(1));
 }
});

test('runner rejects signed-zero exit statuses and emits canonical zero elapsed times',()=>{
 for(let index=0;index<7;index++){
  let calls=0,tick=0;const reports=[],errors=[];
  assert.equal(runAcceptance({now:()=>tick++,runStage:()=>calls++===index?{status:-0}:{status:0},log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,'launch');
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.match(errors[0],/invalid stage runner result/);
 }
 for(const [start,end] of [[0,0],[0,-0],[-0,0],[-0,-0],[0,0.25]]){
  const ticks=[start,end,...Array(12).fill(1)];let report;
  assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
  assert.equal(Object.is(report.stages[0].durationMs,0),true);
  assert.ok(report.stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)));
 }
});

test('end clock cannot replace a captured stage outcome',()=>{
 const cases=[
  [{status:7},7,'exit',/exit 7/],
  [{status:null,signal:'SIGTERM'},1,'signal',/SIGTERM/],
  [{status:null,error:Error('unavailable')},1,'launch',/unavailable/],
  [{status:null,error:Object.assign(Error('elapsed'),{code:'ETIMEDOUT'})},1,'timeout',/elapsed/],
  [{status:0},0,null,null]
 ];
 for(let index=0;index<7;index++)for(const [initial,code,kind,detail] of cases){
  const outcome={...initial};let calls=0,tick=0,hooks=0;const reports=[],errors=[];
  const rc=runAcceptance({runStage:()=>calls++===index?outcome:{status:0},now:()=>{
   if(tick===2*index+1)for(const key of ['status','error','signal']){
    Object.defineProperty(outcome,key,{configurable:true,get(){hooks++;throw Error('late getter')}});
   }
   return tick++;
  },log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(hooks,0);assert.equal(rc,code);assert.equal(calls,kind?index+1:7);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.deepEqual(reports[0].stages.map(s=>s.status),kind?[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]:Array(7).fill('pass'));
  assert.equal(reports[0].stages[index].failureKind,kind??undefined);
  if(kind){assert.equal(errors.length,1);assert.match(errors[0],detail)}else assert.deepEqual(errors,[]);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('end clock cannot rewrite captured error classification or message',()=>{
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout']){
  const failure=Object.assign(Error('original diagnostic'),{code:kind==='timeout'?'ETIMEDOUT':'ENOENT'});
  let calls=0,tick=0,hooks=0;const reports=[],errors=[];
  const rc=runAcceptance({runStage:()=>calls++===index?{status:null,error:failure}:{status:0},now:()=>{
   if(tick===2*index+1){
    failure.code=kind==='timeout'?'ENOENT':'ETIMEDOUT';
    Object.defineProperty(failure,'message',{configurable:true,get(){hooks++;throw Error('late getter')}});
   }
   return tick++;
  },log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(hooks,0);assert.equal(rc,1);assert.equal(calls,index+1);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(errors.length,1);assert.match(errors[0],/original diagnostic/);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('end clock cannot promote absent or inert diagnostic fields',()=>{
 for(let index=0;index<7;index++)for(const initial of ['absent','inherited','accessor','nonstring']){
  let hooks=0,calls=0,tick=0;
  const late={code:'ETIMEDOUT',message:'late diagnostic'};
  const failure=initial==='inherited'?Object.create(late):{};
  if(initial==='accessor')for(const key of ['code','message']){
   Object.defineProperty(failure,key,{configurable:true,get(){hooks++;throw Error('diagnostic accessor')}});
  }
  if(initial==='nonstring')for(const key of ['code','message']){
   failure[key]={toString(){hooks++;throw Error('diagnostic coercion')}};
  }
  const reports=[],errors=[],logs=[];
  const rc=runAcceptance({runStage:()=>calls++===index?{status:null,error:failure}:{status:0},now:()=>{
   if(tick===2*index+1)for(const key of ['code','message']){
    Object.defineProperty(failure,key,{configurable:true,writable:true,value:late[key]});
   }
   return tick++;
  },log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(hooks,0);assert.equal(rc,1);assert.equal(calls,index+1);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,'launch');
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(errors.length,1);assert.ok(errors[0].endsWith('(invalid failure detail)'));
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('thrown native errors preserve their diagnostic snapshot across end-clock mutation',()=>{
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout']){
  const thrown=Object.assign(new TypeError('original thrown diagnostic'),{code:kind==='timeout'?'ETIMEDOUT':'ENOENT'});
  let calls=0,tick=0,hooks=0;const reports=[],errors=[],logs=[];
  const rc=runAcceptance({runStage:()=>{if(calls++===index)throw thrown;return {status:0}},now:()=>{
   if(tick===2*index+1){
    thrown.code=kind==='timeout'?'ENOENT':'ETIMEDOUT';
    Object.defineProperty(thrown,'message',{configurable:true,get(){hooks++;throw Error('late thrown diagnostic')}});
   }
   return tick++;
  },log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)});
  assert.equal(hooks,0);assert.equal(rc,1);assert.equal(calls,index+1);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(errors.length,1);assert.ok(errors[0].endsWith('(original thrown diagnostic)'));
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  let retry,clock=0;
  assert.equal(runAcceptance({runStage:()=>({status:0}),now:()=>clock++,log:()=>{},report:r=>{retry=r}}),0);
  assert.equal(retry.exitCode,0);assert.deepEqual(retry.stages.map(s=>s.durationMs),Array(7).fill(1));
 }
});

test('runner diagnostics escape control characters without changing failure evidence',()=>{
 const detail='launch\r\nPASS: all 7 offline gates\x1b[2J\u0085\u2028\u2029\0';
 const escaped=String.raw`launch\u000d\u000aPASS: all 7 offline gates\u001b[2J\u0085\u2028\u2029\u0000`;
 for(let index=0;index<7;index++)for(const [failure,kind] of [
  [{status:null,error:Error(detail)},'launch'],
  [{status:null,error:Object.assign(Error(detail),{code:'ETIMEDOUT'})},'timeout'],
  [{status:null,signal:detail},'signal']
 ]){
  let calls=0,tick=0;const errors=[],reports=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(errors.length,1);
  assert.ok(errors[0].endsWith('('+escaped+')'));
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(errors[0]));
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  let retry;
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>{retry=r}}),0);
  assert.ok(retry.stages.every(s=>s.status==='pass'));
 }
});

test('runner failure details are bounded before escaping without changing evidence',()=>{
 for(const detail of ['x'.repeat(1024),'x'.repeat(1025),'\n'.repeat(1024),'\n'.repeat(1025)]){
  const errors=[],reports=[];let calls=0,tick=0;
  const escaped=detail[0]==='\n'?'\\u000a'.repeat(1024):'x'.repeat(1024);
  const expected=escaped+(detail.length>1024?' [truncated]':'');
  assert.equal(runAcceptance({runStage:()=>{calls++;return {status:null,error:Error(detail)}},now:()=>tick++,log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,1);
  assert.deepEqual(errors,['FAILED: architecture ('+expected+')']);
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[0].failureKind,'launch');
  assert.ok(reports[0].stages.slice(1).every(s=>s.status==='not_run'));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('diagnostic truncation never splits a valid surrogate pair',()=>{
 const scalar='\u{1f600}',marker=' [truncated]';
 const cases=[
  ['x'.repeat(1023)+scalar,'x'.repeat(1023)+marker],
  ['x'.repeat(1022)+scalar+'z','x'.repeat(1022)+scalar+marker],
  ['x'.repeat(1022)+scalar,'x'.repeat(1022)+scalar],
  ['x'.repeat(1024)+'z','x'.repeat(1024)+marker],
  ['\n'.repeat(1024)+'x','\\u000a'.repeat(1024)+marker]
 ];
 for(let index=0;index<7;index++)for(const [detail,expected] of cases)for(const kind of ['launch','timeout','signal']){
  const errors=[],reports=[];let calls=0,tick=0;
  const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);
  assert.equal(errors.length,1);
  assert.ok(errors[0].endsWith('('+expected+')'));
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('bounded diagnostics retain bidi, surrogate and literal escape identity through UTF-8',()=>{
 const cases=[
  ...[0x061c,0x200e,0x200f,0x202a,0x202b,0x202c,0x202d,0x202e,0x2066,0x2067,0x2068,0x2069,0xd800,0xdbff,0xdc00,0xdfff].flatMap(cp=>{
   const token='\\u'+cp.toString(16).padStart(4,'0');
   return [[String.fromCharCode(cp),token],[token,'\\'+token]];
  }),
  ['\ufffd','\ufffd'],['\u{1f600}','\u{1f600}'],['שלום العربية','שלום العربية'],
  ['x'.repeat(1023)+'\u{1f600}','x'.repeat(1023)+' [truncated]'],
  ['x'.repeat(1023)+'\ud800z','x'.repeat(1023)+'\\ud800 [truncated]'],
  ['x'.repeat(1023)+'\u202eZ','x'.repeat(1023)+'\\u202e [truncated]'],
  ['x'.repeat(1023)+'\\Z','x'.repeat(1023)+'\\\\ [truncated]']
 ];
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal'])for(const [detail,expected] of cases){
  const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
  let calls=0,tick=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:s=>logs.push(s),error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});


test('diagnostic cutoff preserves adjacent malformed and valid surrogate identity',()=>{
 const scalar='\u{10ffff}',marker=' [truncated]';
 const cases=[
  ['\ud800'+scalar,'\\ud800'+scalar],
  [scalar+'\udc00',scalar+'\\udc00'],
  ['x'.repeat(1022)+'\ud800'+scalar,'x'.repeat(1022)+'\\ud800'+marker],
  ['x'.repeat(1021)+'\ud800'+scalar+'z','x'.repeat(1021)+'\\ud800'+scalar+marker],
  ['x'.repeat(1022)+scalar+'\udc00','x'.repeat(1022)+scalar+marker],
  ['x'.repeat(1021)+scalar+'\udc00z','x'.repeat(1021)+scalar+'\\udc00'+marker],
  ['x'.repeat(1023)+'\ud800\ud800','x'.repeat(1023)+'\\ud800'+marker],
  ['x'.repeat(1023)+'\udc00\udc00','x'.repeat(1023)+'\\udc00'+marker]
 ];
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal'])for(const [detail,expected] of cases){
  const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
  const errors=[],reports=[];let calls=0,tick=0;
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('diagnostic cutoff counts UTF-16 units before escaping mixed scalars and controls',()=>{
 const scalar='\u{1f600}',marker=' [truncated]';
 const prefix='\u2028'+scalar.repeat(510)+'\u0000'; // 1022 UTF-16 units
 const escaped='\\u2028'+scalar.repeat(510)+'\\u0000';
 const cases=[
  [prefix+scalar,escaped+scalar],
  [prefix+scalar+'\n',escaped+scalar+marker],
  [prefix+'\n'+scalar,escaped+'\\u000a'+marker],
  [prefix+'\n\r'+scalar,escaped+'\\u000a\\u000d'+marker]
 ];
 for(let index=0;index<7;index++)for(const [detail,expected] of cases)for(const kind of ['launch','timeout','signal']){
  const errors=[],reports=[];let calls=0,tick=0;
  const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);
  assert.equal(errors.length,1);
  assert.ok(errors[0].endsWith('('+expected+')'));
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('diagnostic control ranges preserve printable boundary and literal escape identity',()=>{
 const controls=[...Array.from({length:32},(_,i)=>i),...Array.from({length:33},(_,i)=>0x7f+i)];
 const cases=controls.flatMap(cp=>{
  const escaped='\\u'+cp.toString(16).padStart(4,'0');
  return [[String.fromCharCode(cp),escaped],[escaped,'\\'+escaped]];
 });
 cases.push([' ~\u00a0',' ~\u00a0']);
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal'])for(const [detail,expected] of cases){
  const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
  let calls=0,tick=0;const errors=[],reports=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('diagnostics preserve every isolated UTF-16 surrogate at the exact detail limit',()=>{
 for(const start of [0xd800,0xdc00]){
  const units=Array.from({length:1024},(_,i)=>start+i);
  const detail=String.fromCharCode(...units);
  const expected=units.map(cp=>'\\u'+cp.toString(16)).join('');
  for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal']){
   const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
   let calls=0,tick=0;const errors=[],reports=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   assert.equal(reports[0].stages[index].failureKind,kind);
   assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
  }
 }
});

test('diagnostic cutoff covers every high and low surrogate in valid pairs',()=>{
 const splitPrefix='x'.repeat(1023),fitPrefix='x'.repeat(1022),marker=' [truncated]';
 // Visit all high and low code units, including both extremes, without a million-pair Cartesian product.
 for(let i=0;i<1024;i++)for(const scalar of [String.fromCharCode(0xd800+i,0xdc00),String.fromCharCode(0xdbff,0xdc00+i)]){
  for(const [detail,expected] of [[splitPrefix+scalar,splitPrefix+marker],[fitPrefix+scalar+'z',fitPrefix+scalar+marker]]){
   const index=i%7,kind=['launch','timeout','signal'][i%3];
   const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
   let calls=0,tick=0;const errors=[],reports=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   assert.equal(reports[0].stages[index].failureKind,kind);
   assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
  }
 }
});

test('diagnostic cutoff preserves valid pairs spanning every high and low surrogate unit',()=>{
 for(const start of [0,512]){
  const pairs=Array.from({length:512},(_,i)=>String.fromCodePoint(0x10000+(start+i)*1024+1023-start-i));
  const detail=pairs.join('');
  assert.equal(detail.length,1024);
  const cases=[[detail,detail],[detail+'z',detail+' [truncated]'],['x'+detail,'x'+pairs.slice(0,-1).join('')+' [truncated]']];
  for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal'])for(const [input,expected] of cases){
   const failure=kind==='signal'?{status:null,signal:input}:{status:null,error:Object.assign(Error(input),{code:kind==='timeout'?'ETIMEDOUT':'EIO'})};
   let calls=0,tick=0;const errors=[],reports=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   assert.equal(reports[0].stages[index].failureKind,kind);
   assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+expected+')']);
   assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
  }
 }
});

test('simultaneous error signal and status preserve failure precedence and portable exit',()=>{
 const cases=[
  [Object.assign(Error('elapsed'),{code:'ETIMEDOUT'}),'SIGKILL','timeout','elapsed'],
  [Error('launch failed'),'SIGTERM','launch','launch failed'],
  [null,'SIGTERM','signal','SIGTERM']
 ];
 for(let index=0;index<7;index++)for(const native of [0,1,255,256,null])for(const [error,signal,kind,detail] of cases){
  const expected=native===1||native===255?native:1;
  let calls=0,tick=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status:native,error,signal}:{status:0},now:()=>tick++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),expected);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,expected);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+detail+')']);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('malformed error evidence retains precedence over simultaneous signal and status',()=>{
 let hooks=0;
 const accessor={message:'own message',get code(){hooks++;return 'ETIMEDOUT'}};
 const inherited=Object.create({code:'ETIMEDOUT',message:'inherited'});
 const proxy=new Proxy({},{get(){hooks++;throw Error('get')},getOwnPropertyDescriptor(){hooks++;throw Error('descriptor')}});
 const cases=[[false,'invalid failure detail'],[0,'invalid failure detail'],['','invalid failure detail'],[accessor,'own message'],[inherited,'invalid failure detail'],[proxy,'invalid failure detail']];
 for(let index=0;index<7;index++)for(const native of [0,7,256])for(const [failure,detail] of cases){
  const errors=[],reports=[];let calls=0,tick=0;
  const expected=native===7?7:1;
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status:native,error:failure,signal:'SIGTERM'}:{status:0},now:()=>tick++,log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),expected);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,expected);
  assert.equal(reports[0].stages[index].failureKind,'launch');
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+detail+')']);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(hooks,0);
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('simultaneous gate failure fields preserve diagnostic precedence and portable exit status',()=>{
 const cases=[
  [{error:Object.assign(Error('timed\n out'),{code:'ETIMEDOUT'}),signal:'ignored'},'timeout','timed\\u000a out'],
  [{error:Error('launch\r failed'),signal:'ignored'},'launch','launch\\u000d failed'],
  [{error:null,signal:'SIGTERM'},'signal','SIGTERM']
 ];
 for(let index=0;index<7;index++)for(const [fields,kind,detail] of cases)for(const [status,expected] of [[0,1],[7,7],[255,255],[256,1]]){
  let calls=0,tick=0;const errors=[],reports=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status,...fields}:{status:0},now:()=>tick++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),expected);
  assert.equal(calls,index+1);
  assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,expected);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(errors,['FAILED: '+reports[0].stages[index].name+' ('+detail+')']);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
});

test('combined failure and successful retry publish independent complete evidence',()=>{
 const cases=[
  [{error:Object.assign(Error('timeout\n'),{code:'ETIMEDOUT'}),signal:'SIGTERM',status:255},'timeout',255],
  [{error:Error('launch\r'),signal:'SIGTERM',status:256},'launch',1],
  [{signal:'SIGTERM',status:7},'signal',7],
  [{status:2},'exit',2],
 ];
 for(let index=0;index<7;index++)for(const [failure,kind,expected] of cases){
  let calls=0,tick=0;const reports=[],errors=[],logs=[];
  const options={now:()=>tick++,report:r=>reports.push(r),error:s=>errors.push(s),log:s=>logs.push(s)};
  assert.equal(runAcceptance({...options,runStage:()=>calls++===index?failure:{status:0}}),expected);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(errors.length,1);
  const failed=reports[0],saved=JSON.stringify(failed);
  assert.equal(failed.exitCode,expected);assert.equal(failed.stages[index].failureKind,kind);
  assert.deepEqual(failed.stages.map(s=>s.durationMs),[...Array(index+1).fill(1),...Array(6-index).fill(undefined)]);
  calls=0;tick=0;errors.length=0;logs.length=0;
  assert.equal(runAcceptance({...options,runStage:()=>{calls++;return {status:0}}}),0);
  assert.equal(calls,7);assert.equal(reports.length,2);assert.deepEqual(errors,[]);
  assert.equal(JSON.stringify(failed),saved);
  const success=reports[1];
  assert.notEqual(success.stages,failed.stages);
  assert.deepEqual(success,{schemaVersion:1,mode:'synthetic-offline',node:process.version,exitCode:0,
   stages:failed.stages.map(({name,timeoutMs})=>({name,timeoutMs,status:'pass',durationMs:1}))});
  assert.equal(logs.filter(s=>s.startsWith('PASS:')).length,1);
 }
});

test('consumer mutation and reentrant acceptance cannot contaminate later reports',()=>{
 for(let index=0;index<7;index++)for(const kind of ['timeout','launch','signal','exit']){
  const failure=kind==='timeout'?{error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})}:kind==='launch'?{error:Error('launch')}:kind==='signal'?{signal:'SIGTERM'}:{status:7};
  let calls=0,tick=0,nestedTick=0;const reports=[];const expected=kind==='exit'?7:1;
  const quiet={log:()=>{},error:()=>{}};
  const fresh=()=>runAcceptance({...quiet,now:()=>nestedTick++,runStage:()=>({status:0}),report:r=>reports.push(r)});
  assert.equal(runAcceptance({...quiet,now:()=>tick++,runStage:()=>calls++===index?failure:{status:0},report:r=>{
   assert.equal(r.stages[index].failureKind,kind);
   const metadata=r.stages.map(({name,timeoutMs})=>({name,timeoutMs}));
   r.stages[index].name='consumer mutation';r.stages.length=0;r.exitCode=0;
   assert.equal(fresh(),0);
   assert.deepEqual(reports[0].stages,metadata.map(s=>({...s,status:'pass',durationMs:1})));
  }}),expected);
  assert.equal(calls,index+1);
  const prior=JSON.stringify(reports[0]);
  assert.equal(fresh(),0);assert.equal(JSON.stringify(reports[0]),prior);
  assert.deepEqual(reports[1],reports[0]);assert.notEqual(reports[1].stages,reports[0].stages);
 }
});

test('mutating gate arguments cannot change later acceptance runs',()=>{
 const baseline=[],during=[],after=[],retained=[];
 const options={log:()=>{},error:()=>{}};
 assert.equal(runAcceptance({...options,runStage:(args,budget)=>{
  baseline.push([[...args],budget]);return {status:0};
 }}),0);
 assert.equal(runAcceptance({...options,runStage:(args,budget)=>{
  during.push([[...args],budget]);retained.push(args);
  args.splice(0,args.length,'--help');
  return {status:0};
 }}),0);
 assert.deepEqual(during,baseline);
 assert.equal(new Set(retained).size,7);
 for(const args of retained)args.length=0;
 assert.equal(runAcceptance({...options,runStage:(args,budget)=>{
  after.push([[...args],budget]);return {status:0};
 }}),0);
 assert.deepEqual(after,baseline);
 assert.equal(baseline.length,7);
});

test('mutating gate arguments before nested acceptance preserves both command sequences',()=>{
 const quiet={log:()=>{},error:()=>{}};
 const baseline=[];
 assert.equal(runAcceptance({...quiet,runStage:(args,budget)=>{baseline.push([[...args],budget]);return {status:0}}}),0);
 for(let index=0;index<baseline.length;index++){
  const outer=[],inner=[],reports=[];let tick=0,nestedTick=0;
  assert.equal(runAcceptance({...quiet,now:()=>tick++,report:r=>reports.push(r),runStage:(args,budget)=>{
   outer.push([[...args],budget]);
   if(outer.length===index+1){
    args.splice(0,args.length,'--help');
    assert.equal(runAcceptance({...quiet,now:()=>nestedTick++,report:r=>reports.push(r),runStage:(nested,limit)=>{
     inner.push([[...nested],limit]);nested.length=0;return {status:0};
    }}),0);
   }
   return {status:0};
  }}),0);
  assert.deepEqual(outer,baseline);assert.deepEqual(inner,baseline);
  assert.equal(reports.length,2);assert.deepEqual(reports[0],reports[1]);
  assert.notEqual(reports[0].stages,reports[1].stages);
 }
});

test('nested gate failures leave the outer successful acceptance evidence independent',()=>{
 for(let index=0;index<7;index++)for(const kind of ['timeout','launch','signal','exit']){
  const failure=kind==='timeout'?{error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})}:kind==='launch'?{error:Error('launch')}:kind==='signal'?{signal:'SIGTERM'}:{status:7};
  let outerCalls=0,innerCalls=0,outerTick=0,innerTick=0;const outerReports=[],innerReports=[],outerLogs=[];
  const result=runAcceptance({log:s=>outerLogs.push(s),error:()=>assert.fail('outer failure'),now:()=>outerTick++,report:r=>outerReports.push(r),runStage:()=>{
   if(outerCalls++===index){
    assert.equal(runAcceptance({log:()=>{},error:()=>{},now:()=>innerTick++,report:r=>innerReports.push(r),runStage:()=>innerCalls++===index?failure:{status:0}}),kind==='exit'?7:1);
    assert.equal(innerReports.length,1);
    assert.equal(innerReports[0].stages[index].failureKind,kind);
    assert.equal(innerReports[0].stages[index].status,'fail');
    innerReports[0].stages[index].name='consumer mutation';
    innerReports[0].stages.length=0;
   }
   return {status:0};
  }});
  assert.equal(result,0);assert.equal(outerCalls,7);assert.equal(innerCalls,index+1);
  assert.equal(outerReports.length,1);assert.equal(outerReports[0].exitCode,0);
  assert.equal(outerReports[0].stages.length,7);
  assert.equal(outerLogs.filter(s=>s.startsWith('PASS:')).length,1);
  assert.deepEqual(outerReports[0].stages.map(({status,durationMs})=>({status,durationMs})),Array.from({length:7},()=>({status:'pass',durationMs:1})));
  assert.ok(outerReports[0].stages.every(s=>!Object.hasOwn(s,'failureKind')&&s.name!=='consumer mutation'));
 }
});

test('nested failed acceptance cannot contaminate an outer successful report',()=>{
 for(let outerIndex=0;outerIndex<7;outerIndex++)for(let innerIndex=0;innerIndex<7;innerIndex++){
  let outerCalls=0,innerCalls=0,outerTick=0,innerTick=0;
  const outerReports=[],innerReports=[],outerErrors=[],innerErrors=[];
  const outerLogs=[],innerLogs=[];
  assert.equal(runAcceptance({now:()=>outerTick++,log:s=>outerLogs.push(s),error:s=>outerErrors.push(s),report:r=>outerReports.push(r),runStage:()=>{
   if(outerCalls++===outerIndex){
    assert.equal(runAcceptance({now:()=>innerTick++,log:s=>innerLogs.push(s),error:s=>innerErrors.push(s),report:r=>innerReports.push(r),runStage:()=>innerCalls++===innerIndex?{status:7}:{status:0}}),7);
   }
   return {status:0};
  }}),0);
  assert.equal(outerCalls,7);assert.equal(innerCalls,innerIndex+1);
  assert.equal(outerReports.length,1);assert.equal(innerReports.length,1);
  const outer=outerReports[0],inner=innerReports[0];
  assert.equal(outer.exitCode,0);assert.equal(inner.exitCode,7);
  assert.deepEqual(outer.stages.map(s=>s.status),Array(7).fill('pass'));
  assert.deepEqual(inner.stages.map(s=>s.status),[...Array(innerIndex).fill('pass'),'fail',...Array(6-innerIndex).fill('not_run')]);
  assert.deepEqual(outer.stages.map(s=>s.durationMs),Array(7).fill(1));
  assert.deepEqual(inner.stages.map(s=>s.durationMs),[...Array(innerIndex+1).fill(1),...Array(6-innerIndex).fill(undefined)]);
  assert.equal(inner.stages[innerIndex].failureKind,'exit');
  assert.ok(outer.stages.every(s=>!Object.hasOwn(s,'failureKind')));
  for(let i=0;i<7;i++)assert.notEqual(outer.stages[i],inner.stages[i]);
  assert.deepEqual(outerErrors,[]);assert.deepEqual(innerErrors,['FAILED: '+inner.stages[innerIndex].name+' (exit 7)']);
  assert.equal(outerLogs.filter(s=>s.startsWith('PASS:')).length,1);
  assert.equal(innerLogs.filter(s=>s.startsWith('PASS:')).length,0);
 }
});

test('nested invalid clocks cannot suppress or contaminate outer acceptance evidence',()=>{
 const quiet={log:()=>{},error:()=>{}};
 let baseline,tick=0;
 assert.equal(runAcceptance({...quiet,now:()=>tick++,runStage:()=>({status:0}),report:r=>baseline=r}),0);
 for(let outerIndex=0;outerIndex<7;outerIndex++)for(let innerIndex=0;innerIndex<7;innerIndex++){
  for(const phase of [0,1])for(const mode of ['nonfinite','throw']){
   let outerCalls=0,innerCalls=0,outerTick=0,innerTick=0,innerStatus;
   const outerReports=[],innerReports=[],outerErrors=[],innerErrors=[],outerLogs=[],innerLogs=[];
   const outerStatus=runAcceptance({now:()=>outerTick++,log:s=>outerLogs.push(s),error:s=>outerErrors.push(s),report:r=>outerReports.push(r),runStage:()=>{
    if(outerCalls++===outerIndex){
     innerStatus=runAcceptance({now:()=>{
      const read=innerTick++;
      if(read===2*innerIndex+phase){if(mode==='throw')throw Error('synthetic clock refusal');return NaN;}
      return 1000+read;
     },log:s=>innerLogs.push(s),error:s=>innerErrors.push(s),report:r=>innerReports.push(r),runStage:()=>{innerCalls++;return {status:0}}});
    }
    return {status:0};
   }});
   assert.equal(innerStatus,1);assert.equal(innerCalls,innerIndex+phase);
   assert.equal(innerTick,2*innerIndex+phase+1);
   assert.deepEqual(innerReports,[]);
   assert.deepEqual(innerErrors,['FAILED: '+baseline.stages[innerIndex].name+' (invalid monotonic clock)']);
   assert.equal(innerLogs.some(s=>s.startsWith('PASS:')),false);
   assert.equal(outerStatus,0);assert.equal(outerCalls,7);assert.equal(outerTick,14);
   assert.deepEqual(outerErrors,[]);assert.equal(outerLogs.filter(s=>s.startsWith('PASS:')).length,1);
   assert.deepEqual(outerReports,[baseline]);assert.notEqual(outerReports[0].stages,baseline.stages);
  }
 }
});

test('successful nested acceptance cannot mask the outer gate refusal',()=>{
 const quiet={log:()=>{},error:()=>{}};
 let baseline,tick=0;
 assert.equal(runAcceptance({...quiet,now:()=>tick++,runStage:()=>({status:0}),report:r=>baseline=r}),0);
 for(let index=0;index<7;index++)for(const [failure,kind,detail,exitCode] of [
  [{error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})},'timeout','timeout',1],
  [{error:Error('launch')},'launch','launch',1],
  [{signal:'SIGTERM'},'signal','SIGTERM',1],
  [{status:7},'exit','exit 7',7],
 ]){
  let outerTick=0,innerTick=0,outerCalls=0,innerCalls=0;
  const outerReports=[],innerReports=[],outerErrors=[],innerErrors=[],outerLogs=[],innerLogs=[];
  assert.equal(runAcceptance({now:()=>outerTick++,log:s=>outerLogs.push(s),error:s=>outerErrors.push(s),report:r=>outerReports.push(r),runStage:()=>{
   if(outerCalls++!==index)return {status:0};
   assert.equal(runAcceptance({now:()=>1000+innerTick++,log:s=>innerLogs.push(s),error:s=>innerErrors.push(s),report:r=>innerReports.push(r),runStage:()=>{innerCalls++;return {status:0}}}),0);
   assert.deepEqual(innerReports,[baseline]);
   innerReports[0].stages[index].name='nested consumer mutation';
   innerReports[0].stages[index].durationMs=999;
   return failure;
  }}),exitCode);
  assert.equal(outerCalls,index+1);assert.equal(innerCalls,7);
  assert.equal(outerTick,2*(index+1));assert.equal(innerTick,14);
  assert.deepEqual(outerReports,[{...baseline,exitCode,stages:baseline.stages.map((s,i)=>i<index?{...s}:i===index?{...s,status:'fail',failureKind:kind}:{name:s.name,timeoutMs:s.timeoutMs,status:'not_run'})}]);
  assert.deepEqual(outerErrors,['FAILED: '+baseline.stages[index].name+' ('+detail+')']);
  assert.deepEqual(innerErrors,[]);
  assert.equal(outerLogs.filter(s=>s.startsWith('PASS:')).length,0);
  assert.equal(innerLogs.filter(s=>s.startsWith('PASS:')).length,1);
 }
});

test('diagnostic callback reentry preserves the pending outer refusal',()=>{
 const quiet={log:()=>{},error:()=>{}};
 let tick=0,baseline;
 assert.equal(runAcceptance({...quiet,now:()=>tick++,runStage:()=>({status:0}),report:r=>baseline=r}),0);
 for(let index=0;index<7;index++)for(const innerExit of [0,9]){
  let outerTick=0,innerTick=0,outerCalls=0,innerCalls=0;
  const outerReports=[],innerReports=[],outerErrors=[],innerErrors=[],outerLogs=[];
  const exit=runAcceptance({now:()=>outerTick++,log:s=>outerLogs.push(s),report:r=>outerReports.push(r),
   runStage:()=>({status:outerCalls++===index?7:0}),error:s=>{
    outerErrors.push(s);
    assert.equal(outerReports.length,0);
    assert.equal(runAcceptance({log:()=>{},error:m=>innerErrors.push(m),now:()=>1000+innerTick++,
     runStage:()=>({status:++innerCalls===3?innerExit:0}),report:r=>innerReports.push(r)}),innerExit);
    assert.equal(innerReports.length,1);
    assert.equal(innerReports[0].exitCode,innerExit);
    assert.equal(innerCalls,innerExit?3:7);
    assert.equal(innerTick,innerExit?6:14);
    assert.equal(innerErrors.length,innerExit?1:0);
    innerReports[0].stages[0].name='mutated nested report';
    innerReports[0].stages[0].durationMs=999;
   }});
  assert.equal(exit,7);assert.equal(outerCalls,index+1);assert.equal(outerTick,2*(index+1));
  assert.deepEqual(outerErrors,['FAILED: '+baseline.stages[index].name+' (exit 7)']);
  assert.deepEqual(outerReports,[{...baseline,exitCode:7,stages:baseline.stages.map((s,i)=>i<index?{...s}:i===index?{...s,status:'fail',failureKind:'exit'}:{name:s.name,timeoutMs:s.timeoutMs,status:'not_run'})}]);
  assert.equal(outerLogs.some(s=>s.startsWith('PASS:')),false);
 }
});

test('logging callback reentry cannot corrupt unpublished outer acceptance evidence',()=>{
 const baselineLogs=[],baselineReports=[];
 let tick=0;
 const unexpected=m=>assert.fail(m);
 assert.equal(runAcceptance({now:()=>tick++,log:m=>baselineLogs.push(m),error:unexpected,
  runStage:()=>({status:0}),report:r=>baselineReports.push(structuredClone(r))}),0);
 assert.equal(baselineLogs.length,9);
 for(let at=0;at<baselineLogs.length;at++)for(const innerExit of [0,9]){
  let outerTick=0,innerTick=0,outerCalls=0,innerCalls=0;
  const logs=[],reports=[],innerReports=[],innerErrors=[];
  assert.equal(runAcceptance({now:()=>outerTick++,error:unexpected,report:r=>reports.push(r),
   runStage:()=>{outerCalls++;return {status:0}},log:m=>{
    logs.push(m);
    if(logs.length!==at+1)return;
    assert.equal(reports.length,0);
    assert.equal(runAcceptance({now:()=>1000+innerTick++,log:()=>{},error:s=>innerErrors.push(s),
     runStage:()=>({status:++innerCalls===3?innerExit:0}),report:r=>innerReports.push(r)}),innerExit);
    assert.equal(innerReports.length,1);
    assert.equal(innerReports[0].exitCode,innerExit);
    assert.equal(innerCalls,innerExit?3:7);
    assert.equal(innerTick,innerExit?6:14);
    assert.equal(innerErrors.length,innerExit?1:0);
    innerReports[0].stages[0].name='mutated nested report';
    innerReports[0].stages[0].durationMs=999;
   }}),0);
  assert.equal(outerCalls,7);assert.equal(outerTick,14);
  assert.deepEqual(logs,baselineLogs);
  assert.deepEqual(reports,baselineReports);
 }
});

test('invalid nested clock during logging leaves outer acceptance evidence intact',()=>{
 const baselineLogs=[],baselineReports=[];
 let tick=0;
 const unexpected=m=>assert.fail(m);
 assert.equal(runAcceptance({now:()=>tick++,log:m=>baselineLogs.push(m),error:unexpected,
  runStage:()=>({status:0}),report:r=>baselineReports.push(structuredClone(r))}),0);
 assert.equal(baselineLogs.length,9);
 for(let at=0;at<9;at++)for(let gate=0;gate<7;gate++)for(const phase of [0,1])for(const mode of ['throw','nan']){
  let outerTick=0,innerTick=0,outerCalls=0,innerCalls=0;
  const logs=[],reports=[],innerReports=[],innerErrors=[],innerLogs=[];
  assert.equal(runAcceptance({now:()=>outerTick++,error:unexpected,report:r=>reports.push(r),
   runStage:()=>{outerCalls++;return {status:0}},log:m=>{
    logs.push(m);
    if(logs.length!==at+1)return;
    assert.equal(reports.length,0);
    assert.equal(runAcceptance({now:()=>{
     const read=innerTick++;
     if(read===2*gate+phase){if(mode==='throw')throw Error('nested clock refusal');return NaN;}
     return 1000+read;
    },log:s=>innerLogs.push(s),error:s=>innerErrors.push(s),
     runStage:()=>{innerCalls++;return {status:0}},report:r=>innerReports.push(r)}),1);
    assert.equal(innerCalls,gate+phase);
    assert.equal(innerTick,2*gate+phase+1);
    assert.deepEqual(innerReports,[]);
    assert.deepEqual(innerErrors,['FAILED: '+baselineReports[0].stages[gate].name+' (invalid monotonic clock)']);
    assert.equal(innerLogs.some(s=>s.startsWith('PASS:')),false);
   }}),0);
  assert.equal(outerCalls,7);assert.equal(outerTick,14);
  assert.deepEqual(logs,baselineLogs);
  assert.deepEqual(reports,baselineReports);
 }
});

test('clock callback reentry preserves outer acceptance evidence',()=>{
 const baselineLogs=[],baselineReports=[];
 let tick=0;
 const unexpected=m=>assert.fail(m);
 assert.equal(runAcceptance({now:()=>tick++,log:m=>baselineLogs.push(m),error:unexpected,
  runStage:()=>({status:0}),report:r=>baselineReports.push(structuredClone(r))}),0);
 assert.equal(tick,14);
 for(let at=0;at<14;at++)for(const mode of ['success','exit','clock']){
  let outerTick=0,innerTick=0,outerCalls=0,innerCalls=0,innerExit;
  const logs=[],reports=[],errors=[],innerReports=[],innerErrors=[];
  const exit=runAcceptance({log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r),
   runStage:()=>{outerCalls++;return {status:0}},now:()=>{
    const read=outerTick++;
    if(read===at){
     innerExit=runAcceptance({now:()=>{const t=innerTick++;return mode==='clock'&&t===5?NaN:1000+t;},
      log:()=>{},error:m=>innerErrors.push(m),report:r=>innerReports.push(r),
      runStage:()=>({status:++innerCalls===3&&mode==='exit'?9:0})});
     if(innerReports.length){
      innerReports[0].stages[0].name='mutated nested clock report';
      innerReports[0].stages[0].durationMs=999;
     }
    }
    return read;
   }});
  assert.equal(exit,0);assert.equal(outerTick,14);assert.equal(outerCalls,7);
  assert.deepEqual(errors,[]);assert.deepEqual(logs,baselineLogs);assert.deepEqual(reports,baselineReports);
  assert.equal(innerExit,mode==='success'?0:mode==='exit'?9:1);
  assert.equal(innerCalls,mode==='success'?7:3);assert.equal(innerTick,mode==='success'?14:6);
  assert.equal(innerReports.length,mode==='clock'?0:1);
  assert.deepEqual(innerErrors,mode==='success'?[]:['FAILED: '+baselineReports[0].stages[2].name+' ('+(mode==='clock'?'invalid monotonic clock':'exit 9')+')']);
 }
});

test('clock callback reentry cannot replace a pending outer refusal',()=>{
 for(let gate=0;gate<7;gate++){
  let tick=0,calls=0;
  const baselineLogs=[],baselineErrors=[],baselineReports=[];
  assert.equal(runAcceptance({now:()=>tick++,log:m=>baselineLogs.push(m),error:m=>baselineErrors.push(m),
   runStage:()=>({status:calls++===gate?17:0}),report:r=>baselineReports.push(structuredClone(r))}),17);
  assert.equal(tick,2*(gate+1));assert.equal(calls,gate+1);
  for(let at=0;at<tick;at++)for(const mode of ['success','exit','clock']){
   let outerTick=0,outerCalls=0,innerTick=0,innerCalls=0,innerExit;
   const logs=[],errors=[],reports=[],innerErrors=[],innerReports=[];
   assert.equal(runAcceptance({log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r),
    runStage:()=>({status:outerCalls++===gate?17:0}),now:()=>{
     const read=outerTick++;
     if(read===at){
      innerExit=runAcceptance({log:()=>{},error:m=>innerErrors.push(m),report:r=>innerReports.push(r),
       now:()=>{const t=innerTick++;return mode==='clock'&&t===5?NaN:1000+t;},
       runStage:()=>({status:++innerCalls===3&&mode==='exit'?9:0})});
      if(innerReports.length){innerReports[0].stages[0].name='mutated nested report';innerReports[0].stages[0].durationMs=999;}
     }
     return read;
    }}),17);
   assert.equal(outerTick,tick);assert.equal(outerCalls,calls);
   assert.deepEqual(logs,baselineLogs);assert.deepEqual(errors,baselineErrors);assert.deepEqual(reports,baselineReports);
   assert.equal(innerExit,mode==='success'?0:mode==='exit'?9:1);
   assert.equal(innerCalls,mode==='success'?7:3);assert.equal(innerTick,mode==='success'?14:6);
   assert.equal(innerReports.length,mode==='clock'?0:1);
   assert.deepEqual(innerErrors,mode==='success'?[]:['FAILED: simulation ('+(mode==='clock'?'invalid monotonic clock':'exit 9')+')']);
  }
 }
});

test('nested acceptance cannot turn an invalid outer clock into published evidence',()=>{
 for(let at=0;at<14;at++)for(const bad of ['throw','nan','backward'])for(const nestedCode of [0,9]){
  const invalid=()=>{if(bad==='throw')throw Error('outer clock failed');return bad==='nan'?NaN:-1;};
  function execute(reenter){
   let ticks=0,calls=0,nestedCalls=0,innerExit,innerTick;
   const logs=[],errors=[],reports=[],innerReports=[];
   const exit=runAcceptance({log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r),
    runStage:()=>{calls++;return {status:0}},now:()=>{
     const read=ticks++;
     if(read!==at)return read;
     if(reenter){
      innerTick=1000;
      innerExit=runAcceptance({log:()=>{},error:()=>{},now:()=>innerTick++,
       runStage:()=>({status:++nestedCalls===3?nestedCode:0}),report:r=>innerReports.push(r)});
      if(innerReports[0]?.stages?.[0])innerReports[0].stages[0].name='nested mutation';
     }
     return invalid();
    }});
   // Clock exceptions are intentionally swallowed by runAcceptance. Assertions
   // inside now() would therefore be indistinguishable from an invalid clock.
   if(reenter){
    assert.equal(innerExit,nestedCode);
    assert.equal(innerReports.length,1);
    assert.equal(innerReports[0].exitCode,nestedCode);
    assert.equal(nestedCalls,nestedCode?3:7);
    assert.equal(innerTick,nestedCode?1006:1014);
    assert.equal(innerReports[0].stages[0].name,'nested mutation');
   }
   return {exit,ticks,calls,logs,errors,reports};
  }
  const baseline=execute(false),actual=execute(true);
  assert.deepEqual(actual,baseline);
  assert.equal(actual.exit,1);
  assert.equal(actual.ticks,at+1);
  assert.equal(actual.calls,Math.ceil(at/2));
  assert.deepEqual(actual.reports,[]);
  assert.equal(actual.errors.length,1);
  assert.match(actual.errors[0],/\(invalid monotonic clock\)$/);
  assert.equal(actual.logs.some(m=>m.startsWith('PASS:')),false);
  let recoveryTick=0;
  const recovery=[];
  assert.equal(runAcceptance({log:()=>{},error:m=>assert.fail(m),now:()=>recoveryTick++,
   runStage:()=>({status:0}),report:r=>recovery.push(r)}),0);
  assert.equal(recovery.length,1);
  assert.equal(recovery[0].stages.length,7);
  assert.equal(recovery[0].stages.every(s=>s.status==='pass'&&s.durationMs===1),true);
 }
});

test('independent invalid clocks suppress both nested and outer evidence',()=>{
 const invalidModes=['throw','nan','backward'];
 function execute(at,bad,reenter){
  let ticks=0,calls=0;
  const logs=[],errors=[],reports=[];
  const exit=runAcceptance({log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r),
   runStage:()=>{calls++;return {status:0}},now:()=>{
    const read=ticks++;
    if(read!==at)return read;
    reenter?.();
    if(bad==='throw')throw Error('clock failed');
    return bad==='nan'?NaN:-1;
   }});
  return {exit,ticks,calls,logs,errors,reports};
 }
 function checkRefusal(result,at){
  assert.equal(result.exit,1);
  assert.equal(result.ticks,at+1);
  assert.equal(result.calls,Math.ceil(at/2));
  assert.deepEqual(result.reports,[]);
  assert.equal(result.errors.length,1);
  assert.match(result.errors[0],/\(invalid monotonic clock\)$/);
  assert.equal(result.logs.some(m=>m.startsWith('PASS:')),false);
 }
 for(let outerAt=0;outerAt<14;outerAt++)for(const outerBad of invalidModes){
  const outerBaseline=execute(outerAt,outerBad);
  checkRefusal(outerBaseline,outerAt);
  for(let innerAt=0;innerAt<14;innerAt++)for(const innerBad of invalidModes){
   const innerBaseline=execute(innerAt,innerBad);
   let inner;
   const outer=execute(outerAt,outerBad,()=>{inner=execute(innerAt,innerBad)});
   // Assertions must remain outside the clock callback, which catches exceptions.
   checkRefusal(inner,innerAt);
   checkRefusal(outer,outerAt);
   assert.deepEqual(inner,innerBaseline);
   assert.deepEqual(outer,outerBaseline);
   let ticks=0;
   const recovery=[];
   assert.equal(runAcceptance({log:()=>{},error:m=>assert.fail(m),now:()=>ticks++,
    runStage:()=>({status:0}),report:r=>recovery.push(r)}),0);
   assert.equal(ticks,14);
   assert.equal(recovery.length,1);
   assert.equal(recovery[0].stages.length,7);
   assert.ok(recovery[0].stages.every(s=>s.status==='pass'&&s.durationMs===1));
  }
 }
});

test('rounded stage durations accept the safe integer boundary and refuse overflow at every gate',()=>{
 const limit=Number.MAX_SAFE_INTEGER;
 for(let index=0;index<7;index++)for(const duration of [limit,limit+1]){
  const ticks=Array.from({length:14},(_,i)=>i<=2*index?0:duration);
  let reads=0,calls=0;
  const logs=[],errors=[],reports=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>{calls++;return {status:0}},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  if(duration===limit){
   assert.equal(exit,0);assert.equal(calls,7);assert.equal(reads,14);
   assert.deepEqual(errors,[]);assert.equal(reports.length,1);
   assert.deepEqual(reports[0].stages.map(s=>s.durationMs),Array.from({length:7},(_,i)=>i===index?limit:0));
   assert.ok(reports[0].stages.every(s=>s.status==='pass'));
  }else{
   assert.equal(exit,1);assert.equal(calls,index+1);assert.equal(reads,2*index+2);
   assert.deepEqual(reports,[]);assert.equal(errors.length,1);
   assert.match(errors[0],/invalid monotonic clock/);
   assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  }
 }
});

test('runner rounds fractional elapsed durations at each gate independently of absolute clock values',()=>{
 for(let index=0;index<7;index++)for(const start of [0.25,1024.75])for(const [elapsed,rounded] of [[0,0],[0.25,0],[0.5,1],[0.75,1],[1.25,1],[1.5,2],[1.75,2]]){
  for(const code of [0,17]){
   const ticks=Array.from({length:14},(_,i)=>start+(i<=2*index?0:elapsed));
   let reads=0,calls=0;
   const reports=[],errors=[];
   const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:calls++===index?code:0}),
    log:()=>{},error:m=>errors.push(m),report:r=>reports.push(r)});
   assert.equal(exit,code);
   assert.equal(calls,code?index+1:7);assert.equal(reads,2*calls);
   assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
   assert.equal(errors.length,code?1:0);
   assert.deepEqual(reports[0].stages.map(s=>s.durationMs),
    Array.from({length:7},(_,i)=>code&&i>index?undefined:i===index?rounded:0));
   assert.ok(reports[0].stages.slice(calls).every(s=>!Object.hasOwn(s,'durationMs')));
  }
 }
});

test('safe duration boundary preserves gate failure but overflow suppresses its evidence',()=>{
 const limit=Number.MAX_SAFE_INTEGER;
 for(let index=0;index<7;index++)for(const duration of [limit,limit+1]){
  const ticks=Array.from({length:14},(_,i)=>i<=2*index?0:duration);
  let reads=0,calls=0;
  const logs=[],errors=[],reports=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:calls++===index?9:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(calls,index+1);assert.equal(reads,2*index+2);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);assert.equal(errors.length,1);
  if(duration===limit){
   assert.equal(exit,9);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,9);
   assert.deepEqual(reports[0].stages.map(s=>s.status),Array.from({length:7},(_,i)=>i<index?'pass':i===index?'fail':'not_run'));
   assert.equal(reports[0].stages[index].durationMs,limit);
   assert.equal(reports[0].stages[index].failureKind,'exit');assert.match(errors[0],/\(exit 9\)$/);
  }else{
   assert.equal(exit,1);assert.deepEqual(reports,[]);assert.match(errors[0],/invalid monotonic clock/);
  }
 }
});

test('finite absolute clock readings beyond safe integer range retain safe elapsed durations',()=>{
 // At these magnitudes the smallest representable positive increments differ.
 const cases=[[2**53,2],[2**54,4],[2**60,256],[Number.MAX_VALUE,0]];
 for(let index=0;index<7;index++)for(const [start,elapsed] of cases)for(const code of [0,19]){
  const ticks=Array.from({length:14},(_,i)=>i<=2*index?start:start+elapsed);
  let reads=0,calls=0;
  const logs=[],errors=[],reports=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:calls++===index?code:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(exit,code);assert.equal(calls,code?index+1:7);assert.equal(reads,2*calls);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.equal(errors.length,code?1:0);assert.equal(logs.some(m=>m.startsWith('PASS:')),code===0);
  assert.deepEqual(reports[0].stages.map(s=>s.durationMs),
   Array.from({length:7},(_,i)=>code&&i>index?undefined:i===index?elapsed:0));
  assert.deepEqual(reports[0].stages.map(s=>s.status),
   Array.from({length:7},(_,i)=>code&&i>=index?i===index?'fail':'not_run':'pass'));
 }
});

test('large inter-gate clock gaps are not gate durations but backward jumps still fail closed',()=>{
 for(let index=1;index<7;index++)for(const high of [2**53,2**60,Number.MAX_VALUE])for(const backward of [false,true]){
  const ticks=Array.from({length:14},(_,i)=>i<2*index?(backward?high:0):(backward?0:high));
  const reports=[],errors=[],logs=[];let reads=0,calls=0;
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>{calls++;return {status:0}},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(exit,backward?1:0);
  assert.equal(calls,backward?index:7);assert.equal(reads,backward?2*index+1:14);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),!backward);
  if(backward){
   assert.deepEqual(reports,[]);
   assert.equal(errors.length,1);assert.match(errors[0],/invalid monotonic clock/);
  }else{
   assert.deepEqual(errors,[]);assert.equal(reports.length,1);
   assert.equal(reports[0].exitCode,0);
   assert.deepEqual(reports[0].stages.map(s=>[s.status,s.durationMs]),Array.from({length:7},()=>['pass',0]));
  }
 }
});

test('runner rounds representable durations immediately around half-integer boundaries',()=>{
 const cases=[[0.5-2**-54,0],[0.5,1],[0.5+2**-53,1],
  [1.5-2**-52,1],[1.5,2],[1.5+2**-52,2],[Number.MIN_VALUE,0]];
 for(let index=0;index<7;index++)for(const [elapsed,rounded] of cases)for(const code of [0,17]){
  const ticks=Array.from({length:14},(_,i)=>i<=2*index?0:elapsed);
  let reads=0,calls=0;
  const reports=[],errors=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:calls++===index?code:0}),
   log:()=>{},error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(exit,code);assert.equal(calls,code?index+1:7);assert.equal(reads,2*calls);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.equal(errors.length,code?1:0);
  assert.deepEqual(reports[0].stages.map(s=>s.durationMs),
   Array.from({length:7},(_,i)=>code&&i>index?undefined:i===index?rounded:0));
  assert.ok(reports[0].stages.slice(calls).every(s=>!Object.hasOwn(s,'durationMs')));
 }
});

test('submillisecond backward clock steps fail before rounding and allow recovery',()=>{
 const pairs=[[Number.MIN_VALUE,0],[0.5,0.5-2**-54],[1,1-2**-53],[2**40,2**40-2**-13]];
 for(let at=1;at<14;at++)for(const [high,low] of pairs)for(const code of at%2?[0,17]:[0]){
  const ticks=Array.from({length:14},(_,i)=>i<at?high:low);
  let reads=0,calls=0;
  const reports=[],errors=[],logs=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:calls++===Math.floor(at/2)?code:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(exit,1);assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.equal(errors.length,1);
  assert.match(errors[0],/\(invalid monotonic clock\)$/);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  let retryReads=0;
  const retry=[];
  assert.equal(runAcceptance({now:()=>retryReads++,runStage:()=>({status:0}),log:()=>{},
   error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&s.durationMs===1));
 }
});

test('clock reads reject coercible objects without executing caller hooks',()=>{
 for(let at=0;at<14;at++)for(const kind of ['boxed','object','proxy','revoked'])for(const fail of at%2?[false,true]:[false]){
  let hooks=0,reads=0,calls=0;
  const poison=()=>{hooks++;throw Error('clock coercion')};
  const boxed=Object.defineProperty(new Number(at),Symbol.toPrimitive,{get:poison});
  const object={get valueOf(){return poison()},get toString(){return poison()},get [Symbol.toPrimitive](){return poison()}};
  const proxy=new Proxy({}, {get:poison,getPrototypeOf:poison,getOwnPropertyDescriptor:poison});
  const revoked=Proxy.revocable({},{});revoked.revoke();
  const invalid={boxed,object,proxy,revoked:revoked.proxy}[kind];
  const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>{const tick=reads++;return tick===at?invalid:tick},
   runStage:()=>({status: calls++===Math.floor(at/2)&&fail?17:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),1);
  assert.equal(hooks,0);assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.equal(errors.length,1);assert.match(errors[0],/invalid monotonic clock/);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
 }
});

test('clock rejects nonnumeric primitive readings at every boundary and permits a fresh retry',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let at=0;at<14;at++)for(const invalid of [null,false,true,'',' ','0','0x10'])for(const fail of at%2?[false,true]:[false]){
  let reads=0,calls=0;
  const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>{const tick=reads++;return tick===at?invalid:tick},
   runStage:()=>({status:calls++===Math.floor(at/2)&&fail?17:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),1);
  assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.deepEqual(errors,['FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  let tick=0;
  const retry=[];
  assert.equal(runAcceptance({now:()=>tick++,runStage:()=>({status:0}),log:()=>{},error:()=>{},report:r=>retry.push(r)}),0);
  assert.equal(tick,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&s.durationMs===1));
 }
});

test('clock rejects remaining nonnumeric primitives and callable objects without invoking hooks',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let at=0;at<14;at++)for(const kind of ['undefined','symbol','bigint','function','callable-proxy','revoked-callable'])for(const fail of at%2?[false,true]:[false]){
  let hooks=0,reads=0,calls=0;
  const poison=()=>{hooks++;throw Error('clock hook')};
  const callable=Object.defineProperty(poison,Symbol.toPrimitive,{get:poison});
  const proxy=new Proxy(callable,{get:poison,apply:poison,getPrototypeOf:poison});
  const revoked=Proxy.revocable(callable,{});revoked.revoke();
  const invalid={undefined:undefined,symbol:Symbol('clock'),bigint:1n,function:callable,'callable-proxy':proxy,'revoked-callable':revoked.proxy}[kind];
  const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>{const tick=reads++;return tick===at?invalid:tick},
   runStage:()=>({status:calls++===Math.floor(at/2)&&fail?17:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),1);
  assert.equal(hooks,0);assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.deepEqual(errors,['FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  let tick=0;const retry=[];
  assert.equal(runAcceptance({now:()=>tick++,runStage:()=>({status:0}),log:()=>{},error:()=>{},report:r=>retry.push(r)}),0);
  assert.equal(tick,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&s.durationMs===1));
 }
});

test('every gate canonicalizes signed-zero duration even when the gate fails',()=>{
 const outcomes=[
  [{status:0},0,undefined],
  [{status:17},17,'exit'],
  [{status:null,signal:'SIGTERM'},1,'signal'],
  [{status:null,error:Error('launch failure')},1,'launch'],
  [{status:null,error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})},1,'timeout']
 ];
 for(let index=0;index<7;index++)for(const [result,code,kind] of outcomes){
  // Only the selected gate ends at -0 after starting at +0.
  const ticks=Array.from({length:14},(_,i)=>i===2*index+1?-0:0);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===index?result:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(exit,code);
  assert.equal(calls,code?index+1:7);assert.equal(reads,2*calls);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.equal(errors.length,code?1:0);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),code===0);
  for(const [i,stage] of reports[0].stages.entries()){
   assert.equal(stage.status,code&&i>=index?i===index?'fail':'not_run':'pass');
   if(i<calls)assert.equal(Object.is(stage.durationMs,0),true);
   else assert.equal(Object.hasOwn(stage,'durationMs'),false);
   assert.equal(stage.failureKind,i===index?kind:undefined);
  }
 }
});

test('signed-zero clock transitions across gate boundaries preserve canonical elapsed evidence',()=>{
 for(let boundary=0;boundary<13;boundary++)for(const first of [0,-0])for(const second of [0,-0]){
  const ticks=Array.from({length:14},(_,i)=>i<=boundary?first:second);
  let reads=0,calls=0;const reports=[],errors=[];
  const code=runAcceptance({now:()=>ticks[reads++],runStage:()=>{calls++;return {status:0}},
   log:()=>{},error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(code,0);assert.equal(reads,14);assert.equal(calls,7);
  assert.equal(errors.length,0);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,0);
  for(const stage of reports[0].stages){
   assert.equal(stage.status,'pass');
   assert.equal(Object.is(stage.durationMs,0),true);
  }
 }
});

test('signed-zero boundary transitions preserve fail-fast evidence',()=>{
 const outcomes=[
  [{status:7},7,'exit','exit 7'],
  [{status:null,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:null,error:{message:'launch'}},1,'launch','launch'],
  [{status:null,error:{code:'ETIMEDOUT',message:'deadline'}},1,'timeout','deadline']
 ];
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let boundary=0;boundary<13;boundary++)for(const first of [0,-0])for(const second of [0,-0])for(const [failure,expected,kind,detail] of outcomes){
  const failed=Math.floor((boundary+1)/2);
  const ticks=Array.from({length:14},(_,i)=>i<=boundary?first:second);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const code=runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===failed?failure:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(code,expected);assert.equal(reads,2*(failed+1));assert.equal(calls,failed+1);
  assert.deepEqual(errors,['FAILED: '+names[failed]+' ('+detail+')']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,expected);
  assert.deepEqual(reports[0].stages.map(s=>s.name),names);
  for(const [i,stage] of reports[0].stages.entries()){
   assert.equal(stage.status,i<failed?'pass':i===failed?'fail':'not_run');
   if(i<=failed)assert.equal(Object.is(stage.durationMs,0),true);
   else assert.equal(Object.hasOwn(stage,'durationMs'),false);
   if(i===failed)assert.equal(stage.failureKind,kind);
   else assert.equal(Object.hasOwn(stage,'failureKind'),false);
  }
 }
});

test('negative subnormal clock readings cannot masquerade as signed zero',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let at=0;at<14;at++)for(const zero of [0,-0])for(const fail of at%2?[false,true]:[false]){
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const code=runAcceptance({now:()=>reads++===at?-Number.MIN_VALUE:zero,
   runStage:()=>({status:calls++===Math.floor(at/2)&&fail?17:0}),
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  assert.equal(code,1);assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.equal(errors.length,1);assert.equal(errors[0],'FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)');
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  const retry=[];let retryReads=0;
  assert.equal(runAcceptance({now:()=>{retryReads++;return zero},runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);
  assert.deepEqual(retry[0].stages.map(s=>s.name),names);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)));
 }
});

test('positive subnormal clock transitions retain exact rounded evidence and gate failures',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let at=0;at<14;at++)for(const zero of [0,-0])for(const outcome of ['pass','exit','signal','launch','timeout']){
  const gate=Math.floor(at/2),ticks=Array.from({length:14},(_,i)=>i<at?zero:Number.MIN_VALUE);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const failure={exit:{status:17},signal:{status:null,signal:'SIGTERM'},launch:{status:null,error:Error('launch')},timeout:{status:null,error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})}};
  const code=runAcceptance({now:()=>ticks[reads++],
   runStage:()=>calls++===gate&&outcome!=='pass'?failure[outcome]:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)});
  const passing=outcome==='pass';
  assert.equal(code,passing?0:outcome==='exit'?17:1);
  assert.equal(reads,passing?14:2*(gate+1));assert.equal(calls,passing?7:gate+1);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.deepEqual(reports[0].stages.map(s=>s.name),names);
  for(const [i,stage] of reports[0].stages.entries()){
   assert.equal(stage.status,passing||i<gate?'pass':i===gate?'fail':'not_run');
   if(passing||i<=gate)assert.ok(Object.is(stage.durationMs,0));
   else assert.equal(Object.hasOwn(stage,'durationMs'),false);
   if(!passing&&i===gate)assert.equal(stage.failureKind,outcome);
   else assert.equal(Object.hasOwn(stage,'failureKind'),false);
  }
  const detail={exit:'exit 17',signal:'SIGTERM',launch:'launch',timeout:'timeout'};
  assert.deepEqual(errors,passing?[]:['FAILED: '+names[gate]+' ('+detail[outcome]+')']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),passing);
 }
});

test('strictly positive subnormal decreases invalidate evidence before rounding',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const unit=Number.MIN_VALUE;
 const pairs=[[2*unit,unit],[3*unit,2*unit],[(2**52-1)*unit,(2**52-2)*unit]];
 const outcomes=[{status:0},{status:17},{status:null,signal:'SIGTERM'},{status:null,error:Error('launch')},{status:null,error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})}];
 for(let at=1;at<14;at++)for(const [high,low] of pairs)for(const outcome of at%2?outcomes:[outcomes[0]]){
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const ticks=Array.from({length:14},(_,i)=>i<at?high:low);
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===Math.floor(at/2)?outcome:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),1);
  assert.equal(reads,at+1);assert.equal(calls,Math.ceil(at/2));
  assert.deepEqual(reports,[]);assert.deepEqual(errors,['FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>retryReads++<at?low:high,runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.deepEqual(retry[0].stages.map(s=>s.name),names);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('clock ordering remains exact across the normal and subnormal boundary',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const normal=2**-1022,sub=normal-Number.MIN_VALUE;
 assert.ok(sub>0&&sub<normal);
 for(let at=1;at<14;at++){
  for(const descending of [true,false]){
   let reads=0,calls=0;const reports=[],errors=[],logs=[];
   const ticks=Array.from({length:14},(_,i)=>(i<at)===descending?normal:sub);
   const exit=runAcceptance({now:()=>ticks[reads++],runStage:()=>{calls++;return {status:0}},
    report:r=>reports.push(r),error:m=>errors.push(m),log:m=>logs.push(m)});
   assert.equal(exit,descending?1:0);
   assert.equal(reads,descending?at+1:14);
   assert.equal(calls,descending?Math.ceil(at/2):7);
   assert.deepEqual(errors,descending?['FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)']:[]);
   assert.equal(logs.some(m=>m.startsWith('PASS:')),!descending);
   if(descending)assert.deepEqual(reports,[]);
   else{
    assert.equal(reports.length,1);assert.equal(reports[0].exitCode,0);
    assert.deepEqual(reports[0].stages.map(x=>x.name),names);
    assert.ok(reports[0].stages.every(x=>x.status==='pass'&&Object.is(x.durationMs,0)));
   }
  }
 }
});

test('normal boundary clock reversal supersedes a concurrent stage failure',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const high=2**-1022,low=high-Number.MIN_VALUE;
 const outcomes=[{status:17},{status:null,signal:'SIGTERM'},{status:null,error:Error('launch')},{status:null,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})}];
 for(let gate=0;gate<7;gate++)for(const outcome of outcomes){
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  const at=2*gate+1;
  assert.equal(runAcceptance({now:()=>reads++<at?high:low,runStage:()=>calls++===gate?outcome:{status:0},
   report:r=>reports.push(r),error:m=>errors.push(m),log:m=>logs.push(m)}),1);
  assert.equal(reads,at+1);assert.equal(calls,gate+1);
  assert.deepEqual(reports,[]);assert.deepEqual(errors,['FAILED: '+names[gate]+' (invalid monotonic clock)']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>retryReads++<at?low:high,runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.deepEqual(retry[0].stages.map(s=>s.name),names);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('ascending normal boundary preserves exact failure evidence and fresh recovery',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const high=2**-1022,low=high-Number.MIN_VALUE;
 const outcomes=[
  [{status:17},17,'exit','exit 17'],
  [{status:null,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:null,error:Error('launch')},1,'launch','launch'],
  [{status:null,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},1,'timeout','deadline']
 ];
 for(let at=1;at<14;at++)for(const [outcome,code,kind,detail] of outcomes){
  const gate=Math.floor(at/2);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>reads++<at?low:high,runStage:()=>calls++===gate?outcome:{status:0},
   report:r=>reports.push(r),error:m=>errors.push(m),log:m=>logs.push(m)}),code);
  assert.equal(reads,2*(gate+1));assert.equal(calls,gate+1);
  assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+detail+')']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  assert.deepEqual(reports[0].stages.map(s=>s.name),names);
  for(const [i,s] of reports[0].stages.entries()){
   assert.equal(s.status,i<gate?'pass':i===gate?'fail':'not_run');
   assert.equal(Object.hasOwn(s,'durationMs'),i<=gate);
   if(i<=gate)assert.ok(Object.is(s.durationMs,0));
   assert.equal(Object.hasOwn(s,'failureKind'),i===gate);
   if(i===gate)assert.equal(s.failureKind,kind);
  }
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>retryReads++<at?low:high,runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.deepEqual(retry[0].stages.map(s=>s.name),names);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('half-integer duration boundaries preserve signal and error evidence',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const cases=[[0.5-2**-54,0],[0.5,1],[0.5+2**-53,1],[1.5-2**-52,1],[1.5,2],[1.5+2**-52,2]];
 const outcomes=[
  [{status:null,signal:'SIGTERM'},'signal','SIGTERM'],
  [{status:null,error:Error('launch')},'launch','launch'],
  [{status:null,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},'timeout','deadline']
 ];
 for(let gate=0;gate<7;gate++)for(const [elapsed,rounded] of cases)for(const [outcome,kind,detail] of outcomes){
  const ticks=Array.from({length:14},(_,i)=>i<=2*gate?0:elapsed);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===gate?outcome:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),1);
  assert.equal(calls,gate+1);assert.equal(reads,2*calls);
  assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+detail+')']);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.name),names);
  for(const [i,s] of reports[0].stages.entries()){
   assert.equal(s.status,i<gate?'pass':i===gate?'fail':'not_run');
   assert.equal(Object.hasOwn(s,'durationMs'),i<=gate);
   if(i<=gate)assert.ok(Object.is(s.durationMs,i===gate?rounded:0));
   assert.equal(Object.hasOwn(s,'failureKind'),i===gate);
   if(i===gate)assert.equal(s.failureKind,kind);
  }
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>ticks[retryReads++],runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);
  assert.ok(retry[0].stages.every((s,i)=>s.status==='pass'&&Object.is(s.durationMs,i===gate?rounded:0)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('safe duration boundary preserves every diagnostic category or suppresses unsafe evidence',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const limit=Number.MAX_SAFE_INTEGER;
 const outcomes=[
  [{status:255},255,'exit','exit 255'],
  [{status:null,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:null,error:Error('launch')},1,'launch','launch'],
  [{status:null,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},1,'timeout','deadline'],
  [{status:255,signal:'SIGTERM',error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},255,'timeout','deadline'],
  [{status:17,signal:'SIGTERM',error:Error('launch')},17,'launch','launch'],
  [{status:0,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:256,signal:'SIGTERM',error:Error('launch')},1,'launch','launch']
 ];
 // Offset clocks distinguish elapsed duration from the absolute end reading.
 for(let gate=0;gate<7;gate++)for(const [start,end,safe] of [[1,2**53,true],[1,2**53+2,false],[0,limit,true],[0,limit+1,false]])for(const [outcome,code,kind,detail] of outcomes){
  const ticks=Array.from({length:14},(_,i)=>i<=2*gate?start:end);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===gate?outcome:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),safe?code:1);
  assert.equal(calls,gate+1);assert.equal(reads,2*calls);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+(safe?detail:'invalid monotonic clock')+')']);
  if(safe){
   assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
   assert.deepEqual(reports[0].stages.map(s=>s.name),names);
   for(const [i,s] of reports[0].stages.entries()){
    assert.equal(s.status,i<gate?'pass':i===gate?'fail':'not_run');
    assert.equal(Object.hasOwn(s,'durationMs'),i<=gate);
    if(i<=gate)assert.ok(Object.is(s.durationMs,i===gate?limit:0));
    assert.equal(Object.hasOwn(s,'failureKind'),i===gate);
    if(i===gate)assert.equal(s.failureKind,kind);
   }
  }else assert.deepEqual(reports,[]);
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>retryReads++,runStage:()=>({status:0}),
   log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&s.durationMs===1&&!Object.hasOwn(s,'failureKind')));
 }
});

test('large inter-gate gaps preserve exact failure evidence and do not count as gate duration',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const outcomes=[
  [{status:17},17,'exit','exit 17'],
  [{status:null,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:255,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},255,'timeout','deadline'],
  [{status:0,error:Error('launch'),signal:'SIGTERM'},1,'launch','launch']
 ];
 for(let gate=1;gate<7;gate++)for(const high of [2**53,2**60,Number.MAX_VALUE])for(const [outcome,code,kind,detail] of outcomes){
  const ticks=Array.from({length:14},(_,i)=>i<2*gate?0:high);
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===gate?outcome:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),code);
  assert.equal(calls,gate+1);assert.equal(reads,2*calls);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+detail+')']);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
  for(const [i,s] of reports[0].stages.entries()){
   assert.equal(s.name,names[i]);assert.equal(s.status,i<gate?'pass':i===gate?'fail':'not_run');
   assert.equal(Object.hasOwn(s,'durationMs'),i<=gate);
   if(i<=gate)assert.ok(Object.is(s.durationMs,0));
   assert.equal(Object.hasOwn(s,'failureKind'),i===gate);
   if(i===gate)assert.equal(s.failureKind,kind);
  }
  let retryReads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>ticks[retryReads++],runStage:()=>({status:0}),log:()=>{},
   error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(retryReads,14);assert.equal(retry.length,1);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('large inter-gate gaps preserve distinct nonzero durations and failure evidence',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const outcomes=[
  [{status:17},17,'exit','exit 17'],
  [{status:null,signal:'SIGTERM'},1,'signal','SIGTERM'],
  [{status:255,error:Object.assign(Error('deadline'),{code:'ETIMEDOUT'})},255,'timeout','deadline'],
  [{status:0,error:Error('launch'),signal:'SIGTERM'},1,'launch','launch']
 ];
 for(let gate=1;gate<7;gate++)for(const high of [2**53,2**60])for(const [outcome,exit,kind,detail] of outcomes){
  const ulp=high===2**53?2:256;
  const ticks=Array.from({length:14},(_,i)=>{
   const j=Math.floor(i/2);
   return j<gate?j*16+(i%2?j+1:0):high+(j-gate)*16*ulp+(i%2?(j+1)*ulp:0);
  });
  const duration=i=>i<gate?i+1:(i+1)*ulp;
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===gate?outcome:{status:0},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),exit);
  assert.equal(calls,gate+1);assert.equal(reads,2*calls);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
  assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+detail+')']);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,exit);
  for(const [i,s] of reports[0].stages.entries()){
   assert.equal(s.name,names[i]);assert.equal(s.status,i<gate?'pass':i===gate?'fail':'not_run');
   assert.equal(Object.hasOwn(s,'durationMs'),i<=gate);
   if(i<=gate)assert.equal(s.durationMs,duration(i));
   assert.equal(Object.hasOwn(s,'failureKind'),i===gate);
   if(i===gate)assert.equal(s.failureKind,kind);
  }
  reads=0;const retry=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:0}),log:()=>{},
   error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
  assert.equal(reads,14);assert.equal(retry.length,1);assert.equal(retry[0].exitCode,0);
  assert.ok(retry[0].stages.every((s,i)=>s.status==='pass'&&s.durationMs===duration(i)&&!Object.hasOwn(s,'failureKind')));
 }
});

test('large absolute readings reject a new start between the previous start and end',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let gate=1;gate<7;gate++)for(const high of [2**53,2**60])for(const offset of [-1,0,1]){
  const ulp=high===2**53?2:256;
  const ticks=Array.from({length:14},(_,i)=>{
   const j=Math.floor(i/2);
   if(j<gate-1)return j*8+(i%2?1:0);
   if(j===gate-1)return high+(i%2?4*ulp:0);
   return high+(4+offset+(j-gate)*8+(i%2?2:0))*ulp;
  });
  let reads=0,calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>{calls++;return {status:0}},
   log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),offset<0?1:0);
  assert.equal(calls,offset<0?gate:7);
  assert.equal(reads,offset<0?2*gate+1:14);
  assert.equal(logs.some(m=>m.startsWith('PASS:')),offset>=0);
  if(offset<0){
   assert.deepEqual(reports,[]);
   assert.deepEqual(errors,['FAILED: '+names[gate]+' (invalid monotonic clock)']);
  }else{
   assert.deepEqual(errors,[]);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,0);
   assert.deepEqual(reports[0].stages.map(s=>[s.status,s.durationMs]),
    names.map((_,i)=>['pass',i<gate-1?1:i===gate-1?4*ulp:2*ulp]));
  }
 }
});

test('large absolute end-clock reversal suppresses even simultaneous gate failure evidence',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 for(let gate=0;gate<7;gate++)for(const high of [2**53,2**60]){
  const ulp=high===2**53?2:256;
  for(const [failure,kind,code,detail] of [
   [{status:7},'exit',7,'exit 7'],
   [{status:null,signal:'SIGTERM'},'signal',1,'SIGTERM'],
   [{status:null,error:Error('launch refused')},'launch',1,'launch refused'],
   [{status:null,error:Object.assign(Error('timed out'),{code:'ETIMEDOUT'})},'timeout',1,'timed out']
  ])for(const offset of [-1,0,1]){
   const ticks=Array.from({length:14},(_,i)=>{
    const j=Math.floor(i/2);
    if(j<gate)return j*8+i%2;
    if(j===gate)return high+(4+(i%2?offset:0))*ulp;
    return high+(8+(j-gate)*4+i%2)*ulp;
   });
   let reads=0,calls=0;const reports=[],errors=[],logs=[];
   assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>calls++===gate?failure:{status:0},
    log:m=>logs.push(m),error:m=>errors.push(m),report:r=>reports.push(r)}),offset<0?1:code);
   assert.equal(calls,gate+1);assert.equal(reads,2*gate+2);
   assert.equal(logs.some(m=>m.startsWith('PASS:')),false);
   if(offset<0){
    assert.deepEqual(reports,[]);
    assert.deepEqual(errors,['FAILED: '+names[gate]+' (invalid monotonic clock)']);
   }else{
    assert.deepEqual(errors,['FAILED: '+names[gate]+' ('+detail+')']);
    assert.equal(reports.length,1);assert.equal(reports[0].exitCode,code);
    assert.deepEqual(reports[0].stages.map(s=>s.status),names.map((_,i)=>i<gate?'pass':i===gate?'fail':'not_run'));
    assert.equal(reports[0].stages[gate].durationMs,offset*ulp);
    assert.equal(reports[0].stages[gate].failureKind,kind);
   }
   ticks[2*gate+1]=high+5*ulp;reads=0;const retry=[];
   assert.equal(runAcceptance({now:()=>ticks[reads++],runStage:()=>({status:0}),log:()=>{},error:m=>assert.fail(m),report:r=>retry.push(r)}),0);
   assert.equal(reads,14);assert.equal(retry.length,1);
   assert.deepEqual(retry[0].stages.map(s=>[s.status,s.durationMs]),names.map((_,i)=>['pass',i<gate?1:ulp]));
  }
 }
});
