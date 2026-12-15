import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,rmSync,lstatSync,renameSync} from 'node:fs';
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

test('rejects escaped dependency literals without interpreting JavaScript escapes',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 const bad=[
  "import '../\\u0073im/model.mjs';",
  'import x from "\\x2e\\x2e/sim/model.mjs";',
  "export {x} from '../\\u{73}im/model.mjs';",
  'import /* comment */ ("../s\\u0069m/model.mjs");',
  "require('../s\\x69m/model.mjs');",
  "import '../s\\\nim/model.mjs';",
  'import "./helper\\u002emjs";',
  "import './a\\'b.mjs';",
  "import 'node:\\u0066s';",
 ];
 for(const code of bad){
  f.source('core/store.mjs',code);rejected(f.run(),/escaped dependency literal/);
 }
 for(const code of ["import './helper.mjs';", "import './%68elper.mjs?cache=1#v';", "import 'node:fs';", "import /* comment */('./helper.mjs');", "import \"./a'b.mjs\";", `import './a"b.mjs';`]){
  f.source('core/store.mjs',code);const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});

test('refuses escaped dependency line continuations including Windows CRLF',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 for(const template of [
  s=>"import '"+s+"';",s=>'export {x} from "'+s+'";',
  s=>"import /* comment */ ('"+s+"');",s=>'require("'+s+'");'
 ]){
  for(const newline of ['\r\n','\r','\n','\u2028','\u2029']){
   f.source('core/store.mjs',template('../s\\'+newline+'im/model.mjs'));
   rejected(f.run(),/escaped dependency literal/);
  }
  f.source('core/store.mjs',template('./helper.mjs'));
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
});

test('combines template dependencies with lexical gaps and escape refusal',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 const tick=String.fromCharCode(96);
 for(const fn of ['import','require'])for(const gap of ['', ' /* gap */ ', ' // gap\n ']){
  for(const spec of ['../sim/model.mjs','../%73im/model.mjs','./helper.test.mjs?x=1','../../outside.mjs']){
   f.source('core/store.mjs',fn+gap+'('+gap+tick+spec+tick+');');
   rejected(f.run(),/Forbidden production dependencies/);
  }
  for(const spec of ['../s\\u0069m/model.mjs','../s\\\r\nim/model.mjs']){
   f.source('core/store.mjs',fn+gap+'('+gap+tick+spec+tick+');');
   rejected(f.run(),/escaped dependency literal/);
  }
  for(const spec of ['./helper.mjs','./%68elper.mjs?x=1','node:fs','./$name.mjs','../${name}/model.mjs']){
   f.source('core/store.mjs',fn+gap+'('+gap+tick+spec+tick+');');
   const result=f.run();assert.equal(result.status,0,result.stderr);
  }
 }
});

test('checks opposite quote characters and literal absolute template targets',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');f.source('sim/model.mjs');f.source('core/helper.mjs');
 for(const [quote,opposite] of [['"',"'"],["'",'"']])for(const form of [
  s=>'import '+s+';',s=>'export * from '+s+';',s=>'import('+s+');',s=>'require('+s+');'
 ]){
  f.source('core/store.mjs',form(quote+'../sim/a'+opposite+'b.mjs'+quote));
  rejected(f.run(),/Forbidden production dependencies/);
  f.source('core/store.mjs',form(quote+'./a'+opposite+'b.mjs'+quote));
  const result=f.run();assert.equal(result.status,0,result.stderr);
 }
 const spec=join(f.root,'core','hash#dir','sim','helper.cjs').replaceAll('\\','/');
 f.source('core/store.mjs','require('+String.fromCharCode(96)+spec+String.fromCharCode(96)+');');
 rejected(f.run(),/Forbidden production dependencies/);
});


test('rejects malformed UTF-8 source without confusing a genuine replacement character',t=>{
 const f=fixture(t);f.dir('core');
 const path='core/store.mjs';
 for(const bytes of [[0x80],[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0xe2,0x82]]){
  f.source(path,Buffer.concat([Buffer.from('// '),Buffer.from(bytes),Buffer.from('\nexport const ok=true;')]));
  const result=f.run();rejected(result,/invalid UTF-8 production source/);
  assert.equal(result.stdout,'');
  f.source(path,'\uFEFF// café 😀 \uFFFD\nexport const ok=true;');
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/1 production source files checked/);
 }
 f.source(path,'// \uFFFD\nexport const ok=true;');
 const valid=f.run();assert.equal(valid.status,0,valid.stderr);
 f.source(path,"\uFEFFimport '../sim/model.mjs';");
 rejected(f.run(),/Forbidden production dependencies/);
});

