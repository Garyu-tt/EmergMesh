import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
// When an accepted gate is added, update this list and its exact coverage regression.
const stages=[
 ['architecture',['tools/check-architecture.mjs']],
 ['architecture regressions',['--test','tools/check-architecture.test.mjs']],
 ['simulation',['sim/test.mjs']],
 ['storage and gateway',['--test','core/store.test.mjs','api/workspace-gateway.test.mjs','core/wal-snapshot.test.mjs','core/receipt-atomicity.test.mjs','core/delivery.test.mjs','tools/run-lab-checks.test.mjs']],
 ['operator walkthrough',['tools/verify-workspace-walkthrough.mjs']],
 ['standalone recovery',['tools/verify-lab-recovery.mjs']],
 ['candidate evidence',['--test','tools/export-offline-candidate.test.mjs','tools/verify-offline-candidate.test.mjs','tools/candidate-roundtrip.test.mjs','tools/check-lab-prerequisites.test.mjs']]
];
const run=args=>spawnSync(process.execPath,args,{cwd:root,stdio:'inherit',timeout:60_000,windowsHide:true});

export function runAcceptance({runStage=run,log=console.log,error=console.error}={}){
 log('EmergMesh offline acceptance on '+process.version);
 for(const [name,args] of stages){
  log('Checking '+name);
  const result=runStage([...args]);
  if(result.error||result.signal||result.status!==0){
   const detail=result.error?.message??result.signal??('exit '+result.status);
   error('FAILED: '+name+' ('+detail+')');
   return Number.isInteger(result.status)&&result.status>0?result.status:1;
  }
 }
 log('PASS: all '+stages.length+' offline gates');
 return 0;
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 if(process.argv.length>2){
  const help=process.argv.length===3&&process.argv[2]==='--help';
  (help?console.log:console.error)('Usage: node tools/run-lab-checks.mjs [--help]');
  process.exitCode=help?0:2;
 }else process.exitCode=runAcceptance();
}
