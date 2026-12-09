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
let count=0;const violations=[];
for(const dir of production)for(const path of walk(resolve(root,dir))){
 count++;const source=readFileSync(path,'utf8');
 // Deliberately limited static tripwire; not a parser, runtime sandbox or semantic proof.
 // Treat JavaScript comments as whitespace between a literal call's tokens.
 const trivia=String.raw`(?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n?|[\n\u2028\u2029]))*`;
 const call=String.raw`\b(?:import|require)${trivia}\(${trivia}`;
 const patterns=[/\b(?:from\s*|import\s*)['"]([^'"]+)['"]/g,new RegExp(call+String.raw`['"]([^'"]+)['"]`,'g'),new RegExp(call+String.raw`\x60([^\x60\\]+)\x60`,'g')];
 for(const pattern of patterns)for(const match of source.matchAll(pattern)){
  const spec=match[1];
  if(pattern===patterns[2]&&spec.includes('${'))continue; // computed templates are outside this literal tripwire
  const relativeSpec=spec.startsWith('.'),fileSpec=/^file:/i.test(spec),absoluteSpec=spec.startsWith('/');
  if(!relativeSpec&&!fileSpec&&!absoluteSpec)continue;
  // ESM resolves file URLs, including encoded names and query/fragment suffixes.
  // Retain the literal relative path check for CommonJS and conservative coverage.
  const targets=relativeSpec?[relative(root,resolve(dirname(path),spec))]:[];
  try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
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
