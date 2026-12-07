import {readdirSync,readFileSync,lstatSync} from 'node:fs';
import {resolve,relative,dirname,sep,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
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
  return e.isDirectory()?walk(p):e.isFile()&&/\.[cm]?[jt]sx?$/i.test(e.name)&&!/\.(test|spec)\.[cm]?[jt]sx?$/i.test(e.name)?[p]:[];
 });
}
// JavaScript permits comments between import/require tokens. Keep the tripwire
// literal-only, but treat these comments as lexical whitespace.
const gap=String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*`;
// Match a complete quoted literal or a substitution-free template call argument.
// Recognize CRLF continuations as a unit so the escape refusal also covers them.
const dependencyPattern=new RegExp(String.raw`\b(?:(?:(?:from|import)${gap}|(?:import|require)${gap}\(${gap})(?:"((?:\\(?:\r\n|[\s\S])|[^"\\\r\n\u2028\u2029])*)"|'((?:\\(?:\r\n|[\s\S])|[^'\\\r\n\u2028\u2029])*)')|(?:import|require)${gap}\(${gap}\x60((?:\\(?:\r\n|[\s\S])|[^\x60\\$]|\$(?!\{))*)\x60)`,'g');
let count=0;const violations=[];
for(const dir of production)for(const path of walk(resolve(root,dir))){
 count++;const source=readFileSync(path,'utf8');
 // Deliberately limited static tripwire; not a parser, runtime sandbox or semantic proof.
 for(const match of source.matchAll(dependencyPattern)){
  const spec=match[1]??match[2]??match[3];
  // Require unescaped spelling at literal dependency edges. Otherwise JS can
  // decode a different path than this text-only tripwire inspects.
  if(spec.includes('\\')){violations.push(relative(root,path)+' -> escaped dependency literal: '+spec);continue;}
  // Drive-qualified paths are host dependent even without backslashes.
  if(/^[A-Za-z]:/.test(spec)){violations.push(relative(root,path)+' -> '+spec);continue;}
  const relativeSpec=spec.startsWith('.'),fileSpec=/^file:/i.test(spec),absoluteSpec=spec.startsWith('/');
  if(!relativeSpec&&!fileSpec&&!absoluteSpec)continue;
  // ESM resolves file URLs, including encoded names and query/fragment suffixes.
  // Retain the literal relative path check for CommonJS and conservative coverage.
  const targets=relativeSpec?[relative(root,resolve(dirname(path),spec))]:[];
  try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
  if(((fileSpec||absoluteSpec)&&!targets.length)||targets.some(target=>{
   const parts=target.split(sep);
   // On Windows, a target on another drive can remain absolute after relative().
   return isAbsolute(target)||parts[0]==='..'||parts.some(p=>forbidden.has(p.toLowerCase()))||/\.(test|spec)\.[cm]?[jt]sx?$/i.test(target)||(/^require\b/.test(match[0])&&/\.(test|spec)$/i.test(target));
  }))violations.push(relative(root,path)+' -> '+spec);
 }
}
if(!count)throw Error('No production source scanned');
if(violations.length)throw Error('Forbidden production dependencies:\n'+violations.join('\n'));
console.log('Architecture tripwire: '+count+' production source files checked');