test('checks resolved bare-dot and extensionless CommonJS entries with strict UTF-8 scanner',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.js','module.exports=42;');
 f.source('core/helper.test.js','module.exports=43;');
 f.source('sim/hidden.cjs','module.exports=43;');
 for(const allowed of [true,false])for(const spec of ['.','..','./helper'+(allowed?'':'.test')])for(const quote of ['"', "'",String.fromCharCode(96)]){
  f.source('core/package.json',JSON.stringify({main:allowed?'helper.js':'../sim/hidden.cjs'}));
  f.source('package.json',JSON.stringify({main:allowed?'core/helper.js':'sim/hidden.cjs'}));
  f.source('core/entry.cjs','require('+quote+spec+quote+');');
  const actual=spawnSync(process.execPath,['-e',"console.log(require('node:module').createRequire(process.argv[1])(process.argv[2]))",join(f.root,'core','entry.cjs'),spec],{encoding:'utf8',timeout:10000});
  assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);
  assert.equal(actual.stdout.trim(),allowed?'42':'43');
  const result=f.run();
  if(allowed)assert.equal(result.status,0,result.stderr);
  else rejected(result,/Forbidden production dependencies/);
 }
});

test('literal dependencies check existing canonical targets outside scanned roots',t=>{
 const parent=mkdtempSync(join(tmpdir(),'emergmesh-alias-'));
 t.after(()=>rmSync(parent,{recursive:true,force:true}));
 const root=join(parent,'repo'),core=join(root,'core'),tools=join(root,'tools'),sim=join(root,'sim'),outside=join(parent,'outside');
 for(const dir of [core,tools,sim,outside])mkdirSync(dir,{recursive:true});
 const checker=join(tools,'check-architecture.mjs'),entry=join(core,'entry.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),checker);
 for(const dir of [core,sim,outside])writeFileSync(join(dir,'helper.mjs'),'export const ok=true;');
 const link=(name,target)=>symlinkSync(target,join(root,name),process.platform==='win32'?'junction':'dir');
 link('safe-alias',core);link('sim-alias',sim);link('outside-alias',outside);
 for(const [alias,allowed] of [['sim-alias',false],['outside-alias',false],['safe-alias',true]]){
  for(const spec of ['../'+alias+'/helper.mjs',pathToFileURL(join(root,alias,'helper.mjs')).href+'?v=1']){
   writeFileSync(entry,`import {ok} from '${spec}'; if(!ok)throw Error('fixture');`);
   const actual=spawnSync(process.execPath,[entry],{encoding:'utf8',timeout:10000});
   assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);
   const result=spawnSync(process.execPath,[checker],{encoding:'utf8',timeout:10000});
   assert.ifError(result.error);assert.equal(result.status,allowed?0:1,spec+'\n'+result.stdout+result.stderr);
   if(!allowed)assert.match(result.stderr,/Forbidden production dependencies/);
  }
 }
 // Unresolved literals retain the existing lexical-only policy.
 writeFileSync(entry,"import './not-created.mjs';");
 const result=spawnSync(process.execPath,[checker],{encoding:'utf8',timeout:10000});
 assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
});

test('canonical targets are relative to the canonical checkout root',t=>{
 const outer=mkdtempSync(join(tmpdir(),'emergmesh-root-alias-'));
 t.after(()=>rmSync(outer,{recursive:true,force:true}));
 const root=join(outer,'real'),alias=join(outer,'alias'),outside=join(outer,'outside');
 for(const dir of [root,outside,join(root,'core'),join(root,'tools'),join(root,'sim'),join(root,'aliases')])mkdirSync(dir);
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),join(root,'tools','check-architecture.mjs'));
 for(const file of [join(root,'core','helper.mjs'),join(root,'sim','model.mjs'),join(outside,'helper.mjs')])writeFileSync(file,'export const ok=true;');
 const kind=process.platform==='win32'?'junction':'dir';
 symlinkSync(root,alias,kind);
 symlinkSync(join(root,'sim'),join(root,'aliases','hidden'),kind);
 symlinkSync(outside,join(root,'aliases','out'),kind);
 symlinkSync(join(root,'core'),join(root,'TeStS'),kind);
 for(const [spec,allowed] of [['./helper.mjs',true],['./%68elper.mjs?x=1',true],
  [pathToFileURL(join(alias,'core','helper.mjs')).href+'#v',true],
  ['../aliases/hidden/model.mjs',false],['../aliases/out/helper.mjs',false],['../TeStS/helper.mjs',false]]){
  writeFileSync(join(root,'core','entry.mjs'),`import '${spec}';`);
  const result=spawnSync(process.execPath,['--preserve-symlinks-main',join(alias,'tools','check-architecture.mjs')],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);
  assert.equal(result.status,allowed?0:1,spec+'\n'+result.stdout+result.stderr);
  if(!allowed)assert.match(result.stderr,/Forbidden production dependencies/);
 }
});

