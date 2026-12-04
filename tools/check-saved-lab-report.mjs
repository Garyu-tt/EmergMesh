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
  const stage=report.stages[index];
  if (stage?.name!==name || stage?.status!=='pass')
   throw Error('expected passed stage: '+name);
  // Older v1 reports omit diagnostics. When present, known fields must not
  // contradict a successful run; future unrelated diagnostic fields remain allowed.
  if (Object.hasOwn(stage,'failureKind'))
   throw Error('passed stage contains failureKind: '+name);
  if (Object.hasOwn(stage,'durationMs') &&
      (!Number.isSafeInteger(stage.durationMs)||stage.durationMs<0))
   throw Error('invalid stage duration: '+name);
  if (Object.hasOwn(stage,'timeoutMs') &&
      (!Number.isSafeInteger(stage.timeoutMs)||stage.timeoutMs<=0))
   throw Error('invalid stage timeout: '+name);
 }
 return {ok:true,node:expectedNode,passedStages:stages.length};
}

function readText(path,limit,ignoreBOM=false) {
 const stat=lstatSync(path);
 if (!stat.isFile() || stat.size>limit) throw Error('expected a regular evidence file within '+limit+' bytes');
 const fd=openSync(path,'r');
 try {
  const data=Buffer.alloc(limit+1);
  let size=0;
  while(size<data.length){
   const count=readSync(fd,data,size,data.length-size,null);
   if(!count)break;
   size+=count;
  }
  if(size>limit)throw Error('evidence file exceeds '+limit+' bytes');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM}).decode(data.subarray(0,size));
 } finally {closeSync(fd)}
}

function parseReport(source){
 // JSON.parse checks the grammar without a recursive JS reviver. The
 // bounded lexical pass rejects duplicate keys and inspects only direct
 // timing fields of objects in the root stages array.
 const report=JSON.parse(source);
 const frames=[];
 const tokens=/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null/g;
 for(const [token] of source.matchAll(tokens)){
  if(token==='}'||token===']'){frames.pop();continue}
  if(token===','||token===':')continue;
  const parent=frames.at(-1);
  if(parent?.keys && parent.key===undefined){
   const key=JSON.parse(token);
   if(parent.keys.has(key))throw Error('duplicate report key');
   parent.keys.add(key);
   parent.key=key;
   continue;
  }
  const key=parent?.key;
  if(parent?.keys)parent.key=undefined;
  if(token==='{'||token==='['){
   const role=!parent&&token==='{'?'root':
    parent?.role==='root'&&key==='stages'&&token==='['?'stages':
    parent?.role==='stages'&&token==='{'?'stage':'other';
   frames.push({role,keys:token==='{'?new Set():null,key:undefined});
  }else if(parent?.role==='stage'&&(key==='durationMs'||key==='timeoutMs')&&
           /^[-0-9]/.test(token)&&!/^(?:0|[1-9][0-9]*)$/.test(token)){
   throw Error('stage timing must use decimal integer notation');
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
