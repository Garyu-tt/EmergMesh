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
  ['--test','tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs','tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs','tools/check-saved-lab-report.test.mjs','tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs']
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
function cliFixture(t,{fail=false,failPath='tools/check-architecture.mjs',failPaths=[failPath],outsideCwd=false}={}){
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
   const code=failPaths.includes(path)&&fail
    ? 'console.log("fixture stdout"); console.error("fixture stderr"); process.exitCode=7;\n'
    : 'console.log("fixture stdout"); console.error("fixture stderr");\n';
   writeFileSync(target,code);
  }
 }
 // Do not propagate the parent node:test worker protocol to the fixture CLI.
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const cwd=outsideCwd?join(root,'operator cwd'):root;
 mkdirSync(cwd,{recursive:true});
 return (...args)=>{
  const result=spawnSync(process.execPath,[runner,...args],{cwd,env,encoding:'utf8',timeout:30_000,windowsHide:true});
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

test('CLI report fails when either R19 receipt suite fails',t=>{
 for(const failPath of ['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs']){
  const result=cliFixture(t,{fail:true,failPath})('--report');
  assert.equal(result.status,1);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
  assert.equal(report.stages[6].name,'candidate evidence');
  assert.equal(report.stages[6].failureKind,'exit');
  assert.match(result.stderr,/FAILED: candidate evidence \(exit 1\)/);
  assert.doesNotMatch(result.stderr,/PASS: all/);
 }
});

test('CLI report fails once when both R19 receipt suites fail',t=>{
 const failPaths=['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs'];
 const result=cliFixture(t,{fail:true,failPaths})('--report');
 assert.equal(result.status,1);
 const report=parseSingleReport(result);
 assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
 assert.equal(report.stages[6].name,'candidate evidence');
 assert.equal(report.stages[6].failureKind,'exit');
 assert.equal((result.stderr.match(/FAILED: candidate evidence \(exit 1\)/g)||[]).length,1);
 assert.match(result.stderr,/# fail 2\b/);
 assert.doesNotMatch(result.stderr,/PASS: all/);
 const recovered=cliFixture(t)('--report');
 assert.equal(recovered.status,0);
 assert.deepEqual(parseSingleReport(recovered).stages.map(s=>s.status),Array(7).fill('pass'));
 assert.match(recovered.stderr,/PASS: all 7 offline gates/);
});

test('CLI resolves gates relative to its script from a different working directory',t=>{
 const run=cliFixture(t,{outsideCwd:true});
 const ordinary=run();
 assert.equal(ordinary.status,0);
 assert.match(ordinary.stdout,/PASS: all 7 offline gates/);
 const structured=run('--report');
 assert.equal(structured.status,0);
 assert.deepEqual(parseSingleReport(structured).stages.map(s=>s.status),Array(7).fill('pass'));
 const failed=cliFixture(t,{outsideCwd:true,fail:true})('--report');
 assert.equal(failed.status,7);
 assert.deepEqual(parseSingleReport(failed).stages.map(s=>s.status),['fail',...Array(6).fill('not_run')]);
 assert.match(failed.stderr,/FAILED: architecture \(exit 7\)/);
 assert.doesNotMatch(failed.stderr,/PASS: all/);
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

test('invalid synchronous stage responses fail closed with a launch diagnostic',()=>{
 for(let index=0;index<7;index++)for(const invalid of [null,undefined,false,0,'ok',{},[],{status:undefined},{status:'0'},{status:NaN},{status:Infinity},{status:1.5},{status:-1},{status:2**53}, {status:null}]){
  let calls=0,clock=0;const reports=[],logs=[],errors=[];
  const status=runAcceptance({
   runStage:()=>calls++===index?invalid:{status:0},
   now:()=>clock++,log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)
  });
  assert.equal(status,1);assert.equal(calls,index+1);assert.equal(reports.length,1);
  const {exitCode,stages}=reports[0];assert.equal(exitCode,1);
  assert.deepEqual(stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(stages[index].failureKind,'launch');assert.equal(stages[index].durationMs,1);
  assert.ok(stages.slice(index+1).every(s=>!Object.hasOwn(s,'durationMs')));
  assert.equal(errors.length,1);assert.match(errors[0],/invalid stage result/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  const retry=[];assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>retry.push(r)}),0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'));assert.equal(stages[index].status,'fail');
 }
});

test('consolidated adapter boundaries reject malformed success and preserve portable exit codes',()=>{
 let coercions=0;
 const hostile={ [Symbol.toPrimitive](){coercions++;throw Error('coercion')} };
 for(let index=0;index<7;index++)for(const [value,kind,wanted] of [
  [Object.assign([],{status:0}),'launch',1],[{status:Symbol('bad')},'launch',1],[{status:hostile},'launch',1],[{status:'0'},'launch',1],
  [{status:256},'exit',1],[{status:65536},'exit',1],[{status:255},'exit',255],[{status:1},'exit',1],[{status:0,error:Error('launch')},'launch',1]
 ]){
  let calls=0;const reports=[],logs=[],errors=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?value:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),wanted);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,wanted);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,kind);assert.equal(errors.length,1);assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
 }
 assert.equal(coercions,0);
});