test('canonical literal alias cycles fail closed and recover after repair',{skip:process.platform==='win32'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-alias-cycle-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['core','tools','sim'])mkdirSync(join(root,dir));
 const checker=join(root,'tools','check-architecture.mjs'),entry=join(root,'core','entry.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),checker);
 writeFileSync(join(root,'core','helper.mjs'),'export const ok=true;');
 writeFileSync(join(root,'sim','helper.mjs'),'export const ok=true;');
 const first=join(root,'alias-a'),second=join(root,'alias-b');
 symlinkSync('alias-b',first,'dir');symlinkSync('alias-a',second,'dir');
 writeFileSync(entry,"import '../alias-a/helper.mjs';");
 const run=()=>{const r=spawnSync(process.execPath,[checker],{encoding:'utf8',timeout:10000});assert.ifError(r.error);return r;};
 let r=run();assert.equal(r.status,1,r.stderr);assert.match(r.stderr,/ELOOP/);
 rmSync(second);symlinkSync('sim',second,'dir');
 r=run();assert.equal(r.status,1,r.stderr);assert.match(r.stderr,/Forbidden production dependencies/);
 rmSync(second);symlinkSync('core',second,'dir');
 r=run();assert.equal(r.status,0,r.stderr);
});

test('canonical and lexical dependency restrictions remain independent',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-alias-policy-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['core','tools','aliases'])mkdirSync(join(root,dir));
 const checker=join(root,'tools','check-architecture.mjs'),entry=join(root,'core','entry.mjs');
 copyFileSync(new URL('./check-architecture.mjs',import.meta.url),checker);
 const helper=join(root,'core','helper.mjs');
 writeFileSync(helper,'export const ok=true;');
 symlinkSync(join(root,'core'),join(root,'TeStS'),process.platform==='win32'?'junction':'dir');
 const check=(spec,allowed)=>{
  writeFileSync(entry,`import {ok} from '${spec}'; if(!ok)throw Error('fixture');`);
  const actual=spawnSync(process.execPath,[entry],{encoding:'utf8',timeout:10000});
  assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);
  const result=spawnSync(process.execPath,[checker],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);assert.equal(result.status,allowed?0:1,spec+'\n'+result.stdout+result.stderr);
  if(!allowed)assert.match(result.stderr,/Forbidden production dependencies/);
 };
 check('./helper.mjs',true);
 check('../TeStS/helper.mjs',false);
 check(pathToFileURL(join(root,'TeStS','helper.mjs')).href+'#fixture',false);
 // Windows file symlinks can require extra privileges; the junction checks above run there.
 if(process.platform!=='win32'){
  for(const [name,allowed] of [['helper.mjs',true],['hidden.TeSt.mjs',false],['hidden.spec.mjs',false]]){
   const target=join(root,'core',name),alias=join(root,'aliases',name.replaceAll('.','-')+'.mjs');
   writeFileSync(target,'export const ok=true;');
   symlinkSync(target,alias,'file');
   check('../aliases/'+name.replaceAll('.','-')+'.mjs',allowed);
   check(pathToFileURL(alias).href+'?v=1',allowed);
  }
 }
});

test('checks literal CommonJS package imports using the actual require condition',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.cjs','module.exports=42;');
 f.source('sim/model.cjs','module.exports=43;');
 f.source('package.json',JSON.stringify({imports:{
  '#safe':'./core/helper.cjs','#bad':'./sim/model.cjs',
  '#pattern/*':'./sim/*.cjs',
  '#conditional':{require:'./sim/model.cjs',default:'./core/helper.cjs'}
 }}));
 for(const [spec,allowed] of [['#safe',true],['#bad',false],['#pattern/model',false],['#conditional',false]]){
  for(const quote of ["'",'"',String.fromCharCode(96)]){
   f.source('core/entry.cjs','console.log(require('+quote+spec+quote+'));');
   const actual=spawnSync(process.execPath,[join(f.root,'core','entry.cjs')],{encoding:'utf8',timeout:10000});
   assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr);
   assert.equal(actual.stdout.trim(),allowed?'42':'43');
   const result=f.run();
   if(allowed)assert.equal(result.status,0,result.stderr);
   else rejected(result,/Forbidden production dependencies/);
  }
 }
 f.source('core/entry.cjs',"require('#undefined');");
 const unresolved=f.run();assert.equal(unresolved.status,0,unresolved.stderr);
});

test('CommonJS package imports use the importing package scope without executing modules',t=>{
 const f=fixture(t);f.dir('core/nested');f.dir('sim');f.dir('aliases');
 f.source('core/helper.cjs','throw Error("must not execute target");');
 f.source('sim/helper.cjs','throw Error("must not execute forbidden target");');
 f.link('sim','aliases/hidden');
 f.source('package.json',JSON.stringify({imports:{'#dep':'./aliases/hidden/helper.cjs'}}));
 f.source('core/nested/package.json',JSON.stringify({imports:{'#dep':'./helper.cjs'}}));
 f.source('core/nested/helper.cjs','throw Error("must not execute nested target");');
 f.source('core/nested/entry.cjs',"require('#dep');");
 let r=f.run();assert.equal(r.status,0,r.stderr);
 f.source('core/entry.cjs',"require('#dep');");
 rejected(f.run(),/Forbidden production dependencies/);
 f.source('package.json',JSON.stringify({imports:{'#dep':'./core/helper.cjs'}}));
 r=f.run();assert.equal(r.status,0,r.stderr);
 f.source('core/nested/package.json',JSON.stringify({imports:{'#dep':'../helper.cjs'}}));
 rejected(f.run(),/ERR_INVALID_PACKAGE_TARGET/);
 f.source('core/nested/package.json',JSON.stringify({imports:{'#dep':'./helper.cjs'}}));
 r=f.run();assert.equal(r.status,0,r.stderr);
});


