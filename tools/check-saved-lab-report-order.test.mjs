import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const pin='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
const stages=['architecture','architecture regressions','simulation','storage and gateway',
 'operator walkthrough','standalone recovery','candidate evidence'];

test('CLI never inspects exit sidecar after invalid report and accepts clean retry',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-order-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),preload=join(dir,'hook.cjs');
 const valid=JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node:pin,exitCode:0,
  stages:stages.map(name=>({name,status:'pass'}))});
 const status=Buffer.from('0\n');writeFileSync(side,status);
 writeFileSync(preload,[
  "const fs=require('node:fs'),side="+JSON.stringify(side)+";",
  "for(const name of ['lstatSync','openSync']){const original=fs[name];fs[name]=(path,...args)=>{if(path===side)process.stderr.write('sidecar '+name+'\\n');return original(path,...args);};}",
  "require('node:module').syncBuiltinESMExports();",
 ].join('\n'));
 const invoke=()=>spawnSync(process.execPath,['--require',preload,cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
 for(const [bytes,diagnostic] of [
  [Buffer.from('{'),/JSON|property name/],
  [Buffer.from(valid.replace('"exitCode":0','"exitCode":1,"exitCode":0')),/duplicate report key/],
  [Buffer.from(valid.replace('"exitCode":0','"exitCode":1')),/report exit code is not zero/],
  [Buffer.from(valid.replace(pin,'v0.0.0')),/does not match the trusted pin/],
  [Buffer.from(valid.replace('"status":"pass"','"status":"fail"')),/expected passed stage/],
 ]){
  writeFileSync(file,bytes);
  const refused=invoke();assert.ifError(refused.error);assert.equal(refused.signal,null);
  assert.equal(refused.status,1,refused.stderr);assert.equal(refused.stdout,'');
  assert.match(refused.stderr,diagnostic);assert.doesNotMatch(refused.stderr,/sidecar (lstatSync|openSync)/);
  assert.deepEqual(readFileSync(file),bytes);assert.deepEqual(readFileSync(side),status);
  writeFileSync(file,valid);
  const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stderr,/sidecar lstatSync/);assert.match(retry.stderr,/sidecar openSync/);
  assert.deepEqual(JSON.parse(retry.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),valid);assert.deepEqual(readFileSync(side),status);
 }
});
