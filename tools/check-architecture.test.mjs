import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,rmSync,lstatSync} from 'node:fs';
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

test('rejects nonregular production source entries without reading them', {skip:process.platform==='win32'}, t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.dir('api/nested');
 const fifo=name=>{
  const path=join(f.root,name);
  const result=spawnSync('mkfifo',[path],{encoding:'utf8',timeout:5000});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  return path;
 };
 for(const name of ['core/pipe.mjs','api/nested/pipe.TSX']){
  const path=fifo(name);
  try{
   rejected(f.run(),/nonregular production source/);
   assert.ok(lstatSync(path).isFIFO());
  }finally{rmSync(path)}
 }
 fifo('core/notes.txt');fifo('core/helper.TEST.MJS');
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/1 production source files checked/);
});

test('classifies live Unix sockets by root and source filename, with clean retry',{skip:process.platform==='win32'},async t=>{
 const {createServer}=await import('node:net');
 const f=fixture(t);f.dir('core/nested');f.source('core/store.mjs');
 for(const [name,reason] of [
  ['api',/non-directory in production tree/],
  ['core/nested/module.mjs',/nonregular production source/],
  ['core/nested/module.TSX',/nonregular production source/],
  ['core/nested/module.TEST.mjs',null],
  ['core/nested/notes.txt',null]
 ]){
  const path=join(f.root,name),server=createServer();
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(path,resolve)});
  try{
   const result=f.run();
   if(reason)rejected(result,reason);
   else{assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/1 production source files checked/)}
   assert.ok(lstatSync(path).isSocket());
  }finally{await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
  rmSync(path,{force:true});
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);assert.match(retry.stdout,/1 production source files checked/);
 }
});

test('source-shaped and excluded-name directories remain traversable',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 for(const name of ['module.mjs','module.TEST.MJS','notes.txt']){
  const folder='core/'+name;f.dir(folder);f.source(folder+'/child.mjs');
  const good=f.run();assert.equal(good.status,0,good.stderr);assert.match(good.stdout,/2 production source files checked/);
  f.source(folder+'/child.mjs',"import '../../sim/model.mjs';");
  rejected(f.run(),/Forbidden production dependencies/);
  rmSync(join(f.root,folder),{recursive:true});
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);assert.match(retry.stdout,/1 production source files checked/);
 }
});

test('excluded-name links still fail before filename filtering',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.dir('outside');
 for(const name of ['module.TEST.MJS','notes.txt']){
  const link='core/'+name;f.link('outside',link);
  rejected(f.run(),/symlink in production tree/);
  rmSync(join(f.root,link));
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);assert.match(retry.stdout,/1 production source files checked/);
 }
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

test('checks dynamic imports and re-exports with decoded URL targets',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');
 f.source('core/helper.mjs');f.source('core/helper.test.mjs');
 const forms=[spec=>`export * from '${spec}';`,spec=>`export {ok} from "${spec}";`,spec=>`import(\n '${spec}'\n);`];
 const forbidden=['../%73im/model.mjs?x=1','./helper%2etest.mjs#v',pathToFileURL(join(f.root,'sim','model.mjs')).href+'#v'];
 for(const form of forms){
  for(const spec of forbidden){
   f.source('core/store.mjs',form(spec));
   const bad=f.run();rejected(bad,/Forbidden production dependencies/);
   assert.ok(bad.stderr.includes(' -> '+spec),bad.stderr);
   assert.doesNotMatch(bad.stdout,/Architecture tripwire:/);
   f.source('core/store.mjs',form('./%68elper.mjs?x=1#v'));
   const good=f.run();assert.equal(good.status,0,good.stderr);assert.match(good.stdout,/2 production source files checked/);
  }
 }
});

test('checks literal dependency edges separated by lexical comments',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 for(const code of [
  "import /* comment */ '../sim/model.mjs';",
  "import x from /* comment */ '../sim/model.mjs';",
  "export {x} from // comment\n '../sim/model.mjs';",
  "import /*a*/ ( /*b*/ '../sim/model.mjs');",
  "require // a\n( // b\n '../sim/model.mjs');",
  "import // a\u2028 '../sim/model.mjs';",
  "import '../sim/model.mjs';"
 ]){
  f.source('core/store.mjs',code);
  rejected(f.run(),/Forbidden production dependencies/);
  f.source('core/store.mjs',code.replace('../sim/model.mjs','./helper.mjs'));
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});


test('checks line-comment boundaries for every JavaScript line terminator',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('core/helper.mjs');f.source('sim/model.mjs');
 for(const end of ['\r','\n','\r\n','\u2028','\u2029'])for(const form of [
  s=>'import // a'+end+" '"+s+"';",
  s=>'import // a'+end+"(// b"+end+"'"+s+"');",
  s=>'require // a'+end+"(// b"+end+"'"+s+"');",
  s=>'export * from // a'+end+" '"+s+"';"
 ]){
  f.source('core/store.mjs',form('../sim/model.mjs'));
  rejected(f.run(),/Forbidden production dependencies/);
  f.source('core/store.mjs',form('./helper.mjs'));
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});

test('reports simultaneous forbidden dependencies without counting excluded sources',t=>{
 const f=fixture(t);
 const roots=['core','domain','adapters','api','ui'];
 for(const root of roots){
  f.dir(root+'/nested');
  f.source(root+'/nested/excluded.TEST.mjs',"import '../../sim/excluded.mjs';");
  f.source(root+'/nested/excluded.spec.ts',"import '../../sim/excluded-spec.mjs';");
 }
 const empty=f.run();rejected(empty,/No production source scanned/);
 assert.doesNotMatch(empty.stdout,/Architecture tripwire:/);
 for(const root of roots){
  f.source(root+'/nested/store.mjs',"import '../../sim/"+root+".mjs';\nimport '../../lab/"+root+".mjs';");
 }
 const bad=f.run();rejected(bad,/Forbidden production dependencies/);
 assert.doesNotMatch(bad.stdout,/Architecture tripwire:/);
 assert.doesNotMatch(bad.stderr,/excluded(?:-spec)?\.mjs/);
 for(const root of roots)for(const reserved of ['sim','lab']){
  const edge=join(root,'nested','store.mjs')+' -> ../../'+reserved+'/'+root+'.mjs';
  assert.equal(bad.stderr.split('\n').filter(line=>line.trim()===edge).length,1,bad.stderr);
 }
 for(const root of roots)f.source(root+'/nested/store.mjs');
 const good=f.run();assert.equal(good.status,0,good.stderr);
 assert.match(good.stdout,/^Architecture tripwire: 5 production source files checked\s*$/);
});