test('scans parenthesized literal dependency arguments with lexical gaps',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.mjs');f.source('sim/model.mjs');
 for(const fn of ['import','require'])for(const quote of ["'",'"',String.fromCharCode(96)])
 for(const depth of [1,2,3])for(const gap of ['', ' /* gap */ ', ' // gap\n ']){
  for(const spec of ['../sim/model.mjs','../%73im/model.mjs','./helper.mjs','node:fs']){
   f.source('core/store.mjs',fn+gap+('('+gap).repeat(depth)+quote+spec+quote+')'.repeat(depth)+';');
   const result=f.run();
   if(spec.startsWith('../'))rejected(result,/Forbidden production dependencies/);
   else assert.equal(result.status,0,result.stderr);
  }
 }
});

test('literal resolver calls retain lexical and canonical dependency policy',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.mjs');f.source('sim/model.mjs');
 f.source('package.json',JSON.stringify({imports:{'#bad':'./sim/model.mjs','#safe':'./core/helper.mjs'}}));
 const tick=String.fromCharCode(96);
 for(const [prefix,quote] of [['require.resolve',"'"],['require["resolve"]','"'],['require?.resolve?.',tick],["import.meta['resolve']","'"],['import.meta?.resolve?.','"'],['import.meta.resolve',tick]]){
  for(const [spec,blocked] of [['../sim/model.mjs',true],['./helper.mjs',false]]){
   f.source('core/store.mjs',prefix+'(/*gap*/('+quote+spec+quote+'));');
   const result=f.run();
   if(blocked)rejected(result,/Forbidden production dependencies/);
   else assert.equal(result.status,0,result.stderr);
  }
 }
 for(const [spec,blocked] of [['#bad',true],['#safe',false]]){
  f.source('core/store.mjs',"require.resolve('"+spec+"');");
  const result=f.run();
  if(blocked)rejected(result,/Forbidden production dependencies/);
  else assert.equal(result.status,0,result.stderr);
 }
});

test('mixed quoted and template dependencies report every forbidden literal exactly once',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.mjs');f.source('sim/model.mjs');
 f.source('core/hidden.test.mjs');
 f.source('package.json',JSON.stringify({imports:{'#bad':'./sim/model.mjs','#safe':'./core/helper.mjs'}}));
 const tick=String.fromCharCode(96);
 const calls=[['require.resolve',"'",'#bad'],['import.meta.resolve',tick,'../sim/model.mjs'],['import', '"','./hidden.test.mjs'],['require?.resolve?.',tick,'#bad'],['require.resolve',tick,'#safe'],['import',"'",'./helper.mjs']];
 const expected=['#bad','#bad','../sim/model.mjs','./hidden.test.mjs'].sort();
 for(const ordered of [calls,[...calls].reverse(),[...calls.slice(2),...calls.slice(0,2)]]){
  f.source('core/store.mjs',ordered.map(([fn,quote,spec])=>fn+'(/*gap*/('+quote+spec+quote+'));').join('\n'));
  const result=f.run();rejected(result,/Forbidden production dependencies/);
  const prefix=join('core','store.mjs')+' -> ';
  // Error message lines, not the echoed throw statement or stack frames.
  const reported=result.stderr.split(/\r?\n/).filter(line=>line.startsWith(prefix)).map(line=>line.slice(prefix.length)).sort();
  assert.deepEqual(reported,expected,result.stderr);
 }
 f.source('core/store.mjs',calls.slice(-2).map(([fn,quote,spec])=>fn+'('+quote+spec+quote+');').join('\n'));
 const recovered=f.run();assert.equal(recovered.status,0,recovered.stderr);
});

test('resolver literals retain escape refusal across quoted and template calls',t=>{
 const f=fixture(t);f.dir('core');f.dir('sim');
 f.source('core/helper.mjs');f.source('sim/model.mjs');
 const tick=String.fromCharCode(96),slash=String.fromCharCode(92);
 const escaped=['../'+slash+'u0073im/model.mjs','../'+slash+'x73im/model.mjs','../s'+slash+'\u2028im/model.mjs'];
 const prefix=join('core','store.mjs')+' -> ';
 for(const fn of ['require.resolve','require["resolve"]','require?.resolve?.','import.meta.resolve',"import.meta['resolve']",'import.meta.resolve?.'])for(const quote of ["'",'"',tick]){
  const call=spec=>fn+'(/*gap*/('+quote+spec+quote+'));';
  f.source('core/store.mjs',escaped.map(call).join('\n'));
  const result=f.run();rejected(result,/Forbidden production dependencies/);
  const diagnostics=result.stderr.split(/\r?\n/).filter(line=>line.startsWith(prefix));
  assert.deepEqual(diagnostics,escaped.map(()=>prefix+'escaped dependency literal'),result.stderr);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  f.source('core/store.mjs',call('./helper.mjs'));
  const recovered=f.run();assert.equal(recovered.status,0,recovered.stderr);
 }
});

