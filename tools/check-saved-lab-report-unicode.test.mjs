import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runAcceptance} from './run-lab-checks.mjs';

const pin='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
function record(){
 let report;
 assert.equal(runAcceptance({runStage:()=>({status:0}),log:()=>{},report:r=>{report=r}}),0);
 return {...report,node:pin};
}

test('CLI detects decoded Unicode key collisions without normalizing distinct keys',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-unicode-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 const base=JSON.stringify(record());
 writeFileSync(side,'0\r\n');
 const cases=[
  ['{"é":1,"e\\u0301":2}',true],
  ['{"😀":1,"😃":2}',true],
  ['{"\\ud800":1,"\\ud801":2}',true],
  ['{"é":1,"\\u00e9":2}',false],
  ['{"😀":1,"\\ud83d\\ude00":2}',false],
  ['{"\\ud800":1,"\\uD800":2}',false],
  ['{"a/b":1,"a\\/b":2}',false],
  ['{"\\u0000":1,"\\u0000":2}',false],
 ];
 for(const [diagnostics,pass] of cases){
  const source=base.slice(0,-1)+',"diagnostics":'+diagnostics+'}\n';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,pass?0:1,result.stderr);
  if(pass)assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  else{
   assert.equal(result.stdout,'');
   assert.match(result.stderr,/duplicate report key/);
  }
  assert.deepEqual(readFileSync(file),Buffer.from(source));
  assert.equal(readFileSync(side,'utf8'),'0\r\n');
 }
});
