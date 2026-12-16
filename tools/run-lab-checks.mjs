import {spawnSync} from 'node:child_process';
import {isProxy,isNativeError} from 'node:util/types';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
// When an accepted gate is added, update this list and its exact coverage regression.
const defaultTimeoutMs=60_000;
const stages=[
 ['architecture',['tools/check-architecture.mjs']],
 ['architecture regressions',['--test','tools/check-architecture.test.mjs']],
 ['simulation',['sim/test.mjs']],
 ['storage and gateway',['--test','core/store.test.mjs','api/workspace-gateway.test.mjs','core/wal-snapshot.test.mjs','core/receipt-atomicity.test.mjs','core/delivery.test.mjs','tools/run-lab-checks.test.mjs','tools/verify-lab-recovery.test.mjs'],120_000],
 ['operator walkthrough',['tools/verify-workspace-walkthrough.mjs']],
 ['standalone recovery',['tools/verify-lab-recovery.mjs']],
 ['candidate evidence',['--test','tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs','tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs','tools/check-saved-lab-report.test.mjs']]
];
// The growing SQLite suite exceeded 60s on a clean Windows CI extraction.
// Keep a finite budget for each gate; only storage and gateway gets extra time.
// A synchronous spawn otherwise waits indefinitely when a child ignores SIGTERM.
// Force termination of the direct child on timeout; this is not process-tree cleanup.
export const spawnGate=(args,stdio,timeout)=>spawnSync(process.execPath,args,{cwd:root,stdio,timeout,killSignal:'SIGKILL',windowsHide:true});
const run=(args,timeout)=>spawnGate(args,'inherit',timeout);

// Read diagnostics without executing nested error getters or proxy traps.
function errorField(value,key){
 if(!value||typeof value!=='object'||isProxy(value))return undefined;
 const desc=Object.getOwnPropertyDescriptor(value,key);
 return desc&&Object.hasOwn(desc,'value')?desc.value:undefined;
}

// Snapshot only the three adapter fields. Never traverse a proxy or read an accessor.
function snapshotStageResult(value){
 if(!value||typeof value!=='object'||isProxy(value)||Array.isArray(value))return null;
 const snapshot={status:undefined,error:undefined,signal:undefined};
 for(const key of ['status','error','signal']){
  const desc=Object.getOwnPropertyDescriptor(value,key);
  if(desc){
   if(!Object.hasOwn(desc,'value'))return null;
   snapshot[key]=desc.value;
  }else{
   if(key==='status')return null;
   for(let parent=Object.getPrototypeOf(value);parent;parent=Object.getPrototypeOf(parent)){
    if(isProxy(parent)||Object.getOwnPropertyDescriptor(parent,key))return null;
   }
  }
 }
 return snapshot;
}

export function runAcceptance({runStage=run,log=console.log,error=console.error,report,now=()=>performance.now()}={}){
 const results=stages.map(([name,,timeoutMs=defaultTimeoutMs])=>({name,status:'not_run',timeoutMs}));
 const finish=exitCode=>{
  report?.({schemaVersion:1,mode:'synthetic-offline',node:process.version,exitCode,stages:results});
  return exitCode;
 };
 log('EmergMesh offline acceptance on '+process.version);
 for(const [index,[name,args]] of stages.entries()){
  log('Checking '+name);
  const started=now();
  let result;
  try{result=runStage([...args],results[index].timeoutMs);}
  catch(cause){result={status:null,error:isNativeError(cause)?cause:Error('stage runner threw')};}
  result=snapshotStageResult(result)??{status:null,error:Error('invalid stage runner result'),signal:undefined};
  // Monotonic elapsed time includes child startup and shutdown, not wall-clock changes.
  results[index].durationMs=Math.max(0,Math.round(now()-started));
  if(result.error||result.signal||result.status!==0){
   results[index].status='fail';
   results[index].failureKind=errorField(result.error,'code')==='ETIMEDOUT'?'timeout':result.error?'launch':result.signal?'signal':'exit';
   const detail=result.error?(errorField(result.error,'message')??'invalid failure detail'):result.signal??('exit '+(typeof result.status==='number'||result.status==null?result.status:'invalid status'));
   error('FAILED: '+name+' ('+(typeof detail==='string'?detail:'invalid failure detail')+')');
   // Preserve portable nonzero statuses; a larger native status can wrap to zero at the process boundary.
   return finish(Number.isInteger(result.status)&&result.status>0&&result.status<=255?result.status:1);
  }
  results[index].status='pass';
 }
 log('PASS: all '+stages.length+' offline gates');
 return finish(0);
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const args=process.argv.slice(2);
 if(!args.length){
  process.exitCode=runAcceptance();
 }else if(args.length===1&&args[0]==='--report'){
  process.exitCode=runAcceptance({
   runStage:(stage,timeout)=>spawnGate(stage,['inherit',2,2],timeout),log:console.error,
   report:result=>console.log(JSON.stringify(result))
  });
 }else{
  const help=args.length===1&&args[0]==='--help';
  (help?console.log:console.error)('Usage: node tools/run-lab-checks.mjs [--help | --report]');
  process.exitCode=help?0:2;
 }
}