test('CommonJS package aliases check external package export targets without loading them',t=>{
 const f=fixture(t);f.dir('core');f.dir('node_modules/probe/tests');
 f.source('package.json',JSON.stringify({imports:{'#dep':'probe'}}));
 f.source('node_modules/probe/package.json',JSON.stringify({exports:{require:'./tests/model.cjs',default:'./safe.cjs'}}));
 f.source('node_modules/probe/tests/model.cjs','throw Error("must not execute forbidden export");');
 f.source('node_modules/probe/safe.cjs','throw Error("must not execute safe export");');
 for(const fn of ['require','require.resolve','require["resolve"]'])for(const quote of ["'",'"',String.fromCharCode(96)]){
  f.source('core/entry.cjs',fn+'('+quote+'#dep'+quote+');');
  const bad=f.run();rejected(bad,/Forbidden production dependencies/);
  assert.match(bad.stderr,/#dep/);
  assert.doesNotMatch(bad.stderr,/must not execute/);
  f.source('node_modules/probe/package.json',JSON.stringify({exports:{require:'./safe.cjs',default:'./tests/model.cjs'}}));
  const good=f.run();assert.equal(good.status,0,good.stderr);
  f.source('node_modules/probe/package.json',JSON.stringify({exports:{require:'./tests/model.cjs',default:'./safe.cjs'}}));
 }
});

test('refuses a source replaced after enumeration without blocking', {skip:process.platform==='win32'}, t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.source('safe.mjs');
 f.source('swap-hook.mjs',`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';
const target=fs.realpathSync(process.env.TARGET);
let changed=false;
function swap(path){
 if(path!==target||changed)return;
 changed=true;
 fs.unlinkSync(target);
 if(process.env.SWAP==='fifo'){
  if(spawnSync('mkfifo',[target]).status!==0)throw Error('mkfifo failed');
 }else fs.symlinkSync(process.env.SAFE,target);
}
for(const name of ['openSync','readFileSync']){
 const original=fs[name];
 fs[name]=function(path,...args){swap(path);return original.call(this,path,...args)};
}
syncBuiltinESMExports();`);
 const target=join(f.root,'core','store.mjs');
 for(const [kind,reason] of [['symlink',/ELOOP/],['fifo',/nonregular production source/]]){
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'swap-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:target,SAFE:join(f.root,'safe.mjs'),SWAP:kind},encoding:'utf8',timeout:5000
  });
  assert.ifError(result.error);rejected(result,reason);
  rmSync(target);f.source('core/store.mjs');
  assert.equal(f.run().status,0);
 }
});

test('closes opened source after success or descriptor failure',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 f.source('close-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
const target=fs.realpathSync(process.env.TARGET);
const {openSync,fstatSync,readFileSync,closeSync}=fs;
let fd,closed=0;
fs.openSync=function(path,...args){
 const result=openSync.call(this,path,...args);
 if(typeof path==='string'&&path===target)fd=result;
 return result;
};
fs.fstatSync=function(n,...args){
 if(fd!==undefined&&n===fd&&process.env.FAILURE==='stat')throw Error('injected stat failure');
 if(fd!==undefined&&n===fd&&process.env.FAILURE==='type')return {isFile:()=>false};
 return fstatSync.call(this,n,...args);
};
fs.readFileSync=function(n,...args){
 if(fd!==undefined&&n===fd&&process.env.FAILURE==='read')throw Error('injected read failure');
 return readFileSync.call(this,n,...args);
};
fs.closeSync=function(n,...args){
 if(fd!==undefined&&n===fd){
  closed++;
  if(process.env.FAILURE==='close'){
   closeSync.call(this,n,...args);
   throw Error('injected close failure');
  }
 }
 return closeSync.call(this,n,...args);
};
syncBuiltinESMExports();
process.on('exit',()=>{
 assert.notEqual(fd,undefined);
 assert.equal(closed,1);
 assert.throws(()=>fstatSync(fd),{code:'EBADF'});
 console.error('source descriptor closed');
});`);
 for(const [kind,reason] of [['stat',/injected stat failure/],['type',/nonregular production source/],['read',/injected read failure/],['close',/injected close failure/],['utf8',/invalid UTF-8 production source/],['ok',null]]){
  f.source('core/store.mjs',kind==='utf8'?Buffer.from([0xff]):'export const ok=true;');
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'close-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,'core','store.mjs'),FAILURE:kind},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);
  if(reason){rejected(result,reason);assert.doesNotMatch(result.stdout,/Architecture tripwire:/);}
  else assert.equal(result.status,0,result.stderr);
  assert.match(result.stderr,/source descriptor closed/);
 }
});

test('failed source open is not retried or bypassed and clean run recovers',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 f.source('open-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
const target=resolve(process.env.TARGET);
const {openSync,readFileSync}=fs;
let attempts=0;
fs.openSync=function(path,...args){
 if(typeof path==='string'&&resolve(path)===target){
  attempts++;
  throw Object.assign(Error('injected source open '+process.env.FAILURE),{code:process.env.FAILURE});
 }
 return openSync.call(this,path,...args);
};
fs.readFileSync=function(path,...args){
 if(typeof path==='string'&&resolve(path)===target)throw Error('unexpected path read fallback');
 return readFileSync.call(this,path,...args);
};
syncBuiltinESMExports();
process.on('exit',()=>{assert.equal(attempts,1);console.error('single source open attempt');});`);
 for(const code of ['EACCES','ENOENT','EIO']){
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'open-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,'core','store.mjs'),FAILURE:code},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,new RegExp('injected source open '+code));
  assert.match(result.stderr,/single source open attempt/);
  assert.doesNotMatch(result.stderr,/unexpected path read fallback/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/1 production source files checked/);
 }
});

