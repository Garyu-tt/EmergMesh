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
test('architecture regressions, storage and candidate evidence receive longer bounded timeouts',()=>{
 const budgets=[];
 const status=runAcceptance({runStage:(args,timeout)=>{budgets.push(timeout);return {status:0}},log:()=>{}});
 assert.equal(status,0);
 assert.deepEqual(budgets,[60_000,120_000,60_000,120_000,60_000,60_000,120_000]);
});

test('candidate evidence timeout still fails closed with its longer finite budget',()=>{
 let calls=0,report;
 const logs=[],errors=[];
 const timeoutError=Object.assign(Error('synthetic ETIMEDOUT'),{code:'ETIMEDOUT'});
 const status=runAcceptance({runStage:(args,timeout)=>{
  if(++calls!==7)return {status:0};
  assert.equal(timeout,120_000);
  return {status:null,error:timeoutError};
 },log:s=>logs.push(s),error:s=>errors.push(s),report:r=>{report=r}});
 assert.equal(status,1);
 assert.equal(calls,7);
 assert.match(errors[0],/^FAILED: candidate evidence .*ETIMEDOUT/);
 assert.equal(logs.some(s=>s.startsWith('PASS:')),false);
 assert.deepEqual(report.stages.map(s=>s.status),['pass','pass','pass','pass','pass','pass','fail']);
 assert.equal(report.stages[6].timeoutMs,120_000);
 assert.equal(report.stages[6].failureKind,'timeout');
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
  assert.deepEqual(report.stages.map(s=>s.timeoutMs),[60000,120000,60000,120000,60000,60000,120000]);
  assert.equal(report.stages[1].failureKind,kind);
  assert.ok(report.stages.filter((_,i)=>i!==1).every(s=>!Object.hasOwn(s,'failureKind')));
  assert.ok(report.stages.slice(2).every(s=>s.status==='not_run'&&!Object.hasOwn(s,'durationMs')));
 }
});

// Exercise the actual CLI without recursively running this acceptance suite.
// Every child gate is a disposable fixture, never a real repository or lab.
function cliFixture(t,{fail=false,failAt=fail?'tools/check-architecture.mjs':null,foreignCwd=false}={}){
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
   const code=path===failAt
    ? 'console.log("fixture stdout"); console.error("fixture stderr"); process.exitCode=7;\n'
    : 'console.log("fixture stdout"); console.error("fixture stderr");\n';
   writeFileSync(target,code);
  }
 }
 // Do not propagate the parent node:test worker protocol to the fixture CLI.
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const cwd=foreignCwd?join(root,'unrelated cwd'):root;
 if(foreignCwd){
  mkdirSync(join(cwd,'tools'),{recursive:true});
  writeFileSync(join(cwd,'tools','check-architecture.mjs'),'console.error("WRONG GATE"); process.exitCode=99;\n');
 }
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

