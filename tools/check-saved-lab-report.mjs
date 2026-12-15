import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync} from 'node:fs';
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

function readText(path,limit,ignoreBOM=false) {
 const stat=lstatSync(path,{bigint:true});
 if (!stat.isFile() || stat.size>BigInt(limit)) throw Error('expected a regular evidence file within '+limit+' bytes');
 // Reuse #202: avoid following replacement symlinks or blocking on FIFOs.
 const posix=process.platform!=='win32';
 if(posix&&(!constants.O_NOFOLLOW||!constants.O_NONBLOCK))throw Error('safe evidence open flags unavailable');
 const flags=posix?constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK:'r';
 const fd=openSync(path,flags);
 try {
  const opened=fstatSync(fd,{bigint:true});
  const sameMetadata=(a,b)=>a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
  const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&sameMetadata(a,b);
  // Windows path and handle stat identities are not reliably comparable (#171/#202).
  if(!opened.isFile()||!sameMetadata(stat,opened)||(process.platform!=='win32'&&!same(stat,opened)))throw Error('evidence file changed before reading');
  const data=Buffer.alloc(limit+1);
  let size=0;
  while(size<data.length){
   const count=readSync(fd,data,size,data.length-size,null);
   if(!count)break;
   size+=count;
  }
  if(size>limit)throw Error('evidence file exceeds '+limit+' bytes');
  const pathAfter=lstatSync(path,{bigint:true});
  if(BigInt(size)!==opened.size||!same(opened,fstatSync(fd,{bigint:true}))||!pathAfter.isFile()||!same(stat,pathAfter))throw Error('evidence file changed or was incompletely read');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM}).decode(data.subarray(0,size));
 } finally {closeSync(fd)}
}

function parseReport(source){
  const report=JSON.parse(source);
  // JSON.parse retains the last duplicate property. Reject ambiguity per object,
  // while allowing identical names in different stage or diagnostic objects.
  const objects=[];
  let invalidHeader=false;
  for(const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}]/g)){
   if(token[0]==='{')objects.push(new Set());
   else if(token[0]==='}')objects.pop();
   else {
    const after=source.slice(token.index+token[0].length);
    const colon=/^[\x20\t\r\n]*:[\x20\t\r\n]*/.exec(after);
    if(!colon)continue;
    const key=JSON.parse(token[0]),seen=objects.at(-1);
    if(seen.has(key))throw Error('duplicate report key');
    seen.add(key);
    // Only root numeric headers are canonical; avoid a recursive JSON reviver.
    if(objects.length===1&&(key==='schemaVersion'||key==='exitCode')){
     const number=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(after.slice(colon[0].length));
     if(number&&number[0]!== (key==='schemaVersion'?'1':'0'))invalidHeader=true;
    }
   }
  }
  // Duplicate-key ambiguity takes precedence over noncanonical root numbers.
  if(invalidHeader)throw Error('invalid report header literal');
  return report;
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [path,statusPath,...extra]=process.argv.slice(2);
 if(!path||extra.length){
  console.error('Usage: node tools/check-saved-lab-report.mjs <gates.json> [exit-code.txt]');
  process.exitCode=2;
 }else{
  try{
   const pin=readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
   if(!/^\d+\.\d+\.\d+$/.test(pin))throw Error('invalid trusted Node pin');
   const result=checkReport(parseReport(readText(path,maxBytes)),'v'+pin);
   if(statusPath!==undefined){
    if(!['0','0\n','0\r\n'].includes(readText(statusPath,32,true)))throw Error('saved process exit code is not canonical zero');
    result.processExitVerified=true;
   }
   console.log(JSON.stringify(result));
  }catch(error){
   console.error('Saved lab report not accepted: '+error.message);
   process.exitCode=1;
  }
 }
}