test('late production tree metadata and enumeration failures fail closed',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.dir('api/nested');f.source('api/nested/service.mjs');
 f.source('walk-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
const target=resolve(process.env.TARGET),method=process.env.METHOD,original=fs[method];
let attempts=0;
fs[method]=function(path,...args){
 if(typeof path==='string'&&resolve(path)===target){
  attempts++;
  throw Object.assign(Error('injected tree '+method+' '+process.env.FAILURE),{code:process.env.FAILURE});
 }
 return original.call(this,path,...args);
};
syncBuiltinESMExports();
process.on('exit',()=>{assert.equal(attempts,1);console.error('single tree operation');});`);
 for(const method of ['lstatSync','readdirSync'])for(const code of ['EACCES','EIO','ENOENT']){
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'walk-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,'api','nested'),METHOD:method,FAILURE:code},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,new RegExp('injected tree '+method+' '+code));
  assert.match(result.stderr,/single tree operation/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/2 production source files checked/);
 }
});

test('enumerated production directories cannot disappear silently',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 f.source('disappear-hook.mjs',`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
const target=resolve(process.env.TARGET),original=fs.lstatSync;
let removed=false;
fs.lstatSync=function(path,...args){
 if(!removed&&typeof path==='string'&&resolve(path)===target&&args[0]?.throwIfNoEntry===false){
  removed=true;fs.rmSync(target,{recursive:true});
 }
 return original.call(this,path,...args);
};
syncBuiltinESMExports();`);
 for(const target of ['api/nested','api/nested/deep']){
  f.dir('api/nested/deep');f.source('api/nested/deep/service.mjs');
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'disappear-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,target)},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,/missing directory in production tree/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  f.dir('api/nested/deep');f.source('api/nested/deep/service.mjs');
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/2 production source files checked/);
 }
});

test('production directory replacement during enumeration fails closed',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');f.dir('empty');
 f.source('replace-hook.mjs',`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
const target=resolve(process.env.TARGET),saved=resolve(process.env.SAVED),empty=resolve(process.env.EMPTY),original=fs.readdirSync;
let replaced=false;
fs.readdirSync=function(path,...args){
 if(!replaced&&typeof path==='string'&&resolve(path)===target){
  replaced=true;fs.renameSync(target,saved);
  if(process.env.REPLACE==='directory')fs.mkdirSync(target);
  else fs.symlinkSync(empty,target,process.platform==='win32'?'junction':'dir');
 }
 return original.call(this,path,...args);
};
syncBuiltinESMExports();`);
 for(const target of ['api','api/nested'])for(const mode of ['directory','symlink']){
  f.dir(target);f.source(target+'/service.mjs');
  const path=join(f.root,target),saved=join(f.root,'saved');
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'replace-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:path,SAVED:saved,EMPTY:join(f.root,'empty'),REPLACE:mode},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,/changed directory in production tree/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  rmSync(path,{recursive:true});
  // Restore by renaming the original directory, not by copying its contents.
  renameSync(saved,path);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/2 production source files checked/);
  rmSync(join(f.root,'api'),{recursive:true});
 }
});

test('source mutation during descriptor read fails closed and clean retry succeeds',t=>{
 const f=fixture(t);f.dir('core');
 const source='export const ok=true;',target=join(f.root,'core','store.mjs');
 f.source('read-stability-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const target=resolve(process.env.TARGET),mode=process.env.MUTATION;
const {openSync,readFileSync,fstatSync}=fs;
let fd,reads=0;
fs.openSync=function(path,...args){
 const result=openSync.call(this,path,...args);
 if(typeof path==='string'&&resolve(path)===target)fd=result;
 return result;
};
fs.readFileSync=function(n,...args){
 const bytes=readFileSync.call(this,n,...args);
 if(fd!==undefined&&n===fd){
  reads++;
  if(mode==='append')fs.appendFileSync(target,'\\n');
  if(mode==='truncate')fs.truncateSync(target,0);
  if(mode==='mtime'){
   const before=fstatSync(n);
   fs.writeFileSync(target,'x'.repeat(bytes.length));
   fs.utimesSync(target,1,1);
   assert.notEqual(fstatSync(n).mtimeMs,before.mtimeMs);
  }
 }
 return bytes;
};
syncBuiltinESMExports();
process.on('exit',()=>{
 assert.equal(reads,1);
 assert.throws(()=>fstatSync(fd),{code:'EBADF'});
 console.error('source read once and descriptor closed');
});`);
 for(const mode of ['append','truncate','mtime','ok']){
  f.source('core/store.mjs',source);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'read-stability-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:target,MUTATION:mode},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);
  if(mode==='ok')assert.equal(result.status,0,result.stderr);
  else{
   rejected(result,/changed production source during read/);
   assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  }
  assert.match(result.stderr,/source read once and descriptor closed/);
  f.source('core/store.mjs',source);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/1 production source files checked/);
 }
});

