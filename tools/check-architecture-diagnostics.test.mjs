import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('reports every forbidden dependency once and preserves remaining diagnostics after repair',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-tripwire-diagnostics-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const script=join(root,'tools','check-architecture.mjs');
 for(const dir of ['tools','core','api','ui'])mkdirSync(join(root,dir));
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 const cases=[
  ['core','store.mjs','../sim/model.mjs'],
  ['core','store.mjs','../%6cab/helper.mjs'],
  ['api','gateway.mjs','./helper.spec.mjs?cache=1'],
  ['ui','view.mjs','../fixtures/view.mjs'],
 ];
 const active=new Set(cases);
 function run(){
  for(const [dir,file] of cases){
   const specs=cases.filter(c=>c[0]===dir&&c[1]===file&&active.has(c));
   writeFileSync(join(root,dir,file),specs.map(c=>`import '${c[2]}';`).join('\n')+'\nexport const ok=true;\n');
  }
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);
  if(active.size===0){
   assert.equal(result.status,0,result.stderr);
   assert.match(result.stdout,/3 production source files checked/);
   return;
  }
  assert.equal(result.status,1,result.stdout+result.stderr);
  assert.match(result.stderr,/Forbidden production dependencies:/);
  const lines=result.stderr.split(/\r?\n/).filter(line=>line.includes(' -> ')&&!line.includes('violations.join'));
  assert.deepEqual(lines.sort(),[...active].map(([dir,file,spec])=>join(dir,file)+' -> '+spec).sort());
 }
 run();
 for(const item of cases){active.delete(item);run();}
});
