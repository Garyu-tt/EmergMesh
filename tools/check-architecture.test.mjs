import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';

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

test('checks absolute CommonJS paths literally as well as ESM URLs',t=>{
 const f=fixture(t);f.dir('core/hash#dir/sim');f.dir('core/hash#dir/ordinary');
 const paths=[
  ['core/hash#dir/sim/helper.cjs',false],
  ['core/hash#dir/ordinary/helper.cjs',true],
  ['core/hash#dir/ordinary/helper.test.cjs',false],
  ['core/hash#dir/ordinary/helper.spec.cjs',false],
 ];
 if(process.platform!=='win32'){
  f.dir('core/query?dir/tests');f.dir('core/query?dir/ordinary');
  paths.push(['core/query?dir/tests/helper.cjs',false],['core/query?dir/ordinary/helper.cjs',true]);
 }
 for(const [name,allowed] of paths){
  f.source(name);
  const spec=join(f.root,name).replaceAll('\\','/');
  f.source('core/store.cjs',`require('${spec}');`);
  const result=f.run();
  if(allowed)assert.equal(result.status,0,result.stderr);
  else rejected(result,/Forbidden production dependencies/);
 }
});

test('literal absolute CommonJS paths survive failed URL decoding',t=>{
 const f=fixture(t);
 for(const segment of ['literal%2Fname','literal%ZZname','literal%name']){
  for(const [name,allowed] of [['sim/helper.cjs',false],['ordinary/helper.test.cjs',false],['ordinary/helper.cjs',true]]){
   const file='core/'+segment+'/'+name;
   f.dir(file.slice(0,file.lastIndexOf('/')));
   f.source(file,'module.exports=1;');
   const spec=join(f.root,file).replaceAll('\\','/');
   assert.throws(()=>fileURLToPath(new URL(spec,pathToFileURL(join(f.root,'core','store.cjs')))));
   f.source('core/store.cjs',`require('${spec}');`);
   const result=f.run();
   if(allowed)assert.equal(result.status,0,result.stderr);
   else rejected(result,/Forbidden production dependencies/);
  }
 }
});

test('rejects CommonJS test and spec stems resolved through implicit .js',t=>{
 const f=fixture(t);f.dir('core');
 for(const [stem,allowed] of [['helper.test',false],['helper.spec',false],['upper.TEST',false],['mixed.SpEc',false],['ordinary',true]]){
  f.source('core/'+stem+'.js','module.exports=1;');
  for(const spec of ['./'+stem,join(f.root,'core',stem).replaceAll('\\','/')]){
   f.source('core/store.cjs',`require('${spec}');`);
   const actual=spawnSync(process.execPath,[join(f.root,'core','store.cjs')],{encoding:'utf8',timeout:10000});
   assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);
   const result=f.run();
   if(allowed)assert.equal(result.status,0,result.stderr);
   else rejected(result,/Forbidden production dependencies/);
  }
 }
});

test('absolute CommonJS stems and literal names in URL-delimited checkouts',t=>{
 for(const prefix of ['emergmesh-#checkout-','emergmesh-%73im-']){
  const root=mkdtempSync(join(tmpdir(),prefix));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const dir of ['tools','core','core/sim'])mkdirSync(join(root,dir));
  const script=join(root,'tools','check-architecture.mjs');
  copyFileSync(new URL('./check-architecture.mjs',import.meta.url),script);
  const store=join(root,'core','store.cjs');
  for(const [name,stem,allowed] of [['helper.js','helper',true],['helper.test.js','helper.test',false],['helper.spec.js','helper.spec',false],['sim/helper.js','sim/helper',false],['plain.cjs','plain.cjs',true],['plain.test.cjs','plain.test.cjs',false]]){
   writeFileSync(join(root,'core',name),'module.exports=1;');
   const spec=join(root,'core',stem).replaceAll('\\','/');
   writeFileSync(store,`require(${JSON.stringify(spec)});`);
   const native=spawnSync(process.execPath,[store],{encoding:'utf8',timeout:10000});
   assert.ifError(native.error);assert.equal(native.status,0,native.stderr);
   const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:10000});
   assert.ifError(result.error);
   if(allowed)assert.equal(result.status,0,`${prefix} ${stem}: ${result.stderr}`);
   else {assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/Forbidden production dependencies/);}
  }
 }
});
