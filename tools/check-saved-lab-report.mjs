import {types} from 'node:util';
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// This is the supported v1 lab profile, not a discovery function for candidate code.
const stages=[
 'architecture','architecture regressions','simulation','storage and gateway',
 'operator walkthrough','standalone recovery','candidate evidence',
];
const maxBytes=16_384;

function ownData(object,key){
 if(!object||typeof object!=='object'||types.isProxy(object))return undefined;
 const descriptor=Object.getOwnPropertyDescriptor(object,key);
 return descriptor&&Object.hasOwn(descriptor,'value')?descriptor.value:undefined;
}
export function checkReport(report,expectedNode) {
 if(typeof expectedNode!=='string' || !/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(expectedNode)) throw Error('invalid trusted Node version');
 if (ownData(report,'schemaVersion')!==1 || ownData(report,'mode')!=='synthetic-offline')
  throw Error('expected a version-1 synthetic offline report');
 if (ownData(report,'node')!==expectedNode) throw Error('report Node version does not match the trusted pin');
 if (ownData(report,'exitCode')!==0) throw Error('report exit code is not zero');
 const entries=ownData(report,'stages');
 if (!entries || types.isProxy(entries) || !Array.isArray(entries) || entries.length!==stages.length)
  throw Error('report does not cover exactly seven stages');
 for (const [index,name] of stages.entries()) {
  const entry=ownData(entries,String(index));
  if (ownData(entry,'name')!==name || ownData(entry,'status')!=='pass')
   throw Error('expected passed stage: '+name);
  // Optional known diagnostics must be own data properties if present.
  // Do not execute getters or inspect inherited/unknown diagnostics.
  if(Object.hasOwn(entry,'failureKind'))throw Error('passed stage contains failureKind: '+name);
  for(const [key,min,label] of [['durationMs',0,'duration'],['timeoutMs',1,'timeout']]){
   const descriptor=Object.getOwnPropertyDescriptor(entry,key);
   if(descriptor&&(!Object.hasOwn(descriptor,'value')||!Number.isSafeInteger(descriptor.value)||descriptor.value<min))
    throw Error('invalid stage '+label+': '+name);
  }
 }
 return {ok:true,node:expectedNode,passedStages:stages.length};
}

function readText(path,limit,ignoreBOM=false) {
 const stat=lstatSync(path);
 if (!stat.isFile() || stat.size>limit) throw Error('expected a regular evidence file within '+limit+' bytes');
 // On POSIX, refuse to follow a replacement symlink or block opening a FIFO.
 const posix=process.platform!=='win32';
 if(posix&&(!constants.O_NOFOLLOW||!constants.O_NONBLOCK))throw Error('safe evidence open flags unavailable');
 const flags=posix?constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK:'r';
 const fd=openSync(path,flags);
 try {
  const opened=fstatSync(fd);
  const sameMetadata=(a,b)=>a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
  if(!opened.isFile()||!sameMetadata(stat,opened)||
     (posix&&(opened.dev!==stat.dev||opened.ino!==stat.ino)))throw Error('evidence file changed');
  const data=Buffer.alloc(limit+1);
  let size=0;
  while(size<data.length){
   const count=readSync(fd,data,size,data.length-size,null);
   if(!count)break;
   size+=count;
  }
  if(size>limit)throw Error('evidence file exceeds '+limit+' bytes');
  const after=fstatSync(fd);
  const pathAfter=lstatSync(path);
  if(size!==opened.size||!sameMetadata(opened,after)||!pathAfter.isFile()||!sameMetadata(stat,pathAfter)||
     (process.platform!=='win32'&&(opened.dev!==pathAfter.dev||opened.ino!==pathAfter.ino)))
   throw Error('evidence file changed');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM}).decode(data.subarray(0,size));
 } finally {closeSync(fd)}
}

function parseReport(source){
  // Preserve raw number tokens before IEEE-754 rounding loses precision.
  // Only direct fields of actual stage objects are part of the v1 timing contract.
  const invalidTimings=new WeakSet();
  const invalidHeader=new WeakSet();
  const report=JSON.parse(source,function(key,value,context){
   if((key==='durationMs'||key==='timeoutMs')&&typeof value==='number'&&
      !/^(?:0|[1-9]\d*)$/.test(context.source??''))invalidTimings.add(this);
   if(typeof value==='number'&&((key==='schemaVersion'&&context.source!=='1')||
      (key==='exitCode'&&context.source!=='0')))invalidHeader.add(this);
   return value;
  });
  if(invalidHeader.has(report))throw Error('invalid report header literal');
  if(Array.isArray(report?.stages)&&report.stages.some(stage=>invalidTimings.has(stage)))
   throw Error('invalid stage timing literal');
  // JSON.parse retains the last duplicate property. Reject ambiguity per object,
  // while allowing identical names in different stage or diagnostic objects.
  const objects=[];
  for(const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}]/g)){
   if(token[0]==='{')objects.push(new Set());
   else if(token[0]==='}')objects.pop();
   else if(/^[\x20\t\r\n]*:/.test(source.slice(token.index+token[0].length))){
    const key=JSON.parse(token[0]),seen=objects.at(-1);
    if(seen.has(key))throw Error('duplicate report key');
    seen.add(key);
   }
  }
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
   if(!/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(pin))throw Error('invalid trusted Node pin');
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
