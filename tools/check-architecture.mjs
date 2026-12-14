import {readdirSync,readFileSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,relative,dirname,sep,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const root=fileURLToPath(new URL('../',import.meta.url));
const canonicalRoot=realpathSync.native(root);
const production=['core','domain','adapters','api','ui'];
// Reserve these names regardless of case for portable Windows/Linux checks.
const forbidden=new Set(['sim','lab','fixtures','tests','legacy']);
function walk(path){
 // Inspect the directory itself, not just its children: existsSync follows links.
 const entry=lstatSync(path,{throwIfNoEntry:false});
 if(!entry)return [];
 if(entry.isSymbolicLink())throw Error('symlink in production tree: '+path);
 if(!entry.isDirectory())throw Error('non-directory in production tree: '+path);
 return readdirSync(path,{withFileTypes:true}).flatMap(e=>{
  const p=resolve(path,e.name);
  if(e.isSymbolicLink())throw Error('symlink in production tree: '+p);
  if(!e.isDirectory()&&!e.isFile())throw Error('non-regular entry in production tree: '+p);
  return e.isDirectory()?walk(p):e.isFile()&&/\.[cm]?[jt]sx?$/i.test(e.name)&&!/\.(test|spec)\.[cm]?[jt]sx?$/i.test(e.name)?[p]:[];
 });
}
// JavaScript permits comments between import/require tokens. Keep the tripwire
// literal-only, but treat these comments as lexical whitespace.
const gap=String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*`;
const dependencyPattern=new RegExp(String.raw`\b(?:(?:from|import)${gap}|(?:import|require|require${gap}(?:\.${gap}resolve|\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\])|import${gap}\.${gap}meta${gap}(?:\.${gap}resolve|\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\]))${gap}(?:\(${gap})+)(['"])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\r\n])*)\1`,'g');
const templatePattern=new RegExp(String.raw`\b(?:import|require|require${gap}(?:\.${gap}resolve|\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\])|import${gap}\.${gap}meta${gap}(?:\.${gap}resolve|\[${gap}(?:\x27resolve\x27|\x22resolve\x22|\x60resolve\x60)${gap}\]))${gap}(?:\(${gap})+\x60((?:\\(?:\r\n|[\s\S])|[^\\\x60$]|\$(?!\{))*)\x60`,'g');
let count=0;const violations=[];
for(const dir of production)for(const path of walk(resolve(root,dir))){
 count++;const source=readFileSync(path,'utf8');
 // Deliberately limited static tripwire; not a parser, runtime sandbox or semantic proof.
 for(const [pattern,group] of [[dependencyPattern,2],[templatePattern,1]])for(const match of source.matchAll(pattern)){
  const spec=match[group];
  // Do not guess at JavaScript escape semantics in a text-only tripwire.
  // Require plain dependency literals; URL percent encoding remains supported.
  if(spec.includes('\\')){violations.push(relative(root,path)+' -> escaped dependency literal');continue;}
  // Drive-qualified paths are not portable; use relative paths or file URLs.
  if(/^[A-Za-z]:/.test(spec)){violations.push(relative(root,path)+' -> drive-qualified dependency literal');continue;}
  // URL parsing (like ESM) can ignore leading ASCII space and embedded tabs.
  const relativeSpec=spec.startsWith('.'),absoluteSpec=spec.startsWith('/');
  const fileSpec=/^file:/i.test(spec)||(URL.canParse(spec)&&new URL(spec).protocol==='file:');
  if(!relativeSpec&&!fileSpec&&!absoluteSpec)continue;
  // ESM resolves file URLs, including encoded names and query/fragment suffixes.
  // CommonJS absolute paths are literal even when the target does not exist.
  // Retain the relative path check and the drive-qualified refusal above.
  const literalAbsolute=/^require\b/.test(match[0])&&isAbsolute(spec);
  const targets=(relativeSpec||literalAbsolute)?[relative(root,resolve(dirname(path),spec))]:[];
  try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
  // Existing literal targets can traverse aliases outside the scanned roots.
  // Check canonical paths too; missing targets retain the lexical policy.
  for(const target of [...targets]){
   try{targets.push(relative(canonicalRoot,realpathSync.native(resolve(root,target))))}catch(error){
    if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;
   }
  }
  // CommonJS can resolve extensionless files and directory/package entry points.
  if(/^require\b/.test(match[0])&&(/^\.\.?(?:\/|$)/.test(spec)||absoluteSpec)){
   try{targets.push(relative(canonicalRoot,realpathSync.native(createRequire(path).resolve(spec))))}catch(error){
    if(error.code!=='MODULE_NOT_FOUND')throw error;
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
