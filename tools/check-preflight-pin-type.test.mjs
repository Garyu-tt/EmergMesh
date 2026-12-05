import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdtempSync,mkdirSync,rmSync,writeFileSync,symlinkSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('preflight refuses nonregular version pins without blocking and recovers',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-pin-type-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,'tools'));
 const script=join(root,'tools','check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 const pin=join(root,'.node-version'),fifo=join(root,'fifo');
 const run=(ok)=>{
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:3000,killSignal:'SIGKILL'});
  assert.ifError(result.error);
  assert.equal(result.status,ok?0:1,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.ok,ok);
  assert.deepEqual(report.checks.node,ok?{ok:true,required:process.versions.node,actual:process.versions.node}:{ok:false,actual:process.versions.node,reason:'pin-unreadable'});
  for(const name of ['sqlite','git','tar'])assert.equal(report.checks[name].ok,true);
 };
 mkdirSync(pin);run(false);rmSync(pin,{recursive:true});
 const made=spawnSync('mkfifo',[pin,fifo]);assert.ifError(made.error);assert.equal(made.status,0);
 run(false);assert.ok(lstatSync(pin).isFIFO());rmSync(pin);
 symlinkSync(fifo,pin);run(false);assert.ok(lstatSync(pin).isSymbolicLink());assert.ok(lstatSync(fifo).isFIFO());rmSync(pin);
 writeFileSync(pin,process.versions.node+'\n');run(true);
});
