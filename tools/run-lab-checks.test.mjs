import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance,spawnGate} from './run-lab-checks.mjs';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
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
function cliFixture(t,{fail=false,failPath='tools/check-architecture.mjs',omitPath,directoryPath,tracePaths=false}={}){
 const root=mkdtempSync(join(tmpdir(),'emergmesh report '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates){
  for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
   if(path===omitPath)continue;
   const target=join(root,path);
   mkdirSync(dirname(target),{recursive:true});
   if(path===directoryPath){
    mkdirSync(target);
    writeFileSync(join(target,'index.js'),'console.log("unexpected directory execution");\n');
    continue;
   }
   const code=path===failPath&&fail
    ? 'console.log("fixture stdout"); console.error("fixture stderr"); process.exitCode=7;\n'
    : 'console.log("fixture stdout"); console.error("fixture stderr");\n';
   writeFileSync(target,code+(tracePaths?'console.log('+JSON.stringify('fixture executed '+path+' strictly once')+');\n':''));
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

test('CLI refuses incomplete extraction missing either R19 receipt suite',t=>{
 for(const omitPath of ['tools/check-p0-session-receipt.test.mjs','tools/check-p0-session-receipt-cli.test.mjs']){
  const run=cliFixture(t,{omitPath});
  const result=run('--report');
  assert.equal(result.status,1,omitPath);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
  assert.equal(report.stages[6].name,'candidate evidence');
  assert.equal(report.stages[6].failureKind,'launch');
  assert.match(result.stderr,/FAILED: candidate evidence .*ENOENT/);
  assert.doesNotMatch(result.stderr,/PASS: all/);
  const ordinary=run();
  assert.equal(ordinary.status,1,omitPath);
  assert.match(ordinary.stderr,/FAILED: candidate evidence .*ENOENT/);
  assert.doesNotMatch(ordinary.stdout+ordinary.stderr,/PASS: all/);
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('test gate refuses a directory in either file position before launching any suite',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh gate type '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const good=join(root,'good.test.mjs'), replaced=join(root,'replaced.test.mjs');
 const marker=join(root,'executed');
 writeFileSync(good,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
 mkdirSync(replaced);
 for(const paths of [[good,replaced],[replaced,good]]){
  const result=spawnGate(['--test',...paths],'pipe',10_000);
  assert.equal(result.status,null);
  assert.match(result.error?.message??'',/Not a regular test file:/);
  assert.equal(existsSync(marker),false);
 }
 rmSync(replaced,{recursive:true});
 writeFileSync(replaced,'// restored test file\n');
 // A normal retry must really launch the valid suite, not just report success.
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  const retry=spawnGate(['--test',good,replaced],'pipe',10_000);
  assert.ifError(retry.error);
  assert.equal(retry.status,0,String(retry.stderr));
  assert.equal(existsSync(marker),true);
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});

test('CLI missing test files in earlier gates leave all later gates not run',t=>{
 const cases=[
  [1,'architecture regressions','tools/check-architecture.test.mjs'],
  ...['core/store.test.mjs','api/workspace-gateway.test.mjs',
   'core/wal-snapshot.test.mjs','core/receipt-atomicity.test.mjs','core/delivery.test.mjs',
   'tools/run-lab-checks.test.mjs','tools/verify-lab-recovery.test.mjs']
   .map(path=>[3,'storage and gateway',path])
 ];
 for(const [index,name,omitPath] of cases){
  const run=cliFixture(t,{omitPath});
  const result=run('--report');
  assert.equal(result.status,1,omitPath);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[
   ...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')
  ],omitPath);
  assert.equal(report.stages[index].name,name);
  assert.equal(report.stages[index].failureKind,'launch');
  assert.match(result.stderr,/ENOENT/,omitPath);
  assert.doesNotMatch(result.stderr,/PASS: all/);
  for(const stage of report.stages.slice(index+1)){
   assert.equal(result.stderr.includes('Checking '+stage.name),false,omitPath);
  }
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('CLI refuses absent or directory-backed standalone gate scripts',t=>{
 const cases=[[0,'architecture','tools/check-architecture.mjs'],
  [2,'simulation','sim/test.mjs'],
  [4,'operator walkthrough','tools/verify-workspace-walkthrough.mjs'],
  [5,'standalone recovery','tools/verify-lab-recovery.mjs']];
 for(const [index,name,path] of cases){
  for(const option of ['omitPath','directoryPath']){
   const run=cliFixture(t,{[option]:path});
   const result=run('--report');
   assert.equal(result.status,1,path);
   const report=parseSingleReport(result);
   assert.deepEqual(report.stages.map(s=>s.status),[
    ...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
   assert.equal(report.stages[index].name,name);
   assert.equal(report.stages[index].failureKind,'launch');
   const diagnostic=option==='omitPath'?/ENOENT/:/Not a regular gate file:/;
   assert.match(result.stderr,diagnostic);
   assert.doesNotMatch(result.stderr,/unexpected directory execution|PASS: all/);
   const ordinary=run();
   assert.equal(ordinary.status,1,path);
   assert.match(ordinary.stderr,diagnostic);
   const output=ordinary.stdout+ordinary.stderr;
   assert.doesNotMatch(output,/unexpected directory execution|PASS: all/);
   for(const stage of report.stages.slice(index+1)){
    assert.equal(result.stderr.includes('Checking '+stage.name),false,path);
    assert.equal(output.includes('Checking '+stage.name),false,path);
   }
  }
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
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


test('CLI preserves real failure exit status at every gate in both output modes',t=>{
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const [index,args] of gates.entries()){
  const isTest=args[0]==='--test';
  const failPath=isTest?args[1]:args[0];
  const expected=isTest?1:7;
  const run=cliFixture(t,{fail:true,failPath});
  const result=run('--report');
  assert.equal(result.status,expected,failPath);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
  assert.equal(report.stages[index].failureKind,'exit');
  const ordinary=run();
  assert.equal(ordinary.status,expected,failPath);
  for(const output of [result.stderr,ordinary.stdout+ordinary.stderr]){
   assert.ok(output.includes('FAILED: '+report.stages[index].name+' (exit '+expected+')'),failPath);
   assert.doesNotMatch(output,/PASS: all/);
   for(const stage of report.stages.slice(index+1))assert.equal(output.includes('Checking '+stage.name),false,failPath);
  }
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('CLI refuses every omitted candidate evidence suite in both modes',t=>{
 const paths=['tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs',
  'tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs',
  'tools/check-saved-lab-report.test.mjs'];
 for(const omitPath of paths){
  const run=cliFixture(t,{omitPath});
  const result=run('--report');
  assert.equal(result.status,1,omitPath);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
  assert.equal(report.stages[6].name,'candidate evidence');
  assert.equal(report.stages[6].failureKind,'launch');
  const ordinary=run();
  assert.equal(ordinary.status,1,omitPath);
  for(const output of [result.stderr,ordinary.stdout+ordinary.stderr]){
   assert.match(output,/FAILED: candidate evidence .*ENOENT/);
   assert.ok(output.replaceAll('\\','/').includes(omitPath),omitPath);
   assert.doesNotMatch(output,/PASS: all/);
  }
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('CLI refuses directory-backed candidate evidence suites in both modes',t=>{
 const paths=['tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs',
  'tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs',
  'tools/check-saved-lab-report.test.mjs','tools/check-p0-session-receipt.test.mjs',
  'tools/check-p0-session-receipt-cli.test.mjs'];
 for(const directoryPath of paths){
  const run=cliFixture(t,{directoryPath});
  const result=run('--report');
  assert.equal(result.status,1,directoryPath);
  const report=parseSingleReport(result);
  assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
  assert.equal(report.stages[6].name,'candidate evidence');
  assert.equal(report.stages[6].failureKind,'launch');
  const ordinary=run();
  assert.equal(ordinary.status,1,directoryPath);
  for(const output of [result.stderr,ordinary.stdout+ordinary.stderr]){
   assert.match(output,/FAILED: candidate evidence .*Not a regular test file:/);
   assert.ok(output.includes(directoryPath),directoryPath);
   assert.doesNotMatch(output,/unexpected directory execution|PASS: all/);
  }
 }
 const retry=cliFixture(t)('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('dangling gate links fail before any child executes and allow a repaired retry',{skip:process.platform==='win32'},async t=>{
 const {symlinkSync,unlinkSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'emergmesh dangling gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const good=join(root,'good.test.mjs'), broken=join(root,'broken.test.mjs');
 const marker=join(root,'executed');
 writeFileSync(good,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
 symlinkSync('absent.mjs',broken);
 for(const args of [[broken],['--test',good,broken],['--test',broken,good]]){
  const result=spawnGate(args,'pipe',10_000);
  assert.equal(result.status,null);
  assert.equal(result.error?.code,'ENOENT');
  assert.equal(existsSync(marker),false);
 }
 assert.equal(existsSync(join(root,'absent.mjs')),false);
 unlinkSync(broken);
 writeFileSync(broken,'// repaired gate\n');
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  const retry=spawnGate(['--test',good,broken],'pipe',10_000);
  assert.ifError(retry.error);
  assert.equal(retry.status,0,String(retry.stderr));
  assert.equal(existsSync(marker),true);
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});

test('cyclic gate symlinks fail before any child executes and permit repair',{skip:process.platform==='win32'},async t=>{
 const {symlinkSync,unlinkSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'emergmesh cyclic gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const good=join(root,'good.test.mjs'), first=join(root,'first.test.mjs'), second=join(root,'second.test.mjs');
 const marker=join(root,'executed');
 writeFileSync(good,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
 symlinkSync('second.test.mjs',first);
 symlinkSync('first.test.mjs',second);
 for(const bad of [first,second]){
  for(const args of [[bad],['--test',good,bad],['--test',bad,good]]){
   const result=spawnGate(args,'pipe',10_000);
   assert.equal(result.status,null);
   assert.equal(result.error?.code,'ELOOP');
   assert.equal(existsSync(marker),false);
  }
 }
 unlinkSync(second);
 writeFileSync(second,'// repaired gate\n');
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  const retry=spawnGate(['--test',good,first],'pipe',10_000);
  assert.ifError(retry.error);
  assert.equal(retry.status,0,String(retry.stderr));
  assert.equal(existsSync(marker),true);
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});


test('CLI stops after a non-first test file fails and traces actual child execution',t=>{
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 const files=gates.map(args=>args.filter(arg=>arg.endsWith('.mjs')));
 const checkExecuted=(output,last)=>{
  for(const [index,paths] of files.entries())for(const path of paths){
   const marker='fixture executed '+path+' strictly once';
   assert.equal(output.split(marker).length-1,index<=last?1:0,path);
  }
 };
 for(const [index,args] of gates.entries()){
  if(args[0]!=='--test')continue;
  for(const failPath of files[index].slice(1)){
   const run=cliFixture(t,{fail:true,failPath,tracePaths:true});
   const result=run('--report');
   assert.equal(result.status,1,failPath);
   const report=parseSingleReport(result);
   assert.deepEqual(report.stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(files.length-index-1).fill('not_run')]);
   assert.equal(report.stages[index].failureKind,'exit');
   checkExecuted(result.stderr,index);
   const ordinary=run();
   assert.equal(ordinary.status,1,failPath);
   checkExecuted(ordinary.stdout+ordinary.stderr,index);
  }
 }
 const retry=cliFixture(t,{tracePaths:true})('--report');
 assert.equal(retry.status,0);
 assert.deepEqual(parseSingleReport(retry).stages.map(s=>s.status),Array(files.length).fill('pass'));
 checkExecuted(retry.stderr,files.length-1);
});

test('missing test file prevents launching any sibling regardless of position',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh missing gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const files=[0,1,2].map(i=>join(root,`suite-${i}.test.mjs`));
 const markers=files.map(path=>path+'.ran');
 const restore=i=>writeFileSync(files[i],`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(markers[i])},'ran');`);
 for(let i=0;i<files.length;i++)restore(i);
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  for(let i=0;i<files.length;i++){
   rmSync(files[i]);
   const result=spawnGate(['--test',...files],'pipe',10_000);
   assert.equal(result.status,null);
   assert.equal(result.error?.code,'ENOENT');
   assert.ok(markers.every(path=>!existsSync(path)));
   restore(i);
  }
  const retry=spawnGate(['--test',...files],'pipe',10_000);
  assert.ifError(retry.error);
  assert.equal(retry.status,0,String(retry.stderr));
  assert.ok(markers.every(path=>existsSync(path)));
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});

test('Unix socket gate paths fail before any sibling launches and permit a regular-file retry',{skip:process.platform==='win32'},async t=>{
 const {createServer}=await import('node:net');
 const {statSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'emg-sock-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bad=join(root,'s.test.mjs'),good=join(root,'good.test.mjs'),marker=join(root,'ran');
 const server=createServer();
 try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(bad,resolve);});
  assert.ok(statSync(bad).isSocket());
  writeFileSync(good,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
  for(const args of [[bad],['--test',good,bad],['--test',bad,good]]){
   const result=spawnGate(args,'pipe',10_000);
   assert.equal(result.status,null);
   assert.match(result.error?.message??'',/Not a regular (?:test|gate) file/);
   assert.equal(existsSync(marker),false);
   assert.ok(statSync(bad).isSocket());
  }
 }finally{
  if(server.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
 }
 rmSync(bad,{force:true});
 writeFileSync(bad,'// repaired gate\n');
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  const retry=spawnGate(['--test',good,bad],'pipe',10_000);
  assert.ifError(retry.error);
  assert.equal(retry.status,0,String(retry.stderr));
  assert.equal(existsSync(marker),true);
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});

test('a thrown stage launcher exception still produces a failed report and stops',()=>{
 const errors=[];let report,calls=0;
 const failure=Object.assign(Error('synthetic launcher exception'),{code:'ENOENT'});
 const status=runAcceptance({
  runStage:()=>{if(++calls===3)throw failure;return {status:0}},
  log:()=>{},error:s=>errors.push(s),report:r=>{report=r}
 });
 assert.equal(status,1);
 assert.equal(calls,3);
 assert.equal(report.exitCode,1);
 assert.deepEqual(report.stages.map(s=>s.status),['pass','pass','fail','not_run','not_run','not_run','not_run']);
 assert.equal(report.stages[2].failureKind,'launch');
 assert.match(errors[0],/FAILED: simulation .*synthetic launcher exception/);
 assert.ok(Number.isSafeInteger(report.stages[2].durationMs));
 assert.ok(report.stages.slice(3).every(s=>!Object.hasOwn(s,'durationMs')));
});

test('an absent or invalid stage result produces a failed report rather than an exception',()=>{
 for(const value of [undefined,null,0,'done',[]]){
  let calls=0,report;
  const errors=[];
  const status=runAcceptance({
   runStage:()=>++calls===2?value:{status:0},
   log:()=>{},error:s=>errors.push(s),report:r=>{report=r}
  });
  assert.equal(status,1);
  assert.equal(calls,2);
  assert.equal(report.exitCode,1);
  assert.deepEqual(report.stages.map(s=>s.status),['pass','fail','not_run','not_run','not_run','not_run','not_run']);
  assert.equal(report.stages[1].failureKind,'launch');
  assert.match(errors[0],/invalid stage result/i);
 }
});

// Contract: the reported duration belongs only to the gate that actually ran,
// including failed gates. A failure at any position must stop later clock reads.
test('deterministic per-gate timing and fail-fast report at every gate',()=>{
 const elapsed=[0,0.49,0.5,1.49,1.5,59999.6,42.8];
 const expected=[0,0,1,1,2,60000,43];
 for(let failure=0;failure<=elapsed.length;failure++){
  let calls=0,reads=0,report;
  const ticks=elapsed.flatMap((duration,i)=>[i*100000,i*100000+duration]);
  const count=Math.min(failure+1,elapsed.length);
  const status=runAcceptance({
   now:()=>ticks[reads++],
   runStage:()=>({status:calls++===failure?7:0}),
   log:()=>{},error:()=>{},report:r=>{report=r}
  });
  assert.equal(status,failure===elapsed.length?0:7);
  assert.equal(report.exitCode,status);
  assert.equal(calls,count);
  assert.equal(reads,count*2);
  for(const [i,stage] of report.stages.entries()){
   assert.equal(stage.status,i===failure?'fail':i<failure?'pass':'not_run');
   if(i<count)assert.equal(stage.durationMs,expected[i]);
   else assert.equal(Object.hasOwn(stage,'durationMs'),false);
   if(i===failure)assert.equal(stage.failureKind,'exit');
   else assert.equal(Object.hasOwn(stage,'failureKind'),false);
  }
 }
});

// Each invocation owns its report, including after a failed run.
test('failed acceptance followed by success preserves the earlier report',()=>{
 const reports=[];let calls=0;
 const options={log:()=>{},error:()=>{},report:r=>reports.push(r)};
 assert.equal(runAcceptance({...options,runStage:()=>({status:++calls===7?4:0})}),4);
 const earlier=JSON.stringify(reports[0]);
 assert.equal(runAcceptance({...options,runStage:()=>({status:0})}),0);
 assert.equal(reports.length,2);
 assert.equal(JSON.stringify(reports[0]),earlier);
 assert.deepEqual(reports[0].stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
 assert.deepEqual(reports[1].stages.map(s=>s.status),Array(7).fill('pass'));
 assert.notEqual(reports[0].stages,reports[1].stages);
 for(let i=0;i<7;i++)assert.notEqual(reports[0].stages[i],reports[1].stages[i]);
});

// A stage launcher receives its own argument list; edits must not change later runs.
test('stage launcher argument mutation cannot alter the next acceptance run',()=>{
 const original=[],retry=[];
 const options={log:()=>{},error:()=>{}};
 assert.equal(runAcceptance({...options,runStage:args=>{
  original.push([...args]);
  args.splice(0,args.length,'synthetic-mutation');
  return {status:0};
 }}),0);
 assert.equal(runAcceptance({...options,runStage:args=>{
  retry.push([...args]);return {status:0};
 }}),0);
 assert.equal(original.length,7);
 assert.deepEqual(retry,original);
});

// Integrate the existing Dec 16 report-consumer isolation regression.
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

// Reentrancy during a gate must not change the outer run's independent state.
test('nested failure inside each successful outer gate preserves the outer report',()=>{
 const quiet={log:()=>{},error:()=>{}};
 for(let index=0;index<7;index++){
  let outerCalls=0,innerCalls=0,outerTick=0,innerTick=0,outer,inner;
  const result=runAcceptance({...quiet,now:()=>outerTick++,report:r=>{outer=r},runStage:()=>{
   if(outerCalls++===index){
    assert.equal(runAcceptance({...quiet,now:()=>innerTick++,report:r=>{inner=r},
     runStage:()=>({status:++innerCalls===3?9:0})}),9);
   }
   return {status:0};
  }});
  assert.equal(result,0);assert.equal(outerCalls,7);assert.equal(innerCalls,3);
  assert.equal(outer.exitCode,0);assert.equal(inner.exitCode,9);
  assert.deepEqual(outer.stages.map(s=>s.status),Array(7).fill('pass'));
  assert.deepEqual(inner.stages.map(s=>s.status),['pass','pass','fail',...Array(4).fill('not_run')]);
  assert.ok(outer.stages.every(s=>s.durationMs===1&&!Object.hasOwn(s,'failureKind')));
  assert.equal(inner.stages[2].failureKind,'exit');
  for(let i=0;i<7;i++)assert.notEqual(outer.stages[i],inner.stages[i]);
 }
});
