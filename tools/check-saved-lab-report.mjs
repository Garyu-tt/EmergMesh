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
 return descriptor&&(Array.isArray(object)||descriptor.enumerable)&&Object.hasOwn(descriptor,'value')?descriptor.value:undefined;
}
// Direct callers must provide local plain records or null-prototype records.
function isRecord(value){
 if(!value||typeof value!=='object'||types.isProxy(value)||Array.isArray(value))return false;
 const proto=Object.getPrototypeOf(value);
 return proto===Object.prototype||proto===null;
}
function requireExpectedNode(expectedNode){
 if(typeof expectedNode!=='string' || !/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(expectedNode)) throw Error('invalid trusted Node version');
}
export function checkReport(report,expectedNode) {
 requireExpectedNode(expectedNode);
 if (!isRecord(report) || ownData(report,'schemaVersion')!==1 || ownData(report,'mode')!=='synthetic-offline')
  throw Error('expected a version-1 synthetic offline report');
 if (ownData(report,'node')!==expectedNode) throw Error('report Node version does not match the trusted pin');
 if (!Object.is(ownData(report,'exitCode'),0)) throw Error('report exit code is not zero');
 const entries=ownData(report,'stages');
 if (!entries || types.isProxy(entries) || !Array.isArray(entries) || entries.length!==stages.length)
  throw Error('report does not cover exactly seven stages');
 for (const [index,name] of stages.entries()) {
  const entry=ownData(entries,String(index));
  if (!isRecord(entry) || ownData(entry,'name')!==name || ownData(entry,'status')!=='pass')
   throw Error('expected passed stage: '+name);
  // Optional known diagnostics must be own data properties if present.
  // Do not execute getters or inspect inherited/unknown diagnostics.
  if(Object.hasOwn(entry,'failureKind'))throw Error('passed stage contains failureKind: '+name);
  for(const [key,min,label] of [['durationMs',0,'duration'],['timeoutMs',1,'timeout']]){
   const descriptor=Object.getOwnPropertyDescriptor(entry,key);
   if(descriptor&&(!Object.hasOwn(descriptor,'value')||!Number.isSafeInteger(descriptor.value)||descriptor.value<min||Object.is(descriptor.value,-0)))
    throw Error('invalid stage '+label+': '+name);
  }
 }
 return {ok:true,node:expectedNode,passedStages:stages.length};
}

// JavaScript permits throwing values other than Error, including null.
function errorMessage(error) {
 try {const message=error?.message;return typeof message==='string'?message:String(error)}
 catch {return '<unprintable thrown value>'}
}

function readText(path,limit,ignoreBOM=false) {
 const stat=lstatSync(path);
 if (!stat.isFile() || stat.size>limit) throw Error('expected a regular evidence file within '+limit+' bytes');
 // Reuse #202: avoid following replacement symlinks or blocking on FIFOs.
 const posix=process.platform!=='win32';
 if(posix&&(!constants.O_NOFOLLOW||!constants.O_NONBLOCK))throw Error('safe evidence open flags unavailable');
 const flags=posix?constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK:'r';
 const fd=openSync(path,flags);
 let primary,failed=false;
 try {
  const opened=fstatSync(fd);
  const sameMetadata=(a,b)=>a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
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
  const pathAfter=lstatSync(path);
  if(size!==opened.size||!same(opened,fstatSync(fd))||!pathAfter.isFile()||!same(stat,pathAfter))throw Error('evidence file changed or was incompletely read');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM}).decode(data.subarray(0,size));
 } catch(error) {
  primary=error;failed=true;
  throw error;
 } finally {
  try {closeSync(fd)} catch(cleanup) {
   if(failed)throw new AggregateError([primary,cleanup],`${errorMessage(primary)}; evidence descriptor cleanup failed: ${errorMessage(cleanup)}`,{cause:primary});
   throw cleanup;
  }
 }
}

function parseReport(source){
  const report=JSON.parse(source);
  // Track object and array scopes iteratively, without a recursive reviver.
  const stack=[];
  let stagesStart=-1,invalidHeader=false,invalidTiming=false;
  for(const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)){
   const value=token[0],parent=stack.at(-1);
   if(value==='{')stack.push({seen:new Set(),stage:parent?.stages===true});
   else if(value==='[')stack.push({stages:token.index===stagesStart});
   else if(value==='}'||value===']')stack.pop();
   else {
    const after=source.slice(token.index+value.length);
    const colon=/^[\x20\t\r\n]*:[\x20\t\r\n]*/.exec(after);
    if(!colon)continue;
    const key=JSON.parse(value),seen=parent.seen;
    if(seen.has(key))throw Error('duplicate report key');
    seen.add(key);
    const root=stack.length===1;
    const raw=after.slice(colon[0].length);
    if(root&&key==='stages'&&raw[0]==='[')stagesStart=token.index+value.length+colon[0].length;
    const header=root&&(key==='schemaVersion'||key==='exitCode');
    const timing=parent.stage&&(key==='durationMs'||key==='timeoutMs');
    if(header||timing){
     const number=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw);
     if(number&&header&&number[0]!== (key==='schemaVersion'?'1':'0'))invalidHeader=true;
     if(number&&timing&&!/^(?:0|[1-9][0-9]*)$/.test(number[0]))invalidTiming=true;
    }
   }
  }
  // Duplicate-key ambiguity takes precedence over noncanonical numbers.
  if(invalidHeader)throw Error('invalid report header literal');
  if(invalidTiming)throw Error('invalid stage timing literal');
  return report;
}

// Both the CLI and in-process file regressions use the identical validation path.
export function checkSavedReport(path,statusPath,expectedNode){
 requireExpectedNode(expectedNode);
 const result=checkReport(parseReport(readText(path,maxBytes)),expectedNode);
 if(statusPath!==undefined){
  if(!['0','0\n','0\r\n'].includes(readText(statusPath,32,true)))throw Error('saved process exit code is not canonical zero');
  result.processExitVerified=true;
 }
 return result;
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
   console.log(JSON.stringify(checkSavedReport(path,statusPath,'v'+pin)));
  }catch(error){
   console.error('Saved lab report not accepted: '+errorMessage(error));
   process.exitCode=1;
  }
 }
}
