import {closeSync, lstatSync, openSync, readFileSync, readSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// This is the supported v1 lab profile, not a discovery function for candidate code.
const stages=[
 'architecture','architecture regressions','simulation','storage and gateway',
 'operator walkthrough','standalone recovery','candidate evidence',
];
const maxBytes=16_384;

export function checkReport(report,expectedNode) {
 if (!report || report.schemaVersion!==1 || report.mode!=='synthetic-offline')
  throw Error('expected a version-1 synthetic offline report');
 if (report.node!==expectedNode) throw Error('report Node version does not match the trusted pin');
 if (report.exitCode!==0) throw Error('report exit code is not zero');
 if (!Array.isArray(report.stages) || report.stages.length!==stages.length)
  throw Error('report does not cover exactly seven stages');
 for (const [index,name] of stages.entries()) {
  if (report.stages[index]?.name!==name || report.stages[index]?.status!=='pass')
   throw Error('expected passed stage: '+name);
 }
 return {ok:true,node:expectedNode,passedStages:stages.length};
}

function readReport(path) {
 const stat=lstatSync(path);
 if (!stat.isFile() || stat.size>maxBytes) throw Error('expected a regular report file at most 16 KiB');
 const fd=openSync(path,'r');
 try {
  const data=Buffer.alloc(maxBytes+1);
  let size=0;
  while(size<data.length){
   const count=readSync(fd,data,size,data.length-size,null);
   if(!count)break;
   size+=count;
  }
  if(size>maxBytes)throw Error('report exceeds 16 KiB');
  const source=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,size));
  const report=JSON.parse(source);
  // JSON.parse keeps the last duplicate property. Check each object separately
  // after syntax validation; tokenize complete strings before structural braces.
  const objects=[];
  for(const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}]/g)){
   if(token[0]==='{'){objects.push(new Set());continue}
   if(token[0]==='}'){objects.pop();continue}
   if(!/^[\x20\t\r\n]*:/.test(source.slice(token.index+token[0].length)))continue;
   const key=JSON.parse(token[0]),seen=objects.at(-1);
   if(seen.has(key))throw Error('duplicate report key');
   seen.add(key);
  }
  return report;
 } finally {closeSync(fd)}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [path,...extra]=process.argv.slice(2);
 if(!path||extra.length){
  console.error('Usage: node tools/check-saved-lab-report.mjs <gates.json>');
  process.exitCode=2;
 }else{
  try{
   const pin=readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
   if(!/^\d+\.\d+\.\d+$/.test(pin))throw Error('invalid trusted Node pin');
   console.log(JSON.stringify(checkReport(readReport(path),'v'+pin)));
  }catch(error){
   console.error('Saved lab report not accepted: '+error.message);
   process.exitCode=1;
  }
 }
}