test('source pathname replacement after opening fails closed',t=>{
 const f=fixture(t);f.dir('core');
 const source='export const ok=true;',target=join(f.root,'core','store.mjs'),saved=join(f.root,'saved.mjs');
 f.source('path-identity-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const target=resolve(process.env.TARGET),saved=resolve(process.env.SAVED),mode=process.env.MUTATION;
const {openSync,fstatSync}=fs;
let fd,opens=0;
fs.openSync=function(path,...args){
 const result=openSync.call(this,path,...args);
 if(typeof path==='string'&&resolve(path)===target){
  fd=result;opens++;
  if(mode!=='clean'){
   fs.renameSync(target,saved);
   if(mode==='replace')fs.writeFileSync(target,"import '../sim/model.mjs';");
  }
 }
 return result;
};
syncBuiltinESMExports();
process.on('exit',()=>{
 assert.ok(opens===1||(mode==='clean'&&process.platform==='win32'&&opens===2));
 assert.throws(()=>fstatSync(fd),{code:'EBADF'});
 console.error('source descriptor closed');
});`);
 for(const mode of ['replace','missing','clean']){
  f.source('core/store.mjs',source);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'path-identity-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:target,SAVED:saved,MUTATION:mode},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);
  if(mode==='clean')assert.equal(result.status,0,result.stderr);
  else{
   rejected(result,/changed production source path during read/);
   assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
   rmSync(target,{force:true});renameSync(saved,target);
  }
  assert.match(result.stderr,/source descriptor closed/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/1 production source files checked/);
 }
});

test('final source pathname check rejects each inconsistent field and lookup failure',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 const target=join(f.root,'core','store.mjs');
 f.source('final-stat-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const target=resolve(process.env.TARGET),mode=process.env.MUTATION;
const {openSync,fstatSync,lstatSync}=fs;
const fds=[];let checks=0;
fs.openSync=function(path,...args){
 const result=openSync.call(this,path,...args);
 if(typeof path==='string'&&resolve(path)===target)fds.push(result);
 return result;
};
fs.lstatSync=function(path,...args){
 if(typeof path!=='string'||resolve(path)!==target)return lstatSync.call(this,path,...args);
 checks++;
 assert.ok(fds.length>0);
 if(mode==='EACCES'||mode==='EIO')throw Object.assign(Error('injected final lstat '+mode),{code:mode});
 const current=lstatSync.call(this,path,...args);
 if(mode==='type')current.isFile=()=>false;
 else if(mode!=='clean'){
  // Choose a nonzero value distinct from the descriptor, even for rounded inodes.
  const value=fstatSync(fds[0])[mode];
  current[mode]=value===1?2:1;
 }
 return current;
};
syncBuiltinESMExports();
process.on('exit',()=>{
 assert.ok(checks===1||(mode==='clean'&&process.platform==='win32'&&checks===2));
 assert.equal(fds.length,checks);
 for(const fd of fds)assert.throws(()=>fstatSync(fd),{code:'EBADF'});
 console.error('final pathname checked and descriptors closed');
});`);
 for(const mode of ['dev','ino','size','mtimeMs','ctimeMs','type','EACCES','EIO','clean']){
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'final-stat-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:target,MUTATION:mode},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);
  if(mode==='clean')assert.equal(result.status,0,result.stderr);
  else{
   rejected(result,mode==='EACCES'||mode==='EIO'?new RegExp('injected final lstat '+mode):/changed production source path during read/);
   if(mode!=='EACCES'&&mode!=='EIO'){
    assert.match(result.stderr,new RegExp('fields: '+mode+(mode==='type'?'':' \\(path=') ));
   }
   assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  }
  assert.match(result.stderr,/final pathname checked and descriptors closed/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/1 production source files checked/);
 }
});


