import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('tripwire checks decoded hexadecimal and Unicode module literals',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-escaped-import-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['tools','core','sim'])mkdirSync(join(root,dir));
 const checker=join(root,'tools','check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),checker);
 for(const name of ['sim/model.mjs','core/helper.test.mjs','core/helper.mjs'])writeFileSync(join(root,name),'export const ok=true;');
 const entry=join(root,'core','entry.mjs');
 const run=path=>{const r=spawnSync(process.execPath,[path],{encoding:'utf8',timeout:10000});assert.ifError(r.error);return r};
 const cases=[
  [String.raw`import '../s\u0069m/model.mjs';`,true],
  [String.raw`import '\x2e\x2e/sim/model.mjs';`,true],
  [String.raw`export {ok} from '../s\u{69}m/model.mjs';`,true],
  [String.raw`await import('./helper\x2etest.mjs');`,true],
  [String.raw`import './\u0068elper.mjs';`,false],
  [String.raw`await import('./h\x65lper.mjs');`,false],
 ];
 for(const [code,forbidden] of cases){
  writeFileSync(entry,code);
  const loaded=run(entry);assert.equal(loaded.status,0,loaded.stderr);
  const r=run(checker);assert.equal(r.status,forbidden?1:0,code+'\n'+r.stderr);
  if(forbidden)assert.match(r.stderr,/Forbidden production dependencies/);
 }
});
