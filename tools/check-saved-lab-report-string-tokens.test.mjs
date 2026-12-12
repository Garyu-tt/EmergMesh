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

test('CLI distinguishes quoted diagnostic text from structural JSON tokens',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-report-tokens-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt');
 writeFileSync(side,'0\n');
 const base=JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node:pin,exitCode:0,
  stages:stages.map(name=>({name,status:'pass'}))});
 const values=['{"key":1,"key":2}', '\\"key": { }', '"}\\{[ ]', '\\',
  'before\r\n\t"key":0', '\u2028"key":0\u2029'];
 for(const value of values)for(const duplicate of [false,true]){
  const source=base.slice(0,-1)+',"diagnostics":{"key":'+JSON.stringify(value)+
   (duplicate?',"k\\u0065y":2':',"child":{"key":2}')+'}}\n';
  assert.doesNotThrow(()=>JSON.parse(source));
  writeFileSync(file,source);
  const result=spawnSync(process.execPath,[cli,file,side],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,duplicate?1:0,result.stderr);
  if(duplicate){assert.equal(result.stdout,'');assert.match(result.stderr,/duplicate report key/);}
  else assert.deepEqual(JSON.parse(result.stdout),{ok:true,node:pin,passedStages:7,processExitVerified:true});
  assert.equal(readFileSync(file,'utf8'),source);
  assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});
