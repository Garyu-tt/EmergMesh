import {readdirSync,readFileSync,lstatSync,realpathSync,openSync,fstatSync,closeSync,constants} from 'node:fs';
import {resolve,relative,dirname,sep,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire,isBuiltin} from 'node:module';

const root=fileURLToPath(new URL('../',import.meta.url));
const canonicalRoot=realpathSync.native(root);
const production=['core','domain','adapters','api','ui'];
// Reserve these names regardless of case for portable Windows/Linux checks.
const forbidden=new Set(['sim','lab','fixtures','tests','legacy']);
function walk(path,optional=true){
 // Inspect the directory itself, not just its children: existsSync follows links.
 const entry=lstatSync(path,{throwIfNoEntry:false});
 if(!entry){if(optional)return [];throw Error('missing directory in production tree: '+path);}
 if(entry.isSymbolicLink())throw Error('symlink in production tree: '+path);
 if(!entry.isDirectory())throw Error('non-directory in production tree: '+path);
 const entries=readdirSync(path,{withFileTypes:true});
 const verifyDirectory=()=>{
 const current=lstatSync(path,{throwIfNoEntry:false});
 if(!current||!current.isDirectory()||current.dev!==entry.dev||current.ino!==entry.ino||
    current.mtimeMs!==entry.mtimeMs||current.ctimeMs!==entry.ctimeMs)
  throw Error('changed directory in production tree: '+path);
 };
 verifyDirectory();
 const sources=entries.flatMap(e=>{
  const p=resolve(path,e.name);
  if(e.isSymbolicLink())throw Error('symlink in production tree: '+p);
  if(e.isDirectory())return walk(p,false);
  const source=/\.[cm]?[jt]sx?$/i.test(e.name)&&!/\.(test|spec)\.[cm]?[jt]sx?$/i.test(e.name);
  if(source&&!e.isFile())throw Error('nonregular production source: '+p);
  return source?[p]:[];
 });
 verifyDirectory();
 return sources;
}
// Recheck the opened object: a source can change after directory enumeration.
function readSource(path){
 let flags=constants.O_RDONLY;
 if(process.platform!=='win32'){
  if(!constants.O_NOFOLLOW||!constants.O_NONBLOCK)throw Error('safe source open flags unavailable');
  flags|=constants.O_NOFOLLOW|constants.O_NONBLOCK;
 }
 const fd=openSync(path,flags);
 try{
  const before=fstatSync(fd);
  if(!before.isFile())throw Error('nonregular production source: '+path);
  const bytes=readFileSync(fd),after=fstatSync(fd);
  if(!after.isFile()||bytes.length!==before.size||after.size!==before.size||
     after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)
   throw Error('changed production source during read: '+path);
  // Verify that the pathname still names the descriptor just inspected.
  const current=lstatSync(path,{throwIfNoEntry:false});
  // Windows path stat can omit the volume serial (dev=0). Confirm the
  // device via a second handle instead of accepting an unverified identity.
  const missingDevice=process.platform==='win32'&&current?.isFile()&&current.dev===0&&after.dev!==0;
  const changed=!current?['missing']:[
   ...(!current.isFile()?['type']:[]),
   ...['dev','ino','size','mtimeMs','ctimeMs']
    .filter(field=>current[field]!==after[field]&&!(field==='dev'&&missingDevice))
    .map(field=>field+' (path='+current[field]+', descriptor='+after[field]+')')
  ];
  if(changed.length)
   throw Error('changed production source path during read: '+path+' (fields: '+changed.join(', ')+')');
  if(missingDevice){
   const verifyFd=openSync(path,flags);
   try{
    const verify=fstatSync(verifyFd);
    if(!verify.isFile()||['dev','ino','size','mtimeMs','ctimeMs'].some(field=>verify[field]!==after[field]))
     throw Error('changed production source path during read: '+path+' (descriptor confirmation failed)');
    // The second open can follow a replacement link on Windows. Recheck
    // pathname metadata while both descriptors remain open.
    const confirmed=lstatSync(path,{throwIfNoEntry:false});
    if(!confirmed||!confirmed.isFile()||['dev','ino','size','mtimeMs','ctimeMs'].some(field=>confirmed[field]!==current[field]))
     throw Error('changed production source path during read: '+path+' (pathname confirmation failed)');
   }finally{closeSync(verifyFd)}
  }
  return bytes;
 }finally{closeSync(fd)}
}
// JavaScript permits comments between import/require tokens. Keep the tripwire
// literal-only, but treat these comments as lexical whitespace.
const gap=String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*`;
// Keep quoted and template call recognition identical; no extra capture groups.
const literalCall=String.raw`(?:import|require|require${gap}(?:(?:\.|\?\.)${gap}resolve|(?:\?\.${gap})?\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\])|import${gap}\.${gap}meta${gap}(?:(?:\.|\?\.)${gap}resolve|(?:\?\.${gap})?\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\]))${gap}(?:\?\.${gap})?(?:\(${gap})+`;
const dependencyPattern=new RegExp(String.raw`\b(?:(?:from|import)${gap}|${literalCall})(['"])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\r\n\u2028\u2029])*)\1`,'g');
const templatePattern=new RegExp(String.raw`\b${literalCall}\x60((?:\\(?:\r\n|[\s\S])|[^\\\x60$]|\$(?!\{))*)\x60`,'g');
let count=0;const violations=[];
for(const dir of production)for(const path of walk(resolve(root,dir))){
 count++;const bytes=readSource(path);
 let source;
 try{source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)}
 catch(error){throw Error('invalid UTF-8 production source: '+path,{cause:error})}
 // Deliberately limited static tripwire; not a parser, runtime sandbox or semantic proof.
 for(const [pattern,group] of [[dependencyPattern,2],[templatePattern,1]])for(const match of source.matchAll(pattern)){
  const spec=match[group];
  // Do not guess at JavaScript escape semantics in a text-only tripwire.
  // Require plain dependency literals; URL percent encoding remains supported.
  if(spec.includes('\\')){violations.push(relative(root,path)+' -> escaped dependency literal');continue;}
  const commonJS=match[0].startsWith('require');
  const literalAbsolute=commonJS&&isAbsolute(spec);
  const relativeSpec=spec.startsWith('.'),fileSpec=/^file:/i.test(spec),absoluteSpec=spec.startsWith('/')||literalAbsolute;
  const packageImport=commonJS&&spec.startsWith('#');
  if(!relativeSpec&&!fileSpec&&!absoluteSpec&&!packageImport)continue;
  // ESM resolves file URLs, including encoded names and query/fragment suffixes.
  // CommonJS absolute paths are literal too, including # and ? on POSIX.
  const targets=(relativeSpec||literalAbsolute)?[relative(root,resolve(dirname(path),spec))]:[];
  if(!packageImport)try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
  // Existing literal targets can traverse aliases outside the scanned roots.
  // Check canonical paths too; missing targets retain the lexical policy.
  for(const target of [...targets]){
   try{targets.push(relative(canonicalRoot,realpathSync.native(resolve(root,target))))}catch(error){
    if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;
   }
  }
  // Resolve literal CommonJS entry points without loading the module.
  if(commonJS&&(packageImport||/^\.\.?(?:\/|$)/.test(spec)||literalAbsolute)){
   try{
    const resolved=createRequire(path).resolve(spec);
    if(!isBuiltin(resolved))targets.push(relative(canonicalRoot,realpathSync.native(resolved)));
   }catch(error){
    if(error.code!=='MODULE_NOT_FOUND'&&!(packageImport&&error.code==='ERR_PACKAGE_IMPORT_NOT_DEFINED'))throw error;
   }
  }
  if(((fileSpec||absoluteSpec)&&!targets.length)||targets.some(target=>{
   const parts=target.split(sep);
   // On Windows, a target on another drive can remain absolute after relative().
   return isAbsolute(target)||parts[0]==='..'||parts.some(p=>forbidden.has(p.toLowerCase()))||/\.(test|spec)\.[cm]?[jt]sx?$/i.test(target);
  }))violations.push(relative(root,path)+' -> '+spec);
 }
}
if(!count)throw Error('No production source scanned');
if(violations.length)throw Error('Forbidden production dependencies:\n'+violations.join('\n'));
console.log('Architecture tripwire: '+count+' production source files checked');
