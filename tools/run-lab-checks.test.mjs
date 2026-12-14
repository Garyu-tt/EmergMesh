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

// Verify real child-process propagation rather than only inspecting the gate list.
test('each receipt suite can independently fail the final offline gate',t=>{
 const paths=['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs'];
 const root=mkdtempSync(join(tmpdir(),'emergmesh receipt gate '));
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
   writeFileSync(target,'// successful synthetic fixture\n');
  }
 }
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 for(const path of paths){
  const target=join(root,path);
  writeFileSync(target,'throw new Error("synthetic receipt failure");\n');
  const result=spawnSync(process.execPath,[runner,'--report'],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,1,path);
  const report=JSON.parse(result.stdout);
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.stages.map(stage=>stage.status),[...Array(6).fill('pass'),'fail']);
  assert.equal(report.stages.at(-1).name,'candidate evidence');
  assert.equal(report.stages.at(-1).failureKind,'exit');
  assert.match(result.stderr,/synthetic receipt failure/);
  assert.doesNotMatch(result.stderr,/PASS: all/);
  writeFileSync(target,'// successful synthetic fixture\n');
 }
});

test('final receipt gate reports both suites and fails when both fail',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh receipt dual '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates)for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
  const target=join(root,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,'// successful fixture\n');
 }
 const paths=['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs'];
 const markers=['receipt-validator-marker','receipt-cli-marker'];
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 for(const fail of [false,true]){
  for(const [i,path] of paths.entries())writeFileSync(join(root,path),
   `console.log(${JSON.stringify(markers[i])});\n${fail?'process.exitCode=7;':''}\n`);
  const result=spawnSync(process.execPath,[runner,'--report'],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,fail?1:0);
  assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
  const report=JSON.parse(result.stdout);
  assert.equal(report.exitCode,result.status);
  assert.deepEqual(report.stages.map(stage=>stage.status),[...Array(6).fill('pass'),fail?'fail':'pass']);
  for(const marker of markers){assert.ok(result.stderr.includes(marker));assert.ok(!result.stdout.includes(marker));}
  if(fail){assert.equal(report.stages.at(-1).failureKind,'exit');assert.doesNotMatch(result.stderr,/PASS: all/);}
  else{assert.match(result.stderr,/PASS: all 7 offline gates/);assert.ok(!Object.hasOwn(report.stages.at(-1),'failureKind'));}
 }
});

test('a late recovery failure prevents either receipt suite from executing',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh receipt skipped '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates)for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
  const target=join(root,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,'// successful fixture\n');
 }
 for(const path of ['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs'])
  writeFileSync(join(root,path),'console.error("receipt-executed-marker");\n');
 writeFileSync(join(root,'tools/verify-lab-recovery.mjs'),'console.error("recovery-failure-marker"); process.exitCode=9;\n');
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,[runner,'--report'],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.equal(result.status,9);
 assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
 const report=JSON.parse(result.stdout);
 assert.equal(report.exitCode,9);
 assert.deepEqual(report.stages.map(stage=>stage.status),[...Array(5).fill('pass'),'fail','not_run']);
 assert.equal(report.stages[5].failureKind,'exit');
 assert.equal(report.stages[6].name,'candidate evidence');
 assert.ok(!Object.hasOwn(report.stages[6],'durationMs'));
 assert.match(result.stderr,/recovery-failure-marker/);
 assert.doesNotMatch(result.stderr,/receipt-executed-marker|Checking candidate evidence|PASS: all/);
});

