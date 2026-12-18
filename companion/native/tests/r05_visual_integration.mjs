// Real Windows UI acceptance against the pinned, isolated R05 gateway.
// The only credential is disposable and reaches the child through its private
// environment; no production host, ordinary profile, or global settings enter.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm,lstat} from 'node:fs/promises';
import {join,resolve,dirname,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createR05Lab} from '../labs/r05-readonly-bridge.mjs';

const [upstreamRoot,application,captureArgument,reportArgument] = process.argv.slice(2);
if (process.platform !== 'win32' || process.version !== 'v22.16.0')
  throw Error('Run the real Windows application with the verified portable Node v22.16.0.');
if (!upstreamRoot || !application || !captureArgument || !reportArgument || process.argv.length !== 6)
  throw Error('Usage: node r05_visual_integration.mjs PINNED_UPSTREAM APPLICATION NEW_CAPTURE_DIRECTORY NEW_REPORT_JSON');
if (!isAbsolute(captureArgument) || !isAbsolute(reportArgument)) throw Error('Use absolute evidence paths.');
const captures = resolve(captureArgument), report = resolve(reportArgument);
for (const path of [captures,report]) {
  try {await lstat(path); throw Error('Evidence destination already exists.');}
  catch(error) {if(error.code !== 'ENOENT') throw error;}
}
await mkdir(dirname(captures),{recursive:true});await mkdir(dirname(report),{recursive:true});
const temporary=await mkdtemp(join(tmpdir(),'em-r05-visual-060-'));
const profile=join(temporary,'profile'); // Must remain nonexistent until the app starts.
const credentialPath=join(temporary,'credential.json');
const bearer=randomBytes(32).toString('hex');
await writeFile(credentialPath,JSON.stringify({schema:1,isolatedLab:true,revoked:false,
  bearer,expiresAt:Date.now()+60000,principal:{id:'lab-reader',tenant:'lab-tenant-a',grants:[
    {kind:'workspace.get',workspaceId:'lab-workspace-a'},
    {kind:'workspace.get',workspaceId:'lab-workspace-b'}]}}),{flag:'wx',mode:0o600});
