import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance,spawnGate} from './run-lab-checks.mjs';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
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

// Execute the literal documentation, not a duplicate of its capture logic.
for(const exitCode of [0,7])for(const stderr of [Buffer.alloc(0),Buffer.from('fixture stderr: résumé\n'),Buffer.from([0,255,13,10])])test(`documented shell preserves evidence for native exit ${exitCode}, stderr ${stderr.length} bytes`,t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh [résumé] shell '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const cwd=join(root,'source'),tools=join(cwd,'tools');
 mkdirSync(tools,{recursive:true});
 writeFileSync(join(tools,'run-lab-checks.mjs'),`if(process.argv[2]!=='--report')throw Error('missing report option');\nconsole.log(JSON.stringify({exitCode:${exitCode}}));\nprocess.stderr.write(Buffer.from(${JSON.stringify([...stderr])}));\nprocess.exitCode=${exitCode};\n`);
 const doc=readFileSync(new URL('../docs/offline-lab-acceptance-record.md',import.meta.url),'utf8');
 const windows=process.platform==='win32';
 const pattern=windows?/```powershell\r?\n([\s\S]*?)\r?\n```/:/```sh\r?\n([\s\S]*?)\r?\n```/;
 const match=doc.match(pattern);assert.ok(match,'documented capture recipe missing');
 const script=join(root,windows?'capture.ps1':'capture.sh');
 writeFileSync(script,windows?`$ErrorActionPreference = 'Stop'\n$PSNativeCommandUseErrorActionPreference = $true\n${match[1]}\nif (-not $PSNativeCommandUseErrorActionPreference -or $ErrorActionPreference -ne 'Stop') { throw 'caller preference changed' }\n`: `set -eu\n${match[1]}\n`);
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const capture=()=>spawnSync(windows?'pwsh':'sh',windows?['-NoProfile','-NonInteractive','-File',script]:[script],{cwd,env,encoding:'utf8',timeout:15000,windowsHide:true});
 const result=capture();
 assert.ifError(result.error);assert.equal(result.signal,null);
 assert.equal(result.status,windows?(exitCode===0?0:1):exitCode,result.stderr);
 const evidence=join(root,'evidence');
 assert.deepEqual(readFileSync(join(evidence,'gates.json')),Buffer.from(JSON.stringify({exitCode})+'\n'));
 assert.deepEqual(readFileSync(join(evidence,'gates.stderr')),stderr);
 assert.equal(readFileSync(join(evidence,'exit-code.txt'),'utf8').trim(),String(exitCode));
 {
  // A second run must retain the original evidence, not replace
  // it with the output of a later program invocation.
  const files=['gates.json','gates.stderr','exit-code.txt'].map(file=>join(evidence,file));
  const saved=files.map(file=>readFileSync(file));
  writeFileSync(join(tools,'run-lab-checks.mjs'),"import {writeFileSync} from 'node:fs'; writeFileSync('relaunched','yes'); console.log('{}');\n");
  const repeat=capture();
  assert.ifError(repeat.error);
  assert.equal(repeat.signal,null);
  assert.equal(repeat.status,1,repeat.stderr);
  assert.equal(existsSync(join(cwd,'relaunched')),false);
  files.forEach((file,index)=>assert.deepEqual(readFileSync(file),saved[index]));
 }
});

test('documented POSIX capture retains partial streams without inventing a signaled child exit', {skip:process.platform==='win32'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh [résumé] signal '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const cwd=join(root,'source'),tools=join(cwd,'tools');
 mkdirSync(tools,{recursive:true});
 const runner=join(tools,'run-lab-checks.mjs');
 writeFileSync(runner,"import {writeSync} from 'node:fs'; writeSync(1, '{'); writeSync(2, Buffer.from([0,255,13,10])); process.kill(process.pid,'SIGTERM');\n");
 const doc=readFileSync(new URL('../docs/offline-lab-acceptance-record.md',import.meta.url),'utf8');
 const match=doc.match(/```sh\r?\n([\s\S]*?)\r?\n```/);assert.ok(match,'documented capture recipe missing');
 const script=join(root,'capture.sh');
 writeFileSync(script,`set -eu\n${match[1]}\n`);
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const capture=()=>spawnSync('sh',[script],{cwd,env,encoding:'utf8',timeout:15000});
 const result=capture();
 assert.ifError(result.error);assert.equal(result.signal,null);
 assert.equal(result.status,1,result.stderr);
 assert.match(result.stderr,/Offline checks did not return an exit code/);
 const evidence=join(root,'evidence'),out=join(evidence,'gates.json'),err=join(evidence,'gates.stderr'),status=join(evidence,'exit-code.txt');
 assert.deepEqual(readFileSync(out),Buffer.from('{'));
 assert.deepEqual(readFileSync(err),Buffer.from([0,255,13,10]));
 assert.equal(existsSync(status),false);
 writeFileSync(runner,"import {writeFileSync} from 'node:fs'; writeFileSync('relaunched','yes');\n");
 const repeat=capture();
 assert.ifError(repeat.error);assert.equal(repeat.signal,null);assert.equal(repeat.status,1);
 assert.equal(existsSync(join(cwd,'relaunched')),false);
 assert.deepEqual(readFileSync(out),Buffer.from('{'));
 assert.deepEqual(readFileSync(err),Buffer.from([0,255,13,10]));
 assert.equal(existsSync(status),false);
});

test('documented PowerShell Node capture does not invent a receipt on launch failure',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh [résumé] launch '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const evidence=join(root,'evidence'),preload=join(root,'launch.cjs'),closed=join(root,'closed.json');
 mkdirSync(evidence);
 const doc=readFileSync(new URL('../docs/offline-lab-acceptance-record.md',import.meta.url),'utf8');
 const match=doc.match(/\$capture = @'\r?\n([\s\S]*?)\r?\n'@/);assert.ok(match,'documented Node capture missing');
 writeFileSync(preload,`
const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path');
const open=fs.openSync,close=fs.closeSync,spawn=cp.spawnSync;
const tracked=new Map(),closed=[];
fs.openSync=(file,...args)=>{const fd=open(file,...args);const name=typeof file==='string'?path.basename(file):'';if(name==='gates.json'||name==='gates.stderr')tracked.set(fd,name);return fd;};
fs.closeSync=(fd)=>{close(fd);if(tracked.has(fd)){closed.push(tracked.get(fd));tracked.delete(fd);}};
cp.spawnSync=(file,args,options)=>spawn(${JSON.stringify(join(root,'nonexistent-node'))},args,options);
process.on('exit',()=>fs.writeFileSync(${JSON.stringify(closed)},JSON.stringify(closed)));
`);
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,['--require',preload,'--input-type=commonjs','-e',match[1],'--',evidence],{cwd:root,env,encoding:'utf8',timeout:15000,windowsHide:true});
 assert.ifError(result.error);assert.equal(result.signal,null);
 assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/ENOENT/);
 assert.deepEqual(readFileSync(join(evidence,'gates.json')),Buffer.alloc(0));
 assert.deepEqual(readFileSync(join(evidence,'gates.stderr')),Buffer.alloc(0));
 assert.equal(existsSync(join(evidence,'exit-code.txt')),false);
 assert.deepEqual(JSON.parse(readFileSync(closed,'utf8')).sort(),['gates.json','gates.stderr']);
});
