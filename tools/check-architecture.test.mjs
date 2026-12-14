import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,unlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'emergmesh-architecture-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tools=join(root,'tools');
 mkdirSync(tools);
 const script=join(tools,'check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 const dir=name=>{const path=join(root,name);mkdirSync(path,{recursive:true});return path};
 const source=(name,code='export const ok=true;')=>writeFileSync(join(root,name),code);
 const link=(target,name)=>symlinkSync(join(root,target),join(root,name),process.platform==='win32'?'junction':'dir');
 const run=()=>{const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});assert.ifError(result.error);return result};
 return {root,dir,source,link,run};
}
function rejected(result,reason){assert.equal(result.status,1,result.stdout+result.stderr);assert.match(result.stderr,reason)}

test('ordinary sources and absent optional roots are accepted',t=>{
 const f=fixture(t);f.dir('core/nested');f.source('core/nested/store.mjs');
 f.source('core/nested/store.test.mjs',"import '../../sim/model.mjs';");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/1 production source files checked/);
});
test('forbidden dependency remains rejected',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs',"import '../sim/model.mjs';");
 rejected(f.run(),/Forbidden production dependencies/);
});
test('production root linked to a simulator directory is rejected',t=>{
 const f=fixture(t);f.dir('sim');f.source('sim/model.mjs');f.link('sim','core');
 rejected(f.run(),/symlink in production tree/);
});
test('dangling optional production root is rejected even when another root is valid',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');const target=f.dir('outside');
 f.link('outside','api');rmSync(target,{recursive:true});
 rejected(f.run(),/symlink in production tree/);
});
test('nested linked directory remains rejected',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.dir('sim');f.link('sim','core/linked');
 rejected(f.run(),/symlink in production tree/);
});
test('a file occupying an optional production root is rejected',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.source('api');
 rejected(f.run(),/non-directory in production tree/);
});
test('empty production tree remains rejected',t=>{
 const f=fixture(t);f.dir('core');rejected(f.run(),/No production source scanned/);
});

test('rejects percent-encoded forbidden ESM directory names',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');
 f.source('core/store.mjs',"import '../%73im/model.mjs';");
 rejected(f.run(),/Forbidden production dependencies/);
});
test('rejects test and spec module URLs with query or fragment suffixes',t=>{
 const f=fixture(t);f.dir('core');f.source('core/helper.test.mjs');f.source('core/helper.spec.mjs');
 for(const spec of ['./helper.test.mjs?cache=1','./helper.spec.mjs#fixture','./helper%2etest.mjs']){
  f.source('core/store.mjs',`import '${spec}';`);
  rejected(f.run(),/Forbidden production dependencies/);
 }
});
test('allows ordinary production ESM URLs with encoded names and suffixes',t=>{
 const f=fixture(t);f.dir('core');f.source('core/helper.mjs');
 f.source('core/store.mjs',"import './%68elper.mjs?cache=1#v';");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/2 production source files checked/);
});

test('rejects absolute file URLs to forbidden or outside-root modules',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');
 for(const path of [join(f.root,'sim','model.mjs'),join(f.root,'..','outside.mjs')]){
  f.source('core/store.mjs',`import '${pathToFileURL(path).href}?v=1';`);
  rejected(f.run(),/Forbidden production dependencies/);
 }
});
test('allows absolute file URLs to ordinary production modules',t=>{
 const f=fixture(t);f.dir('core');f.source('core/helper.mjs');
 f.source('core/store.mjs',`import '${pathToFileURL(join(f.root,'core','helper.mjs')).href}#v';`);
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/2 production source files checked/);
});

test('rejects slash-prefixed absolute ESM paths to forbidden, test and outside-root modules',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.test.mjs');
 for(const path of [join(f.root,'sim','model.mjs'),join(f.root,'core','helper.test.mjs'),join(f.root,'..','outside.mjs')]){
  const spec=pathToFileURL(path).pathname+'?v=1';
  f.source('core/store.mjs',"import '"+spec+"';");
  rejected(f.run(),/Forbidden production dependencies/);
 }
});
test('allows slash-prefixed absolute ESM paths to ordinary production modules',t=>{
 const f=fixture(t);f.dir('core');f.source('core/helper.mjs');
 const spec=pathToFileURL(join(f.root,'core','helper.mjs')).pathname+'#v';
 f.source('core/store.mjs',"import '"+spec+"';");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/2 production source files checked/);
});

test('rejects case variants of forbidden directories and test module names on every host',t=>{
 const f=fixture(t);f.dir('core');f.dir('SiM');f.source('SiM/model.mjs');f.source('core/helper.TEST.mjs');
 for(const spec of ['../SiM/model.mjs','../SIM/model.mjs','./helper.TEST.mjs','./helper.SpEc.mjs?x=1','../%53iM/model.mjs']){
  f.source('core/store.mjs',`import '${spec}';`);
  rejected(f.run(),/Forbidden production dependencies/);
 }
});
test('excludes case-variant test sources but permits similarly named production dependencies',t=>{
 const f=fixture(t);f.dir('core/simulator');f.source('core/simulator/helper.mjs');
 f.source('core/helper.TEST.mjs',"import '../sim/model.mjs';");
 f.source('core/store.mjs',"import './simulator/helper.mjs';");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/2 production source files checked/);
});

test('scans case-variant source extensions but skips case-variant test extensions',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');
 f.source('core/helper.mjs');f.source('core/store.JS',"require('../sim/model.mjs');");
 rejected(f.run(),/Forbidden production dependencies/);
 f.source('core/store.JS',"module.exports=1;");
 f.source('core/helper.TEST.JS',"require('../sim/model.mjs');");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/2 production source files checked/);
});

// The tree policy applies to all directory entries before source filtering,
// even when an entry is dangling or its name resembles an excluded test.
test('production tree rejects file links before extension and test filtering',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-file-links-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['tools','core/nested','sim'])mkdirSync(join(root,dir),{recursive:true});
 const script=join(root,'tools/check-architecture.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
 writeFileSync(join(root,'core/nested/store.mjs'),'export const ok=true;');
 const target=join(root,'sim/model.mjs');
 writeFileSync(target,'export const synthetic=true;');
 const run=()=>{
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);return result;
 };
 const clean=()=>{
  const result=run();assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/1 production source files checked/);
 };
 clean();
 for(const name of ['linked.mjs','linked.test.mjs','linked.SPEC.JS','linked.txt']){
  const link=join(root,'core/nested',name);
  try{symlinkSync(target,link,'file')}catch(e){
   if(process.platform==='win32'&&e.code==='EPERM'){t.skip('Windows file symlink privilege unavailable');return}
   throw e;
  }
  try{
   for(const dangling of [false,true]){
    if(dangling)unlinkSync(target);
    const result=run();
    assert.equal(result.status,1,`${name}, dangling=${dangling}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr,/symlink in production tree:/);
    assert.ok(result.stderr.includes(link),result.stderr);
   }
  }finally{
   unlinkSync(link);
   writeFileSync(target,'export const synthetic=true;');
  }
  clean();
 }
});
