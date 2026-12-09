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

// Failure diagnostics are untrusted adapter data too: do not invoke nested hooks.
function ownData(value,key){
 if(!value||typeof value!=='object'||isProxy(value))return undefined;
 const desc=Object.getOwnPropertyDescriptor(value,key);
 return desc&&Object.hasOwn(desc,'value')?desc.value:undefined;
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
  // Snapshot own data properties; refuse accessors and inherited result fields.
  try{
   if(result&&typeof result==='object'&&!Array.isArray(result)){
    const fields=Object.getOwnPropertyDescriptors(result);
    if(['status','error','signal'].some(key=>Object.hasOwn(fields,key)?!Object.hasOwn(fields[key],'value'):key in result))result=null;
    else result={status:fields.status?.value,error:fields.error?.value,signal:fields.signal?.value};
   }
  }catch{result=null;}
  // Reject malformed synchronous adapter results before interpreting exit status.
  if(!result||typeof result!=='object'||Array.isArray(result)||!Object.hasOwn(result,'status')||
     (result.status===null?!result.error&&!result.signal:!Number.isSafeInteger(result.status)||result.status<0)){
   result={status:null,error:Error('invalid stage result')};
  }
  // Monotonic elapsed time includes child startup and shutdown, not wall-clock changes.
  results[index].durationMs=Math.max(0,Math.round(now()-started));
  if(result.error||result.signal||result.status!==0){
   results[index].status='fail';
   results[index].failureKind=ownData(result.error,'code')==='ETIMEDOUT'?'timeout':result.error?'launch':result.signal?'signal':'exit';
   const detail=ownData(result.error,'message')??result.signal??(result.error?'invalid failure detail':'exit '+result.status);
   error('FAILED: '+name+' ('+(typeof detail==='string'?detail:'invalid failure detail')+')');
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
