import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,rmSync} from 'node:fs';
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

test('requires unescaped literal dependency spelling and matches closing quotes',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 for(const code of [
  "import '..\\x2fsim/model.mjs';",
  "import '../\\u0073im/model.mjs';",
  'import("\\u002e./sim/model.mjs");',
  "export {x} from /* comment */ '../\\u{73}im/model.mjs';",
  "require /* comment */ ('../\\sim/model.mjs');",
  "import '../s\\"+'\n'+"im/model.mjs';",
  "import '../sim/model.mjs';",
  "import './helper.test.mjs';"
 ]){
  f.source('core/store.mjs',code);
  rejected(f.run(),/Forbidden production dependencies/);
 }
 for(const code of [
  "import './helper.mjs';",
  "import \"./a'b.mjs\";",
  'import \'./a"b.mjs\';',
  "import './%68elper.mjs?x=1';"
 ]){
  f.source('core/store.mjs',code);
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});

test('composes escaped literal checks with drive paths and extensionless require',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('core/helper.mjs');f.source('sim/model.mjs');
 for(const code of [
  "require /* comment */ ('./helper.TEST');",
  'require("./helper.spec")',
  "require // a\n( './helper.test' );",
  "import 'C:/outside/mod.mjs';",
  'require("Z:outside.mjs")',
  "require('../\\u0073im/model.mjs')",
  "import '../%73im/model.mjs';"
 ]){
  f.source('core/store.mjs',code);rejected(f.run(),/Forbidden production dependencies/);
 }
 for(const code of ["require('./helper.testing');","import './helper.test';",
  "require /* comment */ ('./helper.mjs');","import './helper.mjs';","require('node:fs');"]){
  f.source('core/store.mjs',code);const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});

test('composes template literal edges and CRLF continuations with existing policy',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('core/helper.mjs');f.source('core/helper.test.js');f.source('sim/model.mjs');
 const forbidden=[
  "import(`../sim/model.mjs`);",
  "require /* comment */ (`./helper.test`);",
  "require(`C:/outside/mod.mjs`);",
  "import(`../%73im/model.mjs`);",
  "import(`./helper.test.mjs?x=1`);",
  "import(`../\\u0073im/model.mjs`);",
  "import '../s\\\r\nim/model.mjs';",
  "import(\"../s\\\r\nim/model.mjs\");",
  "require(`../s\\\r\nim/model.mjs`);",
  "import '../sim/model.mjs';",
  "require(\"./helper.spec\");",
  "import(`../sim/$name.mjs`);"
 ];
 const allowed=[
  "import(`./helper.mjs`);",
  "require /* comment */ (`./helper`);",
  "import(`node:fs`);",
  "import(`./%68elper.mjs?x=1`);",
  "require(`./helper.testing`);",
  "import(`./$helper.mjs`);",
  "import(`./${name}.mjs`);",
  "import './helper.mjs';"
 ];
 for(const code of forbidden){f.source('core/store.mjs',code);rejected(f.run(),/Forbidden production dependencies/);}
 for(const code of allowed){f.source('core/store.mjs',code);const result=f.run();assert.equal(result.status,0,result.stderr);}
});

test('rejects every ECMAScript line continuation at literal dependency edges',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('core/helper.mjs');f.source('sim/model.mjs');
 const edges=[];
 for(const quote of ["'",'"','`'])for(const prefix of ['import /* edge */ (','require /* edge */ ('])
  edges.push(spec=>prefix+quote+spec+quote+');');
 for(const quote of ["'",'"'])for(const prefix of ['import ','export {x} from /* edge */ '])
  edges.push(spec=>prefix+quote+spec+quote+';');
 for(const edge of edges){
  for(const ending of ['\n','\r','\r\n','\u2028','\u2029'])for(const [left,right] of [['../s','im/model.mjs'],['./he','lper.mjs']]){
   f.source('core/store.mjs',edge(left+'\\'+ending+right));
   rejected(f.run(),/escaped dependency literal/);
  }
  f.source('core/store.mjs',edge('../sim/model.mjs'));
  rejected(f.run(),/Forbidden production dependencies/);
  f.source('core/store.mjs',edge('./helper.mjs'));
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});
