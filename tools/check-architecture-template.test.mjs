import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('tripwire checks unescaped constant dynamic-import and require templates',t=>{
 const root=mkdtempSync(join(tmpdir(),'architecture-template-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['tools','core','sim'])mkdirSync(join(root,dir));
 const script=join(root,'tools','check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 writeFileSync(join(root,'sim','model.cjs'),'module.exports=42;');
 writeFileSync(join(root,'core','helper.cjs'),'module.exports=42;');
 writeFileSync(join(root,'core','helper.test.cjs'),'module.exports=42;');
 const vectors=[
  ['import(`../sim/model.cjs`)',true],
  ['import(`../%73im/model.cjs?x=1`)',true],
  ['require(`../sim/model.cjs`)',true],
  ['require(`./helper.test.cjs`)',true],
  ['import(`./helper.cjs`)',false],
  ['require(`./helper.cjs`)',false],
  ['import(`../${"core"}/helper.cjs`)',false],
 ];
 for(const [expression,blocked] of vectors){
  const file=join(root,'core','store.cjs');
  writeFileSync(file,`Promise.resolve(${expression}).then(()=>console.log('loaded'));`);
  const actual=spawnSync(process.execPath,[file],{encoding:'utf8',timeout:10000});
  assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);assert.match(actual.stdout,/loaded/);
  const checked=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
  assert.ifError(checked.error);assert.equal(checked.status,blocked?1:0,expression+' '+checked.stderr);
  if(blocked)assert.match(checked.stderr,/Forbidden production dependencies/);
 }
});
