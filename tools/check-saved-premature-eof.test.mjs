import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// A syntactically valid prefix is not proof that the entire evidence was read.
test('CLI refuses premature EOF despite a valid prefix and unchanged metadata',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-premature-eof-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const report=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs'),marker=join(dir,'marker');
 const node='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
 const stages=['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'];
 const json=JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node,exitCode:0,stages:stages.map(name=>({name,status:'pass'}))});
 writeFileSync(report,json+'\n');writeFileSync(side,'0\n');
 const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
 const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,report,side],{encoding:'utf8',timeout:5000});
 for(const [target,prefix] of [[report,json],[side,'0']]){
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  rmSync(marker,{force:true});
  writeFileSync(hook,`const fs=require('node:fs');
const target=${JSON.stringify(target)}, marker=${JSON.stringify(marker)}, limit=${Buffer.byteLength(prefix)};
const open=fs.openSync,read=fs.readSync,close=fs.closeSync;let fd=-1,total=0;
fs.openSync=(path,...args)=>{const result=open(path,...args);if(path===target)fd=result;return result;};
fs.readSync=(handle,buffer,offset,length,position)=>{if(handle!==fd)return read(handle,buffer,offset,length,position);if(total===limit){fs.appendFileSync(marker,'eof\\n');return 0;}const count=read(handle,buffer,offset,Math.min(length,limit-total),position);total+=count;return count;};
fs.closeSync=handle=>{const tracked=handle===fd;const result=close(handle);if(tracked){fd=-1;fs.appendFileSync(marker,'close\\n');}return result;};
require('node:module').syncBuiltinESMExports();`);
  const result=invoke('--require',hook);
  assert.ifError(result.error);assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
  assert.equal(readFileSync(marker,'utf8'),'eof\nclose\n');
  assert.equal(readFileSync(report,'utf8'),json+'\n');assert.equal(readFileSync(side,'utf8'),'0\n');
 }
});