test('CLI architecture regression failure retains its budget and prevents simulation',t=>{
 const run=cliFixture(t,{failAt:'tools/check-architecture.test.mjs'});
 const result=run('--report');
 assert.equal(result.status,1);
 const report=parseSingleReport(result);
 assert.deepEqual(report.stages.map(s=>s.status),['pass','fail',...Array(5).fill('not_run')]);
 assert.equal(report.stages[1].timeoutMs,120_000);
 assert.equal(report.stages[1].failureKind,'exit');
 assert.match(result.stderr,/FAILED: architecture regressions \(exit 1\)/);
 assert.doesNotMatch(result.stderr,/Checking simulation|PASS: all/);
 const ordinary=run();
 assert.equal(ordinary.status,1);
 assert.match(ordinary.stdout,/Checking architecture regressions/);
 assert.match(ordinary.stderr,/FAILED: architecture regressions \(exit 1\)/);
 assert.doesNotMatch(ordinary.stdout+ordinary.stderr,/Checking simulation|PASS: all/);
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

test('CLI report refuses a failing candidate evidence test after six successful gates',t=>{
 const run=cliFixture(t,{failAt:'tools/check-saved-lab-report.test.mjs'});
 const result=run('--report');
 assert.equal(result.status,1);
 const report=parseSingleReport(result);
 assert.deepEqual(report.stages.map(s=>s.status),[...Array(6).fill('pass'),'fail']);
 assert.equal(report.stages[6].timeoutMs,120_000);
 assert.equal(report.stages[6].failureKind,'exit');
 assert.match(result.stderr,/check-saved-lab-report\.test\.mjs/);
 assert.match(result.stderr,/fixture stdout/);
 assert.match(result.stderr,/fixture stderr/);
 assert.match(result.stderr,/FAILED: candidate evidence \(exit 1\)/);
 assert.doesNotMatch(result.stderr,/PASS: all/);
 const ordinary=run();
 assert.equal(ordinary.status,1);
 assert.match(ordinary.stdout,/Checking candidate evidence/);
 assert.match(ordinary.stderr,/FAILED: candidate evidence \(exit 1\)/);
 assert.doesNotMatch(ordinary.stdout,/PASS: all/);
});

test('every gate fails closed for each failure category and a subsequent run starts fresh',()=>{
 const names=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const budgets=[60000,120000,60000,120000,60000,60000,120000];
 const failures=[
  [{status:23},'exit',23],
  [{status:null,signal:'SIGTERM'},'signal',1],
  [{status:null,error:Object.assign(Error('missing'),{code:'ENOENT'})},'launch',1],
  [{status:null,signal:'SIGKILL',error:Object.assign(Error('elapsed'),{code:'ETIMEDOUT'})},'timeout',1]
 ];
 for(const [failure,kind,exitCode] of failures)for(let at=0;at<names.length;at++){
  let calls=0,tick=0;
  const reports=[],logs=[],errors=[];
  const status=runAcceptance({
   runStage:(args,timeout)=>{assert.equal(timeout,budgets[calls]);return calls++===at?failure:{status:0}},
   now:()=>tick++,log:x=>logs.push(x),error:x=>errors.push(x),report:x=>reports.push(x)
  });
  assert.equal(status,exitCode);assert.equal(calls,at+1);assert.equal(tick,2*calls);
  assert.equal(reports.length,1);assert.equal(reports[0].exitCode,exitCode);
  assert.equal(errors.length,1);assert.ok(errors[0].startsWith('FAILED: '+names[at]+' ('));
  assert.ok(!logs.some(x=>x.startsWith('PASS:')));
  const expected=names.map((name,i)=>({name,status:i<at?'pass':i===at?'fail':'not_run',timeoutMs:budgets[i],...(i<=at?{durationMs:1}:{}),...(i===at?{failureKind:kind}:{})}));
  assert.deepEqual(reports[0].stages,expected);
  let retry;
  assert.equal(runAcceptance({runStage:()=>({status:0}),now:()=>tick++,log:()=>{},report:x=>{retry=x}}),0);
  assert.deepEqual(retry.stages,names.map((name,i)=>({name,status:'pass',timeoutMs:budgets[i],durationMs:1})));
  assert.deepEqual(reports[0].stages,expected);
 }
});

test('CLI classifies real POSIX child termination as signal and stops subsequent gates',{skip:process.platform==='win32'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh signal '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args);return {status:0}},log:()=>{}});
 for(const args of gates)for(const path of args.filter(arg=>arg.endsWith('.mjs'))){
  const target=join(root,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,path==='tools/check-architecture.mjs'
   ? 'console.log("fixture stdout"); console.error("fixture stderr"); process.kill(process.pid,"SIGTERM");\n'
   : 'console.log("UNEXPECTED_GATE");\n');
 }
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 for(const args of [['--report'],[]]){
  const result=spawnSync(process.execPath,[runner,...args],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,1);
  assert.match(result.stderr,/FAILED: architecture \(SIGTERM\)/);
  assert.doesNotMatch(result.stdout+result.stderr,/UNEXPECTED_GATE|Checking architecture regressions|PASS: all/);
  if(args.length){
   assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
   const report=JSON.parse(result.stdout);
   assert.equal(report.exitCode,1);
   assert.equal(report.stages[0].failureKind,'signal');
   assert.deepEqual(report.stages.map(s=>s.status),['fail',...Array(6).fill('not_run')]);
   assert.ok(report.stages.slice(1).every(s=>!Object.hasOwn(s,'durationMs')));
   assert.match(result.stderr,/fixture stdout/);
  }else assert.match(result.stdout,/fixture stdout/);
  assert.match(result.stderr,/fixture stderr/);
 }
});

test('CLI always resolves gates from its own checkout, not the caller cwd',t=>{
 for(const fail of [false,true]){
  const run=cliFixture(t,{fail,foreignCwd:true});
  const result=run('--report');
  assert.equal(result.status,fail?7:0);
  assert.deepEqual(parseSingleReport(result).stages.map(s=>s.status),fail?['fail',...Array(6).fill('not_run')]:Array(7).fill('pass'));
  assert.match(result.stderr,/fixture stdout/);
  assert.doesNotMatch(result.stderr,/WRONG GATE/);
  const ordinary=run();
  assert.equal(ordinary.status,fail?7:0);
  assert.match(ordinary.stdout,/fixture stdout/);
  assert.doesNotMatch(ordinary.stderr,/WRONG GATE/);
 }
});

// Every real fixture emits a distinct identity; a decoy in the caller directory
// must never run, and failure must prevent every subsequent fixture invocation.
test('CLI runs exactly the expected gate files from a foreign directory',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh gate identity '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args.filter(arg=>arg.endsWith('.mjs')));return {status:0}},log:()=>{}});
 const files=gates.flat();
 const cwd=join(root,'foreign');
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 for(const path of files){
  const decoy=join(cwd,path);
  mkdirSync(dirname(decoy),{recursive:true});
  writeFileSync(decoy,'console.log("DECOY_GATE"); process.exitCode=99;\n');
 }
 for(const failAt of [null,files[0],files.at(-1)]){
  for(const path of files){
   const target=join(root,path);
   mkdirSync(dirname(target),{recursive:true});
   writeFileSync(target,'console.log('+JSON.stringify('GATE_ID:'+path)+');\n'+(path===failAt?'process.exitCode=7;\n':''));
  }
  const expected=(failAt===files[0]?gates[0]:files).slice().sort();
  for(const args of [[],['--report']]){
   const result=spawnSync(process.execPath,[runner,...args],{cwd,env,encoding:'utf8',timeout:30_000,windowsHide:true});
   assert.ifError(result.error);
   assert.equal(result.signal,null);
   assert.equal(result.status,failAt===files[0]?7:failAt?1:0);
   const output=result.stdout+'\n'+result.stderr;
   assert.doesNotMatch(output,/DECOY_GATE/);
   assert.deepEqual([...output.matchAll(/GATE_ID:([^\r\n]+)/g)].map(match=>match[1]).sort(),expected);
  }
 }
});

test('CLI refuses missing or directory-backed explicit gate files before launch',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh explicit gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const runner=join(root,'tools','run-lab-checks.mjs');
 mkdirSync(dirname(runner),{recursive:true});
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const gates=[];
 runAcceptance({runStage:args=>{gates.push(args.filter(arg=>arg.endsWith('.mjs')));return {status:0}},log:()=>{}});
 for(const path of gates.flat()){
  const target=join(root,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,'console.log('+JSON.stringify('GATE_ID:'+path)+');\n');
 }
 const env={...process.env}; delete env.NODE_TEST_CONTEXT;
 const run=(...args)=>spawnSync(process.execPath,[runner,...args],{cwd:root,env,encoding:'utf8',timeout:30_000,windowsHide:true});
 for(const [index,path] of [[0,'tools/check-architecture.mjs'],[3,'core/store.test.mjs'],[6,'tools/check-saved-lab-report.test.mjs']]){
  const target=join(root,path);
  rmSync(target);
  for(const directory of [false,true]){
   if(directory){mkdirSync(target);writeFileSync(join(target,'index.js'),'console.log("DECOY_DIRECTORY");\n');}
   for(const args of [[],['--report']]){
    const result=run(...args);
    assert.ifError(result.error);
    assert.equal(result.signal,null);
    assert.equal(result.status,1,path);
    assert.match(result.stderr,directory?/Not a regular (test|gate) file:/:/ENOENT/);
    const output=result.stdout+'\n'+result.stderr;
    assert.doesNotMatch(output,/DECOY_DIRECTORY|PASS: all/);
    assert.deepEqual([...output.matchAll(/GATE_ID:([^\r\n]+)/g)].map(m=>m[1]).sort(),gates.slice(0,index).flat().sort());
    if(args.length){
     const report=JSON.parse(result.stdout);
     assert.equal(report.exitCode,1);
     assert.equal(report.stages[index].failureKind,'launch');
     assert.deepEqual(report.stages.map(s=>s.status),[...Array(index).fill('pass'),'fail',...Array(6-index).fill('not_run')]);
    }
   }
  }
  rmSync(target,{recursive:true,force:true});
  writeFileSync(target,'console.log('+JSON.stringify('GATE_ID:'+path)+');\n');
 }
 const retry=run('--report');
 assert.ifError(retry.error);
 assert.equal(retry.status,0);
 assert.deepEqual(JSON.parse(retry.stdout).stages.map(s=>s.status),Array(7).fill('pass'));
});