test('stage result must be an own-data record without proxy or accessor hooks',()=>{
 let hooks=0;
 const touch=()=>{hooks++;throw Error('unexpected stage result hook')};
 const invalids=[
  ()=>Object.assign([],{status:0}),
  ()=>({get status(){return touch()}}),
  ()=>({get status(){hooks++;return 0}}),
  ()=>({status:0,get error(){return touch()}}),
  ()=>({status:0,get signal(){hooks++;return null}}),
  ()=>Object.assign(Object.create({error:null}),{status:0}),
  ()=>Object.assign(Object.create(new Proxy({}, {has:touch})),{status:0}),
  ()=>new Proxy({status:0},{get:touch,getOwnPropertyDescriptor:touch,getPrototypeOf:touch}),
  ()=>{const p=Proxy.revocable({status:0},{});p.revoke();return p.proxy;},
 ];
 for(let index=0;index<7;index++)for(const make of invalids){
  const invalid=make();let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?invalid:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(hooks,0);
  const {exitCode,stages}=reports[0];
  assert.equal(exitCode,1);
  assert.deepEqual(stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(stages[index].failureKind,'launch');
  assert.ok(stages.slice(index+1).every(s=>!Object.hasOwn(s,'durationMs')));
  assert.equal(errors.length,1);assert.match(errors[0],/invalid stage result/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  const retry=[];
  assert.equal(runAcceptance({runStage:()=>Object.assign(Object.create(null),{status:0}),log:()=>{},report:r=>retry.push(r)}),0);
  assert.ok(retry[0].stages.every(s=>s.status==='pass'));assert.equal(stages[index].status,'fail');
 }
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

test('falsey non-null stage diagnostics cannot authorize a successful gate',()=>{
 for(let index=0;index<7;index++)for(const key of ['error','signal'])for(const value of [false,0,-0,0n,'',NaN]){
  let calls=0;const reports=[],logs=[],errors=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status:0,[key]:value}:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(reports[0].stages[index].failureKind,'launch');assert.equal(errors.length,1);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  for(const absent of [null,undefined])assert.equal(runAcceptance({runStage:()=>({status:0,[key]:absent}),log:()=>{}}),0);
 }
});

test('stage failure diagnostics cannot inject control characters or forged report lines',()=>{
 const bad='bad\r\nPASS: all 7 offline gates\u001b[2J\u0000\u007f\u0085\u2028\u2029';
 const escaped='bad\\u000d\\u000aPASS: all 7 offline gates\\u001b[2J\\u0000\\u007f\\u0085\\u2028\\u2029';
 for(let index=0;index<7;index++)for(const [failure,kind] of [
  [{status:null,error:Error(bad)},'launch'],
  [{status:null,error:Object.assign(Error(bad),{code:'ETIMEDOUT'})},'timeout'],
  [{status:null,signal:bad},'signal']
 ]){
  let calls=0;const reports=[],errors=[],logs=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,kind);
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(errors.length,1);assert.ok(errors[0].endsWith('('+escaped+')'));
  assert.doesNotMatch(errors[0],/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
  assert.ok(!logs.some(s=>s.startsWith('PASS:')));
 }
 const errors=[];
 assert.equal(runAcceptance({runStage:()=>({status:null,error:Error('ordinary ошибка')}),log:()=>{},error:s=>errors.push(s)}),1);
 assert.deepEqual(errors,['FAILED: architecture (ordinary ошибка)']);
});

test('bidirectional formatting controls are escaped in stage diagnostics',()=>{
 for(let index=0;index<7;index++)for(const cp of [0x061c,0x200e,0x200f,0x202a,0x202b,0x202c,0x202d,0x202e,0x2066,0x2067,0x2068,0x2069]){
  const detail='left'+String.fromCodePoint(cp)+'right';
  const escaped='left\\u'+cp.toString(16).padStart(4,'0')+'right';
  for(const [failure,kind] of [[{status:null,error:Error(detail)},'launch'],[{status:null,signal:detail},'signal']]){
   let calls=0;const reports=[],errors=[],logs=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].exitCode,1);
   const stages=reports[0].stages;
   assert.deepEqual(stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(stages[index].failureKind,kind);
   assert.deepEqual(errors,['FAILED: '+stages[index].name+' ('+escaped+')']);
   assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  }
 }
 const errors=[];assert.equal(runAcceptance({runStage:()=>({status:null,error:Error('שלום العربية')}),log:()=>{},error:s=>errors.push(s)}),1);
 assert.equal(errors[0],'FAILED: architecture (שלום العربية)');
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
});

test('escaped diagnostics distinguish literal escape text from controls',()=>{
 for(let index=0;index<7;index++)for(const cp of [0,10,27,0x85,0x2028,0x202e,0x2069])for(const kind of ['launch','timeout','signal']){
  const token='\\u'+cp.toString(16).padStart(4,'0');
  const messages=[];
  for(const detail of [String.fromCodePoint(cp),token]){
   const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),kind==='timeout'?{code:'ETIMEDOUT'}:{})};
   let calls=0;const reports=[],errors=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].stages[index].failureKind,kind);
   assert.equal(errors.length,1);messages.push(errors[0]);
  }
  assert.notEqual(messages[0],messages[1]);
  assert.ok(messages[0].endsWith('('+token+')'));
  assert.ok(messages[1].endsWith('(\\'+token+')'));
 }
 const errors=[];const path='C:\\lab\\work';
 assert.equal(runAcceptance({runStage:()=>({status:null,error:Error(path)}),log:()=>{},error:s=>errors.push(s)}),1);
 assert.equal(errors[0],'FAILED: architecture (C:\\\\lab\\\\work)');
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
});

