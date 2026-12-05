import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';

test('production scan refuses nonregular entries rather than silently skipping them',{skip:process.platform==='win32'},async t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-special-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,'tools'));mkdirSync(join(root,'core'));
 const script=join(root,'tools','check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 writeFileSync(join(root,'core','store.mjs'),'export const ok=true;');
 writeFileSync(join(root,'core','notes.txt'),'ordinary non-source file');
 const run=()=>{
  const r=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
  assert.ifError(r.error);return r;
 };
 const good=run();assert.equal(good.status,0,good.stderr);assert.match(good.stdout,/1 production source files checked/);
 const socket=join(root,'core','ghost.mjs');
 const server=createServer();
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve)});
 try{
  const bad=run();assert.equal(bad.status,1,bad.stdout+bad.stderr);
  assert.match(bad.stderr,/nonregular entry in production tree:.*ghost\.mjs/);
  assert.equal(bad.stdout,'');
 }finally{await new Promise(resolve=>server.close(resolve))}
 const restored=run();assert.equal(restored.status,0,restored.stderr);
});