const checks=[];const passed=name=>checks.push(name);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
let lab,child,timer,forceTimer,timedOut=false,forced=false,exited=false,closeRequested=false,temporaryRemoved=false;
let stdout='',stderr='',failure=null,captureMetadata=null,files=[];
const started=Date.now();
async function gracefulClose() {
  if(!child || exited || !child.pid || closeRequested)return;
  closeRequested=true;
  // Only the child this harness started. CloseMainWindow sends WM_CLOSE, which
  // the application's explicit visual-QA mode handles by quitting, not hiding.
  const command=`$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if($p){[void]$p.CloseMainWindow()}`;
  const closer=spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{windowsHide:true,stdio:'ignore'});
  closer.on('error',()=>{});
  forceTimer=setTimeout(()=>{if(!exited){forced=true;child.kill();}},2000);
}
try {
  const executable=resolve(application);const applicationHash=hash(await readFile(executable));
  lab=await createR05Lab({upstreamRoot:resolve(upstreamRoot),runtimeParent:temporary,credentialPath});
  child=spawn(executable,['--profile',profile,'--visual-capture',captures,'--live-lab-endpoint',lab.endpoint],
    {env:{...process.env,EM_R05_TEST_TOKEN:bearer},stdio:['ignore','pipe','pipe']});
  const bounded=(previous,data)=>{const next=previous+data.toString();if(next.length>1048576)throw Error('Application diagnostic limit exceeded.');return next;};
  child.stdout.on('data',data=>{try{stdout=bounded(stdout,data);}catch{timedOut=true;void gracefulClose();}});
  child.stderr.on('data',data=>{try{stderr=bounded(stderr,data);}catch{timedOut=true;void gracefulClose();}});
  timer=setTimeout(()=>{timedOut=true;void gracefulClose();},30000);
  const status=await new Promise((accept,reject)=>{
    child.once('error',reject);child.once('close',(code,signal)=>{exited=true;accept({code,signal});});
  });
  clearTimeout(timer);clearTimeout(forceTimer);
  assert.equal(timedOut,false,'Application exceeded its bounded visual-QA lifetime.');
  assert.equal(forced,false,'Forced termination cannot pass visual acceptance.');
  assert.equal(status.code,0,'Native Live visual acceptance failed; inspect failure.txt and the saved diagnostics.');
  passed('real_window_exited_normally');
  captureMetadata=JSON.parse(await readFile(join(captures,'live-captures.json'),'utf8'));
  assert.equal(captureMetadata.hardware,true);assert.equal(captureMetadata.contract,'workspace.list');
  assert.equal(captureMetadata.credential_removed,true);assert(Number.isFinite(captureMetadata.stop_ms)&&captureMetadata.stop_ms>=0&&captureMetadata.stop_ms<2000);
  passed('hardware_winhttp_credential_lifecycle_and_stop');
  const expected=['Live-R05-dark-home.png','Live-R05-dark-workspaces.png','Live-R05-light-home.png','Live-R05-light-workspaces.png',
    'Live-R05-dark-source.png','Live-R05-dark-network-unavailable.png','Live-R05-dark-organization-unavailable.png','Live-R05-dark-zephyr.png','Live-R05-dark-stopped.png'];
  assert.deepEqual(captureMetadata.captures.map(x=>x.file),expected);
  let previousFrame=0;
  for(const [index,capture] of captureMetadata.captures.entries()) {
    assert(capture.frame>previousFrame);previousFrame=capture.frame;
    assert.equal(capture.connected,index<8);assert.equal(capture.rows,index<8?2:0);
    const bytes=await readFile(join(captures,capture.file));
    assert(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));
    assert.equal(bytes.readUInt32BE(16),capture.width);assert.equal(bytes.readUInt32BE(20),capture.height);
    files.push({file:capture.file,sha256:hash(bytes),bytes:bytes.length,...capture});
  }
  passed('nine_fresh_hardware_frames_and_no_demo_rows');
  const endpoint=lab.endpoint;await lab.close();
  const database=new DatabaseSync(lab.database,{readOnly:true});
  try {
    assert.equal(database.prepare('SELECT revision FROM control_state').get().revision,0);
    for(const table of ['operations','outbox','delivery_receipts'])assert.equal(database.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
  }finally{database.close();}
  passed('actual_upstream_database_unchanged');
  const audit=(await readFile(lab.auditPath,'utf8')).trim().split('\n').map(JSON.parse);
  assert(audit.length>0&&audit.every((entry,index)=>entry.sequence===index+1&&entry.operation==='workspace.list'&&entry.status==='allowed'&&entry.rows===2));
  assert(!JSON.stringify(audit).includes(bearer));
  await writeFile(join(captures,'read-audit.jsonl'),audit.map(x=>JSON.stringify(x)).join('\n')+'\n',{flag:'wx'});
  passed('durable_secret_free_read_audit');
  await assert.rejects(fetch(endpoint,{signal:AbortSignal.timeout(1000)}));passed('listener_closed');
  files.unshift({file:'EmergMeshCompanion.exe',sha256:applicationHash});
}catch(error){failure=String(error.message).replaceAll(bearer,'[redacted]');}
finally {
  clearTimeout(timer);clearTimeout(forceTimer);
  if(lab)await lab.close();
  if(child&&!exited){await gracefulClose();await new Promise(resolve=>child.once('close',()=>{exited=true;resolve();}));clearTimeout(forceTimer);}
  await writeFile(report+'.stdout.log',stdout.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  await writeFile(report+'.stderr.log',stderr.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  // Retain a failed profile for exact credential cleanup if Windows did not run
  // the app's RAII shutdown. Normal success removes all disposable state.
  await rm(credentialPath,{force:true});
  if(!child || captureMetadata?.credential_removed===true){await rm(temporary,{recursive:true,force:true});temporaryRemoved=true;}
}
const result={ok:failure===null,node:process.version,platform:process.platform,isolatedLab:true,
  upstream:'5f9598e788a25cc24ee69f9c431159de57c936ad',elapsedMs:Date.now()-started,
  timedOut,forced,checks,assertions:checks.length,captureMetadata,files,failure,
  cleanup:{processExited:exited,temporaryRemoved,credentialRemoved:captureMetadata?.credential_removed===true,
    ...(!temporaryRemoved?{retainedPrivateProfile:profile}:{})}};
await writeFile(report,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify(result,null,2));if(failure)process.exitCode=1;
