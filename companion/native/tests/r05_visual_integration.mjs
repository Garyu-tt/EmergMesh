// SPDX-License-Identifier: GPL-2.0-only
// Real Windows UI acceptance against the pinned, isolated R05 gateway.
// The only credential is disposable and reaches the child through its private
// environment; no production host, ordinary profile, or global settings enter.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm,lstat,rename} from 'node:fs/promises';
import {join,resolve,dirname,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createR05Lab} from '../labs/r05-readonly-bridge.mjs';
import {createVisualPhaseController,expectedVisualCaptures,visualPhases} from './r05_visual_phases.mjs';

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
const phaseDirectory=join(temporary,'r05-visual-phases');await mkdir(phaseDirectory,{mode:0o700});
const credentialPath=join(temporary,'credential.json');
const bearer=randomBytes(32).toString('hex');
const credential={schema:1,isolatedLab:true,revoked:false,
  bearer,expiresAt:Date.now()+180000,principal:{id:'lab-reader',tenant:'lab-tenant-a',grants:[
    {kind:'workspace.get',workspaceId:'lab-workspace-a'},
    {kind:'workspace.get',workspaceId:'lab-workspace-b'}]}};
await writeFile(credentialPath,JSON.stringify(credential),{flag:'wx',mode:0o600});
const phases=await createVisualPhaseController({directory:phaseDirectory,credentialPath,credential});
const checks=[];const passed=name=>checks.push(name);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
let lab,child,timer,forceTimer,timedOut=false,forced=false,exited=false,closeRequested=false,temporaryRemoved=false;
let stdout='',stderr='',failure=null,captureMetadata=null,files=[];
let phaseService,phaseServiceStopped=false,phaseFailure=null;
let resumeChild,resumeExit,resumeStatus,resumeForceTimer,resumeExited=false,resumeForced=false,resumeCloseRequested=false;
let resumeStdout='',resumeStderr='',resumeDiagnosticOverflow=false,startupResume=null;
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
async function closeResume() {
  if(!resumeChild||resumeExited||!resumeChild.pid||resumeCloseRequested)return;
  resumeCloseRequested=true;
  const command=`$p=Get-Process -Id ${resumeChild.pid} -ErrorAction SilentlyContinue; if($p){[void]$p.CloseMainWindow()}`;
  const closer=spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{windowsHide:true,stdio:'ignore'});
  closer.on('error',()=>{});
  resumeForceTimer=setTimeout(()=>{if(!resumeExited){resumeForced=true;resumeChild.kill();}},2000);
}
const delay=milliseconds=>new Promise(accept=>setTimeout(accept,milliseconds));
async function auditRecords() {
  // Only complete fsync-backed lines are visible evidence while the server is
  // still running. Final validation below reads the closed audit in full.
  return (await readFile(lab.auditPath,'utf8')).split('\n').slice(0,-1).map(JSON.parse);
}
async function normalStartup(executable) {
  const request=join(phaseDirectory,'07-normal-startup.request');
  let info;try{info=await lstat(request);}catch(error){if(error.code==='ENOENT')return false;throw error;}
  assert(info.isFile()&&!info.isSymbolicLink()&&info.size<=64);
  assert.equal(await readFile(request,'utf8'),'normal-startup\n');phases.assertComplete();
  assert.match(lab.endpoint,/^http:\/\/127\.0\.0\.1:[0-9]+\/r05$/);
  const saved=await readFile(join(profile,'settings.ini'),'utf8');
  assert.match(saved,/^mode=live\r?$/m);assert(saved.split(/\r?\n/).includes('endpoint='+lab.endpoint));
  assert(!saved.includes(bearer),'The saved profile must never serialize its credential.');
  const baseline=await auditRecords();await delay(250);
  assert.equal((await auditRecords()).length,baseline.length,'The first process must be fully stopped before startup proof.');
  const benchmark=join(captures,'normal-startup.json');
  const environment={...process.env};delete environment.EM_R05_TEST_TOKEN;
  resumeChild=spawn(executable,['--profile',profile,'--benchmark',benchmark],
    {env:environment,stdio:['ignore','pipe','pipe']});
  resumeExit=new Promise(accept=>{
    resumeChild.once('error',error=>{resumeExited=true;resumeStatus={code:null,error:String(error.message)};accept(resumeStatus);});
    resumeChild.once('close',(code,signal)=>{resumeExited=true;resumeStatus={code,signal};accept(resumeStatus);});
  });
  const append=(previous,data)=>{
    const next=previous+data.toString();if(next.length>1048576){resumeDiagnosticOverflow=true;void closeResume();return next.slice(0,1048576);}return next;
  };
  resumeChild.stdout.on('data',data=>{resumeStdout=append(resumeStdout,data);});
  resumeChild.stderr.on('data',data=>{resumeStderr=append(resumeStderr,data);});
  const deadline=Date.now()+15000;let startup=null,reads=[];
  while(Date.now()<deadline) {
    assert.equal(resumeExited,false,'The normal startup process exited before source verification.');
    try {startup=JSON.parse(await readFile(benchmark,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
    reads=(await auditRecords()).slice(baseline.length);
    if(startup&&reads.length>=2)break;await delay(50);
  }
  assert(startup&&reads.length>=2,'Normal startup did not resume authenticated polling.');
  assert.equal(startup.pid,resumeChild.pid);assert.notEqual(startup.pid,child.pid);
  assert.equal(startup.first_frame_presented,true);assert.equal(startup.hardware,true);assert.equal(startup.software_fallback,false);
  assert(reads.every(entry=>entry.operation==='workspace.list'&&entry.status==='allowed'&&entry.rows===1));
  assert.equal(resumeDiagnosticOverflow,false);
  await closeResume();const status=await resumeExit;clearTimeout(resumeForceTimer);
  assert.equal(resumeForced,false,'Forced normal-instance cleanup cannot pass startup acceptance.');assert.equal(status.code,0);
  const finalAudit=await auditRecords();await delay(250);assert.equal((await auditRecords()).length,finalAudit.length);
  startupResume={ok:true,normalArgumentsOnly:true,secretPassedToSecondProcess:false,
    savedProfileMode:'live',source:'existing profile-scoped Windows Credential Manager token',
    firstWorkerStoppedBeforeLaunch:true,firstProcessRemainsForCredentialCleanup:true,
    firstPid:child.pid,pid:resumeChild.pid,
    auditSequenceBefore:baseline.at(-1)?.sequence??0,authenticatedReads:reads,
    startup,cleanup:{method:'CloseMainWindow',forced:false,exitCode:status.code},
    uiEvidence:'First hardware frame only; source state is proved by subsequent authenticated gateway reads. No second-process UI capture.'};
  const receipt=join(captures,'normal-startup-auth.json');
  await writeFile(receipt,JSON.stringify(startupResume,null,2)+'\n',{flag:'wx'});
  for(const path of [benchmark,receipt]){const bytes=await readFile(path);files.push({file:path===benchmark?'normal-startup.json':'normal-startup-auth.json',sha256:hash(bytes),bytes:bytes.length});}
  const ack=join(phaseDirectory,'07-normal-startup.ack');
  await writeFile(ack+'.pending','normal-startup\n',{flag:'wx'});await rename(ack+'.pending',ack);
  return true;
}
try {
  const executable=resolve(application);const applicationHash=hash(await readFile(executable));
  lab=await createR05Lab({upstreamRoot:resolve(upstreamRoot),runtimeParent:temporary,credentialPath,includeLongVisualWorkspace:true});
  child=spawn(executable,['--profile',profile,'--visual-capture',captures,'--live-lab-endpoint',lab.endpoint],
    {env:{...process.env,EM_R05_TEST_TOKEN:bearer},stdio:['ignore','pipe','pipe']});
  const bounded=(previous,data)=>{const next=previous+data.toString();if(next.length>1048576)throw Error('Application diagnostic limit exceeded.');return next;};
  child.stdout.on('data',data=>{try{stdout=bounded(stdout,data);}catch{timedOut=true;void gracefulClose();}});
  child.stderr.on('data',data=>{try{stderr=bounded(stderr,data);}catch{timedOut=true;void gracefulClose();}});
  phaseService=(async()=>{
    while(!phaseServiceStopped&&!exited){await phases.tick();if(!startupResume)await normalStartup(executable);await delay(25);}
  })().catch(error=>{phaseFailure=error;void gracefulClose();});
  timer=setTimeout(()=>{timedOut=true;void gracefulClose();},120000);
  const status=await new Promise((accept,reject)=>{
    child.once('error',reject);child.once('close',(code,signal)=>{exited=true;accept({code,signal});});
  });
  clearTimeout(timer);clearTimeout(forceTimer);
  phaseServiceStopped=true;await phaseService;if(phaseFailure)throw phaseFailure;
  assert.equal(timedOut,false,'Application exceeded its bounded visual-QA lifetime.');
  assert.equal(forced,false,'Forced termination cannot pass visual acceptance.');
  assert.equal(status.code,0,'Native Live visual acceptance failed; inspect failure.txt and the saved diagnostics.');
  passed('real_window_exited_normally');
  captureMetadata=JSON.parse(await readFile(join(captures,'live-captures.json'),'utf8'));
  assert.equal(captureMetadata.schema,2);assert.equal(captureMetadata.pid,child.pid);
  assert.equal(captureMetadata.hardware,true);assert.equal(captureMetadata.contract,'workspace.list');
  assert.equal(captureMetadata.credential_removed,true);assert(Number.isFinite(captureMetadata.stop_ms)&&captureMetadata.stop_ms>=0&&captureMetadata.stop_ms<2000);
  assert.equal(captureMetadata.startup_resume_harness_acknowledged,true);assert.equal(startupResume?.ok,true);
  passed('hardware_winhttp_credential_lifecycle_and_stop');
  passed('normal_startup_reuses_saved_WinCred_without_secret_input');
  phases.assertComplete();assert.deepEqual(captureMetadata.phases.map(x=>x.phase),visualPhases.map(x=>x.name));
  for(const phase of captureMetadata.phases)assert(phase.revision>phase.previous_revision);
  passed('server_owned_grants_0_1_n_scope_change_denial_recovery');
  const expected=expectedVisualCaptures();
  assert.deepEqual(captureMetadata.captures.map(x=>x.file),expected.map(x=>x.file));
  let previousFrame=0;
  for(const [index,capture] of captureMetadata.captures.entries()) {
    assert(capture.frame>previousFrame);previousFrame=capture.frame;
    const wanted=expected[index];
    for(const key of ['phase','status','connected','scale','viewport','scroll'])assert.equal(capture[key],wanted[key],capture.file+' '+key);
    assert.deepEqual(capture.ids,wanted.ids,capture.file+' source scope');assert.equal(capture.rows,wanted.ids.length);
    assert.equal(capture.authorized,wanted.connected);assert.equal(capture.hardware,true);assert.equal(capture.presented,true);
    if(wanted.scale!==null){
      assert.equal(capture.dpi,96*wanted.scale/100);assert.equal(capture.scale_method,'explicit_renderer_dpi_on_real_hwnd');
      const state=captureMetadata.phases.find(x=>x.phase===capture.phase);assert(capture.revision>=state.revision);
      if(capture.scroll==='top'){
        assert(capture.actions.some(x=>x.id==='live-disconnect'&&x.enabled));
        assert.equal(capture.actions.some(x=>x.id==='live-connect'),false);
        assert.equal(capture.actions.some(x=>x.id==='live-credential'&&x.enabled),capture.status==='denied');
      }
    }else assert.equal(capture.scale_method,'per_monitor_v2_os_dpi');
    const bytes=await readFile(join(captures,capture.file));
    assert(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));
    assert.equal(bytes.readUInt32BE(16),capture.width);assert.equal(bytes.readUInt32BE(20),capture.height);
    files.push({file:capture.file,sha256:hash(bytes),bytes:bytes.length,...capture});
  }
  passed('fifty_five_fresh_hardware_frames_and_no_demo_rows');
  assert.equal(expected.length,55);assert.equal(captureMetadata.stop_action,'shared_surface_enter_on_live_disconnect');
  passed('one_personal_stop_action_hides_rows');
  const endpoint=lab.endpoint;await lab.close();
  const database=new DatabaseSync(lab.database,{readOnly:true});
  try {
    assert.equal(database.prepare('SELECT revision FROM control_state').get().revision,0);
    for(const table of ['operations','outbox','delivery_receipts'])assert.equal(database.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
  }finally{database.close();}
  passed('actual_upstream_database_unchanged');
  const audit=(await readFile(lab.auditPath,'utf8')).trim().split('\n').map(JSON.parse);
  assert(audit.length>0&&audit.every((entry,index)=>entry.sequence===index+1&&entry.operation==='workspace.list'&&
    ((entry.status==='allowed'&&[0,1,2].includes(entry.rows))||(entry.status==='denied'&&entry.rows===0))));
  for(const rows of [0,1,2])assert(audit.some(entry=>entry.status==='allowed'&&entry.rows===rows));
  assert(audit.some(entry=>entry.status==='denied'));
  assert(!JSON.stringify(audit).includes(bearer));
  await writeFile(join(captures,'read-audit.jsonl'),audit.map(x=>JSON.stringify(x)).join('\n')+'\n',{flag:'wx'});
  await writeFile(join(captures,'authority-phases.json'),JSON.stringify(phases.history,null,2)+'\n',{flag:'wx'});
  passed('durable_secret_free_read_audit');
  await assert.rejects(fetch(endpoint,{signal:AbortSignal.timeout(1000)}));passed('listener_closed');
  files.unshift({file:'EmergMeshCompanion.exe',sha256:applicationHash});
}catch(error){failure=String(error.message).replaceAll(bearer,'[redacted]');}
finally {
  clearTimeout(timer);
  phaseServiceStopped=true;if(phaseService)await phaseService;
  if(resumeChild&&!resumeExited){await closeResume();await resumeExit;}clearTimeout(resumeForceTimer);
  if(child&&!exited){await gracefulClose();await new Promise(resolve=>child.once('close',()=>{exited=true;resolve();}));clearTimeout(forceTimer);}
  clearTimeout(forceTimer);
  if(lab)await lab.close();
  await writeFile(report+'.stdout.log',stdout.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  await writeFile(report+'.stderr.log',stderr.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  await writeFile(report+'.resume-stdout.log',resumeStdout.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  await writeFile(report+'.resume-stderr.log',resumeStderr.replaceAll(bearer,'[redacted]'),{flag:'wx'});
  // Retain a failed profile for exact credential cleanup if Windows did not run
  // the app's RAII shutdown. Normal success removes all disposable state.
  await rm(credentialPath,{force:true});
  if(!child || captureMetadata?.credential_removed===true){await rm(temporary,{recursive:true,force:true});temporaryRemoved=true;}
}
const result={ok:failure===null,node:process.version,platform:process.platform,isolatedLab:true,
  upstream:'5f9598e788a25cc24ee69f9c431159de57c936ad',elapsedMs:Date.now()-started,
  timedOut,forced,checks,assertions:checks.length,captureMetadata,files,failure,
  authorityPhases:phases.history,
  startupResume,
  pendingAcceptance:['normal_startup_source_UI_capture','token_dialog_cancel_and_replace','physical_keyboard_pointer_acceptance'],
  cleanup:{processExited:exited,temporaryRemoved,credentialRemoved:captureMetadata?.credential_removed===true,
    normalProcessStarted:!!resumeChild,normalProcessExited:resumeExited,normalProcessForced:resumeForced,
    ...(!temporaryRemoved?{retainedPrivateProfile:profile}:{})}};
await writeFile(report,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify(result,null,2));if(failure)process.exitCode=1;