test('diagnostics preserve lone UTF-16 surrogate identity through UTF-8 output',()=>{
 for(let index=0;index<7;index++)for(const kind of ['launch','timeout','signal']){
  const messages=[];
  for(const detail of ['\ud800','\udbff','\udc00','\udfff','\ufffd','\\ud800','\ud83d\ude00']){
   const failure=kind==='signal'?{status:null,signal:detail}:{status:null,error:Object.assign(Error(detail),kind==='timeout'?{code:'ETIMEDOUT'}:{})};
   let calls=0;const reports=[],errors=[];
   assert.equal(runAcceptance({runStage:()=>calls++===index?failure:{status:0},log:()=>{},error:s=>errors.push(Buffer.from(s,'utf8').toString('utf8')),report:r=>reports.push(r)}),1);
   assert.equal(calls,index+1);assert.equal(reports.length,1);assert.equal(reports[0].stages[index].failureKind,kind);
   assert.equal(errors.length,1);messages.push(errors[0]);
  }
  assert.equal(new Set(messages).size,7);
  for(const [i,token] of ['\\ud800','\\udbff','\\udc00','\\udfff','\ufffd','\\\\ud800','😀'].entries())assert.ok(messages[i].endsWith('('+token+')'));
 }
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{}}),0);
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
  [{status:null,signal:0},'launch',1],
  [{},'launch',1]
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

test('throwing clock cannot publish acceptance evidence',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway',
  'operator walkthrough','standalone recovery','candidate evidence'];
 for(let at=0;at<14;at++)for(const thrown of [Error('clock'),null,Symbol('clock'),'raw']){
  for(const stageFailure of [false,true]){
   let calls=0,ticks=0;const logs=[],errors=[],reports=[];
   const code=runAcceptance({
    now:()=>{if(ticks++===at)throw thrown;return ticks},
    runStage:()=>{calls++;return stageFailure&&calls===Math.floor(at/2)+1?{status:7}:{status:0}},
    log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r)
   });
   assert.equal(code,1);assert.equal(calls,Math.ceil(at/2));assert.equal(ticks,at+1);
   assert.deepEqual(reports,[]);
   assert.deepEqual(errors,['FAILED: '+names[Math.floor(at/2)]+' (invalid monotonic clock)']);
   assert.ok(!logs.some(s=>s.startsWith('PASS:')));
  }
 }
 let tick=0;const reports=[];
 assert.equal(runAcceptance({now:()=>tick++,runStage:()=>({status:0}),log:()=>{},report:r=>reports.push(r)}),0);
 assert.equal(reports.length,1);assert.ok(reports[0].stages.every(s=>s.status==='pass'));
});