test('Windows missing path volume serial requires matching second descriptor',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 const target=join(f.root,'core','store.mjs');
 f.source('volume-hook.mjs',`import fs from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const target=resolve(process.env.TARGET),mode=process.env.MUTATION;
const {openSync,fstatSync,lstatSync}=fs;
const fds=[];
let pathChecks=0;
Object.defineProperty(process,'platform',{value:'win32'});
fs.openSync=function(path,...args){
 if(typeof path!=='string'||resolve(path)!==target)return openSync.call(this,path,...args);
 if(mode==='reopen-error'&&fds.length===1)throw Error('injected second open');
 const fd=openSync.call(this,path,...args);fds.push(fd);return fd;
};
fs.fstatSync=function(fd,...args){
 const v=fstatSync.call(this,fd,...args);
 if(!fds.includes(fd))return v;
 v.dev=42;
 if(fd===fds[1]){
  if(mode==='stat-error')throw Error('injected second stat');
  if(mode==='type')v.isFile=()=>false;
  if(['dev','ino','size','mtimeMs','ctimeMs'].includes(mode))v[mode]=v[mode]===1?2:1;
 }
 return v;
};
fs.lstatSync=function(path,...args){
 const v=lstatSync.call(this,path,...args);
 if(typeof path==='string'&&resolve(path)===target){
  pathChecks++;
  v.dev=mode==='path-dev'?43:0;
  if(mode==='path-ino')v.ino=v.ino===1?2:1;
  if(pathChecks===2){
   if(mode==='late-missing')return undefined;
   if(mode==='late-error')throw Error('injected second lookup');
   if(mode==='late-type')v.isFile=()=>false;
   if(['late-dev','late-ino','late-size','late-mtimeMs','late-ctimeMs'].includes(mode)){
    const field=mode.slice(5);v[field]=v[field]===1?2:1;
   }
  }
 }
 return v;
};
syncBuiltinESMExports();
process.on('exit',()=>{
 assert.equal(fds.length,['reopen-error','path-dev','path-ino'].includes(mode)?1:2);
 assert.equal(pathChecks,mode==='clean'||mode.startsWith('late-')?2:1);
 for(const fd of fds)assert.throws(()=>fstatSync(fd),{code:'EBADF'});
 console.error('volume handles closed');
});`);
 for(const mode of ['clean','dev','ino','size','mtimeMs','ctimeMs','type','reopen-error','stat-error','path-dev','path-ino','late-missing','late-error','late-type','late-dev','late-ino','late-size','late-mtimeMs','late-ctimeMs']){
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'volume-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:target,MUTATION:mode},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);
  if(mode==='clean')assert.equal(result.status,0,result.stderr);
  else{
   rejected(result,/changed production source path during read|injected second/);
   assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  }
  assert.match(result.stderr,/volume handles closed/);
 }
});


test('production directory additions during enumeration fail closed',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 f.source('addition-hook.mjs',`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
const target=resolve(process.env.TARGET),original=fs.readdirSync;
let mutated=false;
fs.readdirSync=function(path,...args){
 const entries=original.call(this,path,...args);
 if(!mutated&&typeof path==='string'&&resolve(path)===target){
  mutated=true;fs.writeFileSync(resolve(target,'late.mjs'),'export const late=true;');
  // Force a distinct timestamp even on filesystems with coarse clock precision.
  fs.utimesSync(target,1000000000,1000000000);
 }
 return entries;
};
syncBuiltinESMExports();`);
 for(const target of ['api','api/nested']){
  f.dir(target);f.source(target+'/service.mjs');
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'addition-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,target)},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,/changed directory in production tree/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/3 production source files checked/);
  rmSync(join(f.root,'api'),{recursive:true});
 }
});


test('directory changes while traversing a child fail closed',t=>{
 const f=fixture(t);f.dir('core');f.source('core/store.mjs');
 f.source('child-walk-hook.mjs',`import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {resolve,dirname} from 'node:path';
const child=resolve(process.env.TARGET),original=fs.readdirSync;
let mutated=false;
fs.readdirSync=function(path,...args){
 if(!mutated&&typeof path==='string'&&resolve(path)===child){
  mutated=true;
  const parent=dirname(child);
  fs.writeFileSync(resolve(parent,'late.mjs'),'export const late=true;');
  fs.utimesSync(parent,1000000000,1000000000);
 }
 return original.call(this,path,...args);
};
syncBuiltinESMExports();`);
 for(const parent of ['api','api/nested']){
  const child=parent+'/child';
  f.dir(child);f.source(child+'/service.mjs');
  const result=spawnSync(process.execPath,['--import',pathToFileURL(join(f.root,'child-walk-hook.mjs')).href,join(f.root,'tools','check-architecture.mjs')],{
   env:{...process.env,TARGET:join(f.root,child)},encoding:'utf8',timeout:10000
  });
  assert.ifError(result.error);rejected(result,/changed directory in production tree/);
  assert.doesNotMatch(result.stdout,/Architecture tripwire:/);
  const retry=f.run();assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/3 production source files checked/);
  rmSync(join(f.root,'api'),{recursive:true});
 }
});
