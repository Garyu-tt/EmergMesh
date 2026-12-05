import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance} from './run-lab-checks.mjs';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';

test('local lab runner includes every gate and reports success only at the end',()=>{
 const calls=[], logs=[];
 const status=runAcceptance({runStage:args=>{calls.push(args);return {status:0}},log:s=>logs.push(s)});
 assert.equal(status,0);
 assert.deepEqual(calls,[
  ['tools/check-architecture.mjs'],
  ['--test','tools/check-architecture.test.mjs'],
  ['sim/test.mjs'],
  ['--test','core/store.test.mjs','api/workspace-gateway.test.mjs',
   'core/wal-snapshot.test.mjs','core/receipt-atomicity.test.mjs','core/delivery.test.mjs','tools/run-lab-checks.test.mjs'],
  ['tools/verify-lab-recovery.mjs']
 ]);
 assert.equal(logs.at(-1),'PASS: all 5 offline gates');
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

// Real CLI subprocesses, with synthetic gates instead of product fixtures.
test('lab CLI resolves its own root and propagates a real child exit',t=>{
 const sandbox=mkdtempSync(join(tmpdir(),'emergmesh-runner-cli-'));
 t.after(()=>rmSync(sandbox,{recursive:true,force:true}));
 const root=join(sandbox,'synthetic root'),outside=join(sandbox,'outside');
 mkdirSync(outside);
 for(const dir of ['tools','sim','core','api'])mkdirSync(join(root,dir),{recursive:true});
 const runner=join(root,'tools','run-lab-checks.mjs');
 copyFileSync(new URL('./run-lab-checks.mjs',import.meta.url),runner);
 const marker=join(root,'ran.txt');
 const gates=['tools/check-architecture.mjs','tools/check-architecture.test.mjs','sim/test.mjs',
  'core/store.test.mjs','api/workspace-gateway.test.mjs','core/wal-snapshot.test.mjs',
  'core/receipt-atomicity.test.mjs','core/delivery.test.mjs','tools/run-lab-checks.test.mjs',
  'tools/verify-lab-recovery.mjs'];
 for(const gate of gates)writeFileSync(join(root,gate),
  `import {appendFileSync} from 'node:fs';\nappendFileSync('ran.txt',${JSON.stringify(gate+'\n')});\n`);
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const invoke=(...args)=>spawnSync(process.execPath,[runner,...args],{cwd:outside,env,encoding:'utf8',timeout:30_000});
 for(const [args,status] of [[['--help'],0],[['--unknown'],2],[['--help','extra'],2]]){
  const result=invoke(...args);assert.ifError(result.error);assert.equal(result.status,status);
  assert.match(status===0?result.stdout:result.stderr,/Usage:/);assert.equal(existsSync(marker),false);
 }
 let result=invoke();assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/PASS: all 5 offline gates/);
 assert.deepEqual(readFileSync(marker,'utf8').trim().split('\n').sort(),[...gates].sort());
 rmSync(marker);
 writeFileSync(join(root,'sim/test.mjs'),`import {appendFileSync} from 'node:fs';\nappendFileSync('ran.txt','sim/test.mjs\\n');\nprocess.exitCode=7;\n`);
 result=invoke();assert.ifError(result.error);assert.equal(result.status,7,result.stderr);
 assert.match(result.stderr,/FAILED: simulation \(exit 7\)/);assert.doesNotMatch(result.stdout,/PASS: all/);
 assert.deepEqual(readFileSync(marker,'utf8').trim().split('\n'),gates.slice(0,3));
 assert.equal(existsSync(join(outside,'ran.txt')),false);
});
