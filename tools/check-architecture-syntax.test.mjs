import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Structural tripwire only: these are the supported literal dependency forms,
// not a claim that arbitrary JavaScript or dynamic specifiers are parsed.
test('literal dependency forms reject each reserved path segment',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tripwire-syntax-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['tools','core','core/sim','core/lab','core/fixtures','core/tests','core/legacy','core/simulator']){
  mkdirSync(join(root,dir));
  if(dir.startsWith('core/'))writeFileSync(join(root,dir,'model.mjs'),'export const model=1;');
 }
 const script=join(root,'tools','check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 const forms=[
  spec=>`import '${spec}';`,
  spec=>`import {model} from "${spec}";`,
  spec=>`export {model} from '${spec}';`,
  spec=>`const load=()=>import (\n "${spec}" );`,
  spec=>`const model=require (\n '${spec}' );`,
 ];
 const run=code=>{
  writeFileSync(join(root,'core','store.mjs'),code);
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);return result;
 };
 for(const form of forms){
  for(const dir of ['sim','lab','fixtures','tests','legacy']){
   const spec=`./${dir}/model.mjs`;
   const result=run(form(spec));
   assert.equal(result.status,1,form(spec));
   assert.match(result.stderr,/Forbidden production dependencies/);
   assert.ok(result.stderr.includes(' -> '+spec),result.stderr);
   assert.equal(result.stdout,'');
  }
  const good=run(form('./simulator/model.mjs'));
  assert.equal(good.status,0,good.stderr);
  assert.match(good.stdout,/7 production source files checked/);
 }
});