test('CLI reports a real standalone gate signal and stops subsequent gates',{skip:process.platform==='win32'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh signal '));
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
   writeFileSync(target,'');
  }
 }
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const run=(...args)=>{
  const result=spawnSync(process.execPath,[runner,...args],{cwd:root,env,encoding:'utf8',timeout:30000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const cases=[[0,'architecture','tools/check-architecture.mjs'],[2,'simulation','sim/test.mjs'],
  [4,'operator walkthrough','tools/verify-workspace-walkthrough.mjs'],[5,'standalone recovery','tools/verify-lab-recovery.mjs']];
 for(const [index,name,path] of cases){
  const target=join(root,path);
  writeFileSync(target,'process.kill(process.pid,"SIGTERM");\n');
  try{
   const result=run('--report');
   assert.equal(result.status,1,path);
   const report=JSON.parse(result.stdout);
   assert.equal(report.exitCode,1);
   assert.deepEqual(report.stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(report.stages[index].failureKind,'signal');
   assert.ok(report.stages.slice(index+1).every(s=>!Object.hasOwn(s,'durationMs')));
   assert.ok(result.stderr.includes('FAILED: '+name+' (SIGTERM)'));
   const ordinary=run();
   assert.equal(ordinary.status,1,path);
   assert.ok(ordinary.stderr.includes('FAILED: '+name+' (SIGTERM)'));
   for(const output of [result.stderr,ordinary.stdout+ordinary.stderr]){
    assert.doesNotMatch(output,/PASS: all/);
    for(const stage of report.stages.slice(index+1))assert.equal(output.includes('Checking '+stage.name),false,path);
   }
  }finally{writeFileSync(target,'');}
 }
 const retry=run('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(JSON.parse(retry.stdout).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('inherited Node test filters cannot suppress mandatory acceptance tests',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh node options '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates)for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
  const target=join(root,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,'// successful fixture\n');
 }
 const target=join(root,'tools/check-architecture.test.mjs');
 for(const options of ['--test-only','--test-name-pattern=never-match','--test-skip-pattern=mandatory']){
  const env={...process.env};
  for(const key of Object.keys(env))if(['NODE_OPTIONS','NODE_TEST_CONTEXT'].includes(key.toUpperCase()))delete env[key];
  env.NODE_OPTIONS=options;
  for(const fail of [true,false]){
   writeFileSync(target,`import test from 'node:test';\ntest('mandatory',()=>{console.log('mandatory-executed-marker');${fail?'throw Error("mandatory-failure-marker");':''}});\n`);
   const result=spawnSync(process.execPath,[runner,'--report'],{cwd:root,env,encoding:'utf8',timeout:30000,windowsHide:true});
   assert.ifError(result.error);
   assert.equal(result.signal,null);
   assert.equal(result.status,fail?1:0,options);
   assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
   const report=JSON.parse(result.stdout);
   assert.equal(report.exitCode,result.status);
   assert.match(result.stderr,/mandatory-executed-marker/);
   assert.doesNotMatch(result.stdout,/mandatory-executed-marker/);
   if(fail){
    assert.deepEqual(report.stages.map(s=>s.status),['pass','fail',...Array(5).fill('not_run')]);
    assert.equal(report.stages[1].failureKind,'exit');
    assert.match(result.stderr,/mandatory-failure-marker/);
    assert.doesNotMatch(result.stderr,/Checking simulation|PASS: all/);
   }else assert.deepEqual(report.stages.map(s=>s.status),Array(7).fill('pass'));
  }
 }
});

test('gate strips worker protocol and options without mutating parent environment',()=>{
 const keys=['NODE_OPTIONS','NODE_TEST_CONTEXT','EMERGMESH_GATE_ENV_TEST'];
 const related=key=>keys.includes(key.toUpperCase());
 const saved=Object.entries(process.env).filter(([key])=>related(key));
 try{
  for(const [key] of saved)delete process.env[key];
  process.env.NoDe_OpTiOnS='--test-only';
  process.env.NoDe_TeSt_CoNtExT='child-v8';
  process.env.EMERGMESH_GATE_ENV_TEST='keep me';
  const before=Object.entries(process.env).filter(([key])=>related(key));
  const result=spawnGate(['-e',`console.log(JSON.stringify(Object.entries(process.env).filter(([key])=>${JSON.stringify(keys)}.includes(key.toUpperCase()))))`],'pipe',5000);
  assert.ifError(result.error);
  assert.equal(result.status,0,String(result.stderr));
  assert.deepEqual(JSON.parse(String(result.stdout)),[['EMERGMESH_GATE_ENV_TEST','keep me']]);
  assert.deepEqual(Object.entries(process.env).filter(([key])=>related(key)),before);
 }finally{
  for(const key of Object.keys(process.env))if(related(key))delete process.env[key];
  for(const [key,value] of saved)process.env[key]=value;
 }
});
