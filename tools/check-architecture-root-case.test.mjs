import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('production root spellings are canonical across filesystems',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-root-case-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,'tools'));
 const script=join(root,'tools','check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 mkdirSync(join(root,'core'));
 writeFileSync(join(root,'core','ok.mjs'),'export const ok=true;');
 const run=()=>{const r=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});assert.ifError(r.error);return r};
 for(const name of ['API','Domain','Adapters','UI']){
  const path=join(root,name);mkdirSync(path);
  writeFileSync(join(path,'hidden.mjs'),"import '../sim/model.mjs';");
  const result=run();assert.equal(result.status,1,result.stdout+result.stderr);
  assert.match(result.stderr,/noncanonical production root/);
  rmSync(path,{recursive:true});
 }
 mkdirSync(join(root,'core-utils'));
 writeFileSync(join(root,'core-utils','other.mjs'),'export const other=true;');
 const result=run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/1 production source files checked/);
});
