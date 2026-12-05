import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
const pin='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
const valid=JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node:pin,exitCode:0,stages:['architecture','architecture regressions','simulation','storage and gateway','operator walkthrough','standalone recovery','candidate evidence'].map(name=>({name,status:'pass'}))})+'\n';
for(const which of ['report','status'])for(const mask of [false,true]){
 test(`final ${which} symlink refusal (mask metadata: ${mask})`,{skip:process.platform==='win32'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-final-symlink-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
  const target=which==='report'?file:side;
  const expected=which==='report'?valid:'0\n';
  writeFileSync(file,valid);writeFileSync(side,'0\n');
  const invoke=(...args)=>spawnSync(process.execPath,[...args,cli,file,side],{encoding:'utf8',timeout:5000});
  const control=invoke();assert.ifError(control.error);assert.equal(control.status,0,control.stderr);
  writeFileSync(hook,[
   "const fs=require('node:fs');const stat=fs.lstatSync;let first;",
   "const target="+JSON.stringify(target)+",mask="+mask+";",
   "fs.lstatSync=(path,...args)=>{if(path!==target)return stat(path,...args);if(!first){first=stat(path,...args);return first;}fs.renameSync(path,path+'.old');fs.symlinkSync(path+'.old',path);const s=stat(path,...args);if(!s.isSymbolicLink())throw Error('fixture failed');if(mask)for(const key of ['size','mtimeMs','ctimeMs','dev','ino'])s[key]=first[key];return s;};",
   "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=invoke('--require',hook);assert.ifError(result.error);
  assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');assert.match(result.stderr,/evidence file changed/);
  assert.equal(lstatSync(target).isSymbolicLink(),true);
  assert.equal(readFileSync(target+'.old','utf8'),expected);assert.equal(readFileSync(target,'utf8'),expected);
  assert.equal(readFileSync(which==='report'?side:file,'utf8'),which==='report'?'0\n':valid);
 });
}