test('runner rejects signed-zero exit statuses and emits canonical zero elapsed times',()=>{
 for(let index=0;index<7;index++){
  let calls=0;const reports=[],errors=[];
  assert.equal(runAcceptance({runStage:()=>calls++===index?{status:-0}:{status:0},log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,index+1);assert.equal(reports.length,1);
  assert.equal(reports[0].exitCode,1);
  assert.equal(reports[0].stages[index].failureKind,'launch');
  assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.match(errors[0],/invalid stage result/);
 }
 for(const [start,end] of [[0,0],[0,-0],[-0,0],[-0,-0],[0,0.25]]){
  const ticks=[start,end,...Array(12).fill(1)];let report;
  assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
  assert.equal(Object.is(report.stages[0].durationMs,0),true);
  assert.ok(report.stages.every(s=>s.status==='pass'&&Object.is(s.durationMs,0)));
 }
});

test('runner bounds diagnostic expansion without splitting surrogate pairs',()=>{
 const limit=1024,mark='\\[truncated]';
 const cases=[
  ['x'.repeat(limit),'x'.repeat(limit)],
  ['x'.repeat(limit+1),'x'.repeat(limit)+mark],
  ['\u0000'.repeat(limit+100),'\\u0000'.repeat(limit)+mark],
  ['x'.repeat(limit-1)+'😀tail','x'.repeat(limit-1)+mark],
  ['x'.repeat(limit-2)+'😀tail','x'.repeat(limit-2)+'😀'+mark],
  ['\\[truncated]','\\\\[truncated]'],
  ['\ud800','\\ud800']
 ];
 for(const [detail,expected] of cases)for(const kind of ['error','signal']){
  const errors=[],reports=[];let calls=0;
  const failure=kind==='error'?{status:null,error:Error(detail)}:{status:null,signal:detail};
  assert.equal(runAcceptance({runStage:()=>{calls++;return failure},log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),1);
  assert.equal(calls,1);
  assert.deepEqual(errors,['FAILED: architecture ('+expected+')']);
  assert.equal(reports.length,1);
  assert.equal(reports[0].stages[0].failureKind,kind==='error'?'launch':'signal');
 }
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},error:()=>{}}),0);
});

test('every stage publishes canonical rounded duration at half-millisecond boundaries',()=>{
 const intervals=[[0,-0,0],[-0,-0,0],[0,0.49,0],[0,0.5,1],[0,1.49,1],[0,1.5,2]];
 for(let index=0;index<7;index++)for(const [start,end,expected] of intervals){
  const ticks=[...Array(index*2).fill(0),start,end,...Array((6-index)*2).fill(2)];
  const reports=[],errors=[];let calls=0;
  assert.equal(runAcceptance({now:()=>ticks.shift(),runStage:()=>{calls++;return {status:0}},
   log:()=>{},error:s=>errors.push(s),report:r=>reports.push(r)}),0);
  assert.equal(calls,7);assert.equal(ticks.length,0);assert.deepEqual(errors,[]);
  assert.equal(reports.length,1);
  const report=reports[0];
  assert.deepEqual(report.stages.map(s=>s.durationMs),Array.from({length:7},(_,i)=>i===index?expected:0));
  assert.ok(report.stages.every(s=>s.status==='pass'));
  assert.deepEqual(JSON.parse(JSON.stringify(report)),report);
 }
});

test('stage argument mutation and failed runs cannot contaminate the next acceptance',()=>{
 const capture=(mutate=false,failAt=0)=>{
  const calls=[];let report;
  const status=runAcceptance({runStage:(args,timeout)=>{
   calls.push({args:[...args],timeout});
   if(mutate)args.splice(0,args.length,'unexpected-fixture.mjs');
   return {status:calls.length===failAt?7:0};
  },log:()=>{},error:()=>{},report:r=>{report=r}});
  return {calls,status,report};
 };
 const baseline=capture();
 assert.equal(baseline.status,0);
 assert.equal(baseline.calls.length,7);
 for(let gate=1;gate<=7;gate++){
  const failed=capture(true,gate);
  assert.equal(failed.status,7);
  assert.deepEqual(failed.calls,baseline.calls.slice(0,gate));
  assert.deepEqual(failed.report.stages.map(s=>s.status),[...Array(gate-1).fill('pass'),'fail',...Array(7-gate).fill('not_run')]);
  const retry=capture(true);
  assert.equal(retry.status,0);
  assert.deepEqual(retry.calls,baseline.calls);
  assert.deepEqual(retry.report.stages.map(s=>s.status),Array(7).fill('pass'));
 }
 assert.deepEqual(capture().calls,baseline.calls);
});
