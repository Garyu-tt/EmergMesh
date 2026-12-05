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
 const patterns=[/\b(?:from\s*|import\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g];
 for(const pattern of patterns)for(const match of source.matchAll(pattern)){
  const spec=match[1];
  const relativeSpec=spec.startsWith('.'),fileSpec=/^file:/i.test(spec),absoluteSpec=spec.startsWith('/');
  // CommonJS on Windows also accepts drive-qualified paths with forward slashes.
  // Reject these on other hosts rather than silently skipping a foreign path.
  const driveSpec=/^[a-z]:\//i.test(spec);
  if(!relativeSpec&&!fileSpec&&!absoluteSpec&&!driveSpec)continue;
  // ESM resolves file URLs, including encoded names and query/fragment suffixes.
  // Retain the literal relative path check for CommonJS and conservative coverage.
  const targets=(relativeSpec||(driveSpec&&process.platform==='win32'))?[relative(root,resolve(dirname(path),spec))]:[];
  try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
  if(((fileSpec||absoluteSpec||driveSpec)&&!targets.length)||targets.some(target=>{
   const parts=target.split(sep);
   // On Windows, a target on another drive can remain absolute after relative().
   return isAbsolute(target)||parts[0]==='..'||parts.some(p=>forbidden.has(p.toLowerCase()))||/\.(test|spec)\.[cm]?[jt]sx?$/i.test(target);
  }))violations.push(relative(root,path)+' -> '+spec);
 }
}
if(!count)throw Error('No production source scanned');
if(violations.length)throw Error('Forbidden production dependencies:\n'+violations.join('\n'));
console.log('Architecture tripwire: '+count+' production source files checked');
