// SPDX-License-Identifier: GPL-2.0-only
// Portable qualification of the visual harness's authority-side handshake.
// It uses the actual pinned gateway, but does not claim Windows UI coverage.
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createR05Lab,longVisualWorkspaceId} from '../labs/r05-readonly-bridge.mjs';
import {createVisualPhaseController,expectedVisualCaptures,phaseStem,visualPhases} from './r05_visual_phases.mjs';

const [upstreamRoot]=process.argv.slice(2);
if(!upstreamRoot||process.argv.length!==3)throw Error('Usage: node r05_visual_phases_tests.mjs PINNED_R05_SOURCE');
const temporary=await mkdtemp(join(tmpdir(),'em-r05-visual-phase-test-'));
const credentialPath=join(temporary,'credential.json'),directory=join(temporary,'phases');
const bearer=randomBytes(32).toString('hex');
const credential={schema:1,isolatedLab:true,revoked:false,bearer,expiresAt:Date.now()+60000,
  principal:{id:'lab-reader',tenant:'lab-tenant-a',grants:[{kind:'workspace.get',workspaceId:'lab-workspace-a'}]}};
const checks=[];let lab;
try {
  await mkdir(directory);await writeFile(credentialPath,JSON.stringify(credential),{flag:'wx',mode:0o600});
  const phases=await createVisualPhaseController({directory,credentialPath,credential});
  lab=await createR05Lab({upstreamRoot:resolve(upstreamRoot),runtimeParent:temporary,credentialPath,includeLongVisualWorkspace:true});
  assert.equal(await phases.tick(),false);checks.push('missing_request_does_not_change_authority');
  for(const [index,phase] of visualPhases.entries()) {
    const stem=phaseStem(index,phase);
    await writeFile(join(directory,stem+'.request'),phase.name+'\n',{flag:'wx'});
    assert.equal(await phases.tick(),true);assert.equal(await readFile(join(directory,stem+'.ack'),'utf8'),phase.name+'\n');
    const response=await fetch(lab.endpoint,{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+bearer},
      body:'{"version":1,"kind":"workspace.list"}',signal:AbortSignal.timeout(3000)});
    const result=await response.json();
    assert.equal(response.status,phase.revoked?403:200);
    if(phase.revoked)assert.deepEqual(result,{ok:false,reason:'denied'});
    else {
      assert.equal(result.ok,true);assert.deepEqual(result.workspaces.map(x=>x.workspaceId),phase.ids);
      if(phase.name==='single-long')assert.deepEqual(result.workspaces,[{workspaceId:longVisualWorkspaceId,epoch:11,active:false}]);
    }
    checks.push('real_gateway_'+phase.name);
  }
  phases.assertComplete();assert.equal(await phases.tick(),false);assert.equal(phases.history.length,6);
  assert.equal(JSON.stringify(phases.history).includes(bearer),false);checks.push('phase_receipt_excludes_secret');
  const expected=expectedVisualCaptures();assert.equal(expected.length,55);assert.equal(new Set(expected.map(x=>x.file)).size,55);
  assert.equal(longVisualWorkspaceId.length,96);checks.push('capture_matrix_covers_three_cardinalities_long_id_and_five_scales');

  for(const kind of ['out-of-order','injected-grants','oversize']) {
    const invalid=join(temporary,kind);await mkdir(invalid);
    const invalidController=await createVisualPhaseController({directory:invalid,credentialPath,credential});
    const before=await readFile(credentialPath,'utf8');
    if(kind==='out-of-order')await writeFile(join(invalid,phaseStem(1,visualPhases[1])+'.request'),'single-long\n');
    else await writeFile(join(invalid,phaseStem(0,visualPhases[0])+'.request'),kind==='oversize'?'x'.repeat(65):'{"grants":["foreign"]}\n');
    await assert.rejects(invalidController.tick());assert.equal(await readFile(credentialPath,'utf8'),before);
    checks.push('refuse_'+kind+'_without_authority_change');
  }
  // An existing acknowledgement or staging file is an invalid QA run.
  // Reject before changing the persisted or in-memory authority.
  for(const kind of ['ack','ack.pending','credential-stage']) {
    const conflict=join(temporary,'conflict-'+kind);await mkdir(conflict);
    const isolatedPath=join(conflict,'credential.json');
    const original={...credential,revoked:false,principal:{...credential.principal,
      grants:[{kind:'workspace.get',workspaceId:'lab-workspace-a'}]}};
    await writeFile(isolatedPath,JSON.stringify(original),{flag:'wx',mode:0o600});
    const before=await readFile(isolatedPath,'utf8');
    const controller=await createVisualPhaseController({directory:conflict,credentialPath:isolatedPath,credential:original});
    const stem=phaseStem(0,visualPhases[0]);
    await writeFile(join(conflict,stem+'.request'),'empty\n',{flag:'wx'});
    const blocker=kind==='credential-stage'?isolatedPath+'.phase-0':join(conflict,stem+'.'+kind);
    await writeFile(blocker,'conflict\n',{flag:'wx'});
    await assert.rejects(controller.tick());
    assert.equal(await readFile(isolatedPath,'utf8'),before);
    assert.equal(JSON.stringify(original),before);
    assert.equal(controller.history.length,0);
    assert.equal(await readFile(blocker,'utf8'),'conflict\n');
    checks.push('refuse_'+kind+'_before_authority_change');
  }
  await lab.close();const database=new DatabaseSync(lab.database,{readOnly:true});
  try {
    assert.equal(database.prepare('SELECT revision FROM control_state').get().revision,0);
    for(const table of ['operations','outbox','delivery_receipts'])assert.equal(database.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
  }finally{database.close();}
  checks.push('all_visual_phases_leave_upstream_store_unchanged');
  const audit=(await readFile(lab.auditPath,'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(audit.length,6);assert.deepEqual(audit.map(x=>[x.status,x.rows]),visualPhases.map(x=>[x.revoked?'denied':'allowed',x.ids.length]));
  assert(!JSON.stringify(audit).includes(bearer));checks.push('actual_gateway_audit_matches_all_six_phases');
  console.log(JSON.stringify({ok:true,node:process.version,platform:process.platform,
    upstream:'5f9598e788a25cc24ee69f9c431159de57c936ad',isolatedLab:true,windowsUiTested:false,checks,assertions:checks.length},null,2));
}finally{if(lab)await lab.close();await rm(temporary,{recursive:true,force:true});}
