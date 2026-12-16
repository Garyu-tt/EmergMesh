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

// Snapshot only own data fields; malformed records must never run caller hooks.
function stageResult(value){
 const invalid=()=>({__proto__:null,status:null,error:Error('invalid stage runner result'),signal:null});
 if(!value||typeof value!=='object'||isProxy(value)||Array.isArray(value))return invalid();
 const proto=Object.getPrototypeOf(value);
 if(proto!==null&&proto!==Object.prototype)return invalid();
 const result=Object.create(null);
 for(const key of ['status','error','signal']){
  const desc=Object.getOwnPropertyDescriptor(value,key);
  if(desc&&!Object.hasOwn(desc,'value'))return invalid();
  result[key]=desc?.value;
 }
 if(Object.is(result.status,-0))return invalid();
 return result;
}

export function runAcceptance({runStage=run,log=console.log,error=console.error,report,now=()=>performance.now()}={}){
 const results=stages.map(([name,,timeoutMs=defaultTimeoutMs])=>({name,status:'not_run',timeoutMs}));
 const finish=exitCode=>{
  report?.({schemaVersion:1,mode:'synthetic-offline',node:process.version,exitCode,stages:results});
  return exitCode;
 };
 log('EmergMesh offline acceptance on '+process.version);
 // Treat thrown clock reads exactly like malformed clock values.
 const readClock=()=>{try{return now()}catch{return NaN}};
 let previousEnd=0;
 for(const [index,[name,args]] of stages.entries()){
  log('Checking '+name);
  const started=readClock();
  if(!Number.isFinite(started)||started<previousEnd){error('FAILED: '+name+' (invalid monotonic clock)');return 1}
  let result;
  try{result=runStage([...args],results[index].timeoutMs);}
  catch(cause){result={status:null,error:isNativeError(cause)?cause:Error('stage runner threw')};}
  result=stageResult(result);
  // Capture inert diagnostic fields before the caller-supplied end clock.
  const errorCode=errorField(result.error,'code'),errorMessage=errorField(result.error,'message');
  // A malformed clock is an evidence failure, not a gate result. Do not emit a v1 report.
  const ended=readClock();
  const duration=Number.isFinite(ended)&&ended>=started?Math.round(ended-started):NaN;
  if(!Number.isSafeInteger(duration)){
   error('FAILED: '+name+' (invalid monotonic clock)');return 1;
  }
  previousEnd=ended;
  results[index].durationMs=duration===0?0:duration;
  const hasError=result.error!=null,hasSignal=result.signal!=null;
  if(hasError||hasSignal||result.status!==0){
   results[index].status='fail';
   results[index].failureKind=errorCode==='ETIMEDOUT'?'timeout':hasError?'launch':hasSignal?'signal':'exit';
   const detail=hasError?(errorMessage??'invalid failure detail'):result.signal??('exit '+(typeof result.status==='number'||result.status==null?result.status:'invalid status'));
   // Bound runner-owned detail to 1024 UTF-16 code units before escaping controls.
   let boundedDetail=typeof detail==='string'?detail.slice(0,1024):null;
   // If the cut bisects a valid surrogate pair, omit the whole scalar.
   if(boundedDetail!==null&&detail.length>1024&&/[\uD800-\uDBFF]/u.test(boundedDetail[1023])&&/[\uDC00-\uDFFF]/u.test(detail[1024]))boundedDetail=boundedDetail.slice(0,-1);
   const safeDetail=boundedDetail!==null?boundedDetail.replaceAll('\\','\\\\').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/gu,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+(detail.length>1024?' [truncated]':''):'invalid failure detail';
   error('FAILED: '+name+' ('+safeDetail+')');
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
