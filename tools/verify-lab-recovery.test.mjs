import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const drill=fileURLToPath(new URL('./verify-lab-recovery.mjs',import.meta.url));

test('recovery emits success only after cleanup',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-report-cleanup-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'cleanup-fault.mjs');
 // Inject a fault only on recursive removal of the drill-owned fixture.
 // Actually remove it before throwing, so the test leaves no synthetic database.
 writeFileSync(preload,`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
const remove=fs.rmSync;
fs.rmSync=function(path,options){
 const result=remove(path,options);
 if(options?.recursive&&basename(String(path)).startsWith('emergmesh-recovery-')){
  throw Error('synthetic recovery cleanup failure');
 }
 return result;
};
syncBuiltinESMExports();
`);
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run=(args=[])=>{
  const result=spawnSync(process.execPath,[...args,drill],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  return result;
 };
 const normal=run();
 assert.equal(normal.status,0,normal.stderr);
 // The saved evidence must expose each observation, not just a success flag.
 assert.deepEqual(JSON.parse(normal.stdout),{
  ok:true,mode:'synthetic-offline',snapshotRevision:2,laterSourceRevision:3,
  journalRows:2,outboxRows:2,sourcePathUnavailable:true,outboxReservation:'reconcile',completedReceipt:'replay_and_conflict',
  backupUnchanged:true,restoredThaw:{revision:3,replayed:true,dispatched:false},completeRowsPreserved:true,
  finalRestore:{revision:3,journalRows:3,outboxRows:3,pendingRows:1,completedRows:2,reservedReceipts:1,
   completedReceipts:2,integrity:'ok',sourceRowsUnchanged:true},shortTransferRefused:true,sameSizeTransferRefused:true,
  rejectedCopiesRemoved:true,existingDestinationPreserved:true,integrity:'ok',tenantIsolation:'pass',replayWithoutDuplicate:'pass'
 });
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
 const fault=run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic recovery cleanup failure/);
 assert.equal(fault.stdout,'','cleanup failure must not emit a success report');
 assert.deepEqual(readdirSync(root),['cleanup-fault.mjs']);
});

test('recovery removes a newly copied database when digest input cannot be read',t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-copy-read-fault-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload=join(root,'copy-read-fault.mjs');
 writeFileSync(preload,[
  "import assert from 'node:assert/strict';",
  "import fs from 'node:fs';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "import {basename,dirname,join} from 'node:path';",
  "const read=fs.readFileSync,remove=fs.rmSync;",
  "let destination,backupBytes;",
  "fs.readFileSync=function(path,...args){",
  " if(typeof path==='string'&&basename(path)==='control.sqlite'&&basename(dirname(path))==='isolated'){",
  "  assert.equal(destination,undefined,'verification must read the new destination once');",
  "  const bytes=read(path,...args);",
  "  backupBytes=read(join(dirname(dirname(path)),'snapshot.sqlite'));",
  "  assert.deepEqual(bytes,backupBytes);destination=path;",
  "  throw Error('synthetic recovery copy read failure');",
  " }",
  " return read(path,...args);",
  "};",
  "fs.rmSync=function(path,options){",
  " if(destination&&path===destination){",
  "  const result=remove(path,options);",
  "  assert.equal(fs.existsSync(path),false);",
  "  assert.deepEqual(read(join(dirname(dirname(path)),'snapshot.sqlite')),backupBytes);",
  "  assert.equal(fs.existsSync(path+'-wal'),false);",
  "  assert.equal(fs.existsSync(path+'-shm'),false);",
  "  process.stderr.write('synthetic copied database removed before fixture cleanup\\n');",
  "  return result;",
  " }",
  " return remove(path,options);",
  "};",
  "syncBuiltinESMExports();",
 ].join('\n'));
 const env={...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const fault=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,drill],{
  env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
 });
 assert.ifError(fault.error);
 assert.equal(fault.signal,null);
 assert.notEqual(fault.status,0);
 assert.equal(fault.stdout,'','verification failure must not emit a success report');
 assert.match(fault.stderr,/synthetic recovery copy read failure/);
 assert.equal((fault.stderr.match(/^synthetic copied database removed before fixture cleanup\r?$/gm)||[]).length,1);
 assert.deepEqual(readdirSync(root),['copy-read-fault.mjs']);
});
