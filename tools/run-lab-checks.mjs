import {spawnSync} from 'node:child_process';
import {isNativeError,isProxy} from 'node:util/types';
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

// Extract only primitive diagnostics from a native error. Never invoke hooks.
function snapshotStageError(value){
 const fallback={message:'invalid stage error'};
 if(!value||typeof value!=='object'||isProxy(value)||!isNativeError(value))return fallback;
 const diagnostic={message:'stage launch failed'};
 for(const key of ['code','message']){
  const desc=Object.getOwnPropertyDescriptor(value,key);
  if(!desc)continue;
  if(!Object.hasOwn(desc,'value')||typeof desc.value!=='string')return fallback;
  diagnostic[key]=desc.value;
 }
 return diagnostic;
}

// Snapshot only own data fields of the synchronous adapter record; never run its getters.
function normalizeStageResult(result){
 const invalid=()=>({status:null,error:{message:'invalid stage result'}});
 if(!result||typeof result!=='object'||isProxy(result)||Array.isArray(result))return invalid();
 const proto=Object.getPrototypeOf(result);
 if(proto!==Object.prototype&&proto!==null)return invalid();
 const snapshot=Object.create(null);
 for(const key of ['status','error','signal']){
  const desc=Object.getOwnPropertyDescriptor(result,key);
  if(!desc){if(key==='status')return invalid();continue;}
  if(!Object.hasOwn(desc,'value'))return invalid();
  snapshot[key]=desc.value;
 }
 if(snapshot.status===null?!snapshot.error&&!snapshot.signal:!Number.isSafeInteger(snapshot.status)||snapshot.status<0)return invalid();
 if(snapshot.signal!=null&&(typeof snapshot.signal!=='string'||!snapshot.signal))return invalid();
 if(snapshot.error!=null)snapshot.error=snapshotStageError(snapshot.error);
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
  catch(cause){result={status:null,error:cause!=null?cause:Error('stage runner threw')};}
  result=normalizeStageResult(result);
  // Monotonic elapsed time includes child startup and shutdown, not wall-clock changes.
  results[index].durationMs=Math.max(0,Math.round(now()-started));
  if(result.error||result.signal||result.status!==0){
   results[index].status='fail';
   results[index].failureKind=result.error?.code==='ETIMEDOUT'?'timeout':result.error?'launch':result.signal?'signal':'exit';
   const detail=result.error?.message??result.signal??('exit '+result.status);
   error('FAILED: '+name+' ('+detail+')');
   return finish(Number.isInteger(result.status)&&result.status>0?result.status:1);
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