test('dangling gate links fail before any child executes and allow a repaired retry',{skip:process.platform==='win32'},async t=>{
 const {symlinkSync,unlinkSync,existsSync}=await import('node:fs');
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
 const {symlinkSync,unlinkSync,existsSync}=await import('node:fs');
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

test('valid relative gate symlinks run and directory symlinks fail preflight',{skip:process.platform==='win32'},async t=>{
 const {symlinkSync,existsSync,unlinkSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'emergmesh linked gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const target=join(root,'target.mjs'), linked=join(root,'linked.mjs');
 const directory=join(root,'directory'), bad=join(root,'directory.mjs');
 const marker=join(root,'executed');
 writeFileSync(target,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
 mkdirSync(directory);
 writeFileSync(join(directory,'index.js'),`require('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected');`);
 symlinkSync('target.mjs',linked);
 symlinkSync('directory',bad);
 for(const args of [[bad],['--test',linked,bad],['--test',bad,linked]]){
  const result=spawnGate(args,'pipe',10_000);
  assert.equal(result.status,null);
  assert.match(result.error?.message??'',/Not a regular/);
  assert.equal(existsSync(marker),false);
 }
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  for(const args of [[linked],['--test',linked]]){
   const result=spawnGate(args,'pipe',10_000);
   assert.ifError(result.error);
   assert.equal(result.status,0,String(result.stderr));
   assert.equal(existsSync(marker),true);
   unlinkSync(marker);
  }
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});

test('multi-hop relative gate links fail closed and recover without replacing the alias',{skip:process.platform==='win32'},async t=>{
 const {symlinkSync,existsSync,unlinkSync,readlinkSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'emergmesh multi-hop gate '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const nested=join(root,'nested'), target=join(root,'target.mjs');
 const intermediate=join(nested,'intermediate.mjs'), alias=join(root,'alias.mjs');
 const sibling=join(root,'sibling.mjs'), marker=join(root,'sibling-ran'), targetMarker=join(root,'target-ran');
 mkdirSync(nested);
 writeFileSync(sibling,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran');`);
 writeFileSync(target,`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(targetMarker)},'ran');`);
 symlinkSync('nested/intermediate.mjs',alias);
 symlinkSync('../target.mjs',intermediate);
 const saved=process.env.NODE_TEST_CONTEXT;
 try{
  delete process.env.NODE_TEST_CONTEXT;
  const run=()=>{
   const result=spawnGate(['--test',sibling,alias],'pipe',10_000);
   assert.ifError(result.error);
   assert.equal(result.status,0,String(result.stderr));
   assert.equal(existsSync(marker),true);
   assert.equal(existsSync(targetMarker),true);
   unlinkSync(marker);
   unlinkSync(targetMarker);
  };
  run();
  unlinkSync(intermediate);
  for(const args of [[alias],['--test',sibling,alias],['--test',alias,sibling]]){
   const result=spawnGate(args,'pipe',10_000);
   assert.equal(result.status,null);
   assert.equal(result.error?.code,'ENOENT');
   assert.equal(existsSync(marker),false);
   assert.equal(existsSync(targetMarker),false);
  }
  assert.equal(readlinkSync(alias),'nested/intermediate.mjs');
  symlinkSync('../target.mjs',intermediate);
  run();
 }finally{
  if(saved===undefined)delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT=saved;
 }
});
