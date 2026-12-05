import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('./check-saved-lab-report.mjs',import.meta.url));
const pin='v'+readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
const report=JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node:pin,exitCode:0,
 stages:['architecture','architecture regressions','simulation','storage and gateway',
 'operator walkthrough','standalone recovery','candidate evidence'].map(name=>({name,status:'pass'}))})+'\n';

test('each saved evidence timestamp is checked independently at all three comparisons',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-timestamp-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'gates.json'),side=join(dir,'exit-code.txt'),hook=join(dir,'hook.cjs');
 writeFileSync(file,report);writeFileSync(side,'0\n');
 writeFileSync(hook,`const fs=require('node:fs');
const {openSync:open,fstatSync:fstat,lstatSync:lstat}=fs;
const {TARGET,PHASE,FIELD}=process.env;let watched,descriptorChecks=0,pathChecks=0;
function change(stat){stat[FIELD]+=10000;return stat;}
fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===TARGET)watched=fd;return fd;};
fs.fstatSync=(fd,...args)=>{const stat=fstat(fd,...args);if(fd===watched){descriptorChecks++;if((PHASE==='open'&&descriptorChecks===1)||(PHASE==='read'&&descriptorChecks===2))return change(stat);}return stat;};
fs.lstatSync=(path,...args)=>{const stat=lstat(path,...args);if(path===TARGET&&++pathChecks===2&&PHASE==='path')return change(stat);return stat;};
require('node:module').syncBuiltinESMExports();
`);
 const invoke=(target,phase,field)=>spawnSync(process.execPath,['--require',hook,cli,file,side],{
  encoding:'utf8',timeout:5000,windowsHide:true,env:{...process.env,TARGET:target,PHASE:phase,FIELD:field}});
 for(const target of [file,side]){
  const good=invoke(target,'control','mtimeMs');assert.ifError(good.error);assert.equal(good.status,0,good.stderr);
  assert.equal(JSON.parse(good.stdout).processExitVerified,true);
  for(const phase of ['open','read','path'])for(const field of ['mtimeMs','ctimeMs']){
   const refused=invoke(target,phase,field);const label=`${target} ${phase} ${field}`;
   assert.ifError(refused.error);assert.equal(refused.status,1,label+': '+refused.stderr);
   assert.equal(refused.stdout,'',label);assert.match(refused.stderr,/evidence file changed/,label);
   assert.equal(readFileSync(file,'utf8'),report);assert.equal(readFileSync(side,'utf8'),'0\n');
  }
 }
});
