import {readdirSync,readFileSync,lstatSync} from 'node:fs';
import {resolve,relative,dirname,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const production=['core','domain','adapters','api','ui'];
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
  return e.isDirectory()?walk(p):e.isFile()&&/\.[cm]?[jt]sx?$/.test(e.name)&&!/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name)?[p]:[];
 });
}
let count=0;const violations=[];
for(const dir of production)for(const path of walk(resolve(root,dir))){
 count++;const source=readFileSync(path,'utf8');
 // Deliberately limited static tripwire; not a parser, runtime sandbox or semantic proof.
 const patterns=[/\b(?:from\s*|import\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g];
 for(const pattern of patterns)for(const match of source.matchAll(pattern)){
  const spec=match[1];
  if(!spec.startsWith('.'))continue;
  // Relative ESM specifiers are URLs: percent escapes are decoded and
  // query/fragment suffixes do not change the underlying file. Keep the
  // literal path check as well for CommonJS and conservative coverage.
  const targets=[relative(root,resolve(dirname(path),spec))];
  try{targets.push(relative(root,fileURLToPath(new URL(spec,pathToFileURL(path)))))}catch{}
  if(targets.some(target=>{
   const parts=target.split(sep);
   return parts[0]==='..'||parts.some(p=>forbidden.has(p))||/\.(test|spec)\.[cm]?[jt]sx?$/.test(target);
  }))violations.push(relative(root,path)+' -> '+spec);
 }
}
if(!count)throw Error('No production source scanned');
if(violations.length)throw Error('Forbidden production dependencies:\n'+violations.join('\n'));
console.log('Architecture tripwire: '+count+' production source files checked');
