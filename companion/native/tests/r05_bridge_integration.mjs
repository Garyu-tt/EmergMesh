import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {spawnSync,spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createR05Lab} from '../labs/r05-readonly-bridge.mjs';

const [upstreamRoot, nativeDecoder, nativeHttp] = process.argv.slice(2);
if (!upstreamRoot) throw Error('Usage: node r05_bridge_integration.mjs EXACT_UPSTREAM_CHECKOUT [EmergMeshLiveTests]');
const temporary = await mkdtemp(join(tmpdir(),'em-r05-060-'));
const credentialPath = join(temporary,'credential.json');
const bearer = randomBytes(32).toString('hex');
const credential = {schema:1,isolatedLab:true,revoked:false,bearer,expiresAt:Date.now()+60000,
  principal:{id:'lab-reader',tenant:'lab-tenant-a',grants:[
    {kind:'workspace.get',workspaceId:'lab-workspace-a'},
    {kind:'workspace.get',workspaceId:'lab-workspace-b'},
    {kind:'workspace.get',workspaceId:'lab-foreign'}]}};
await writeFile(credentialPath,JSON.stringify(credential),{mode:0o600});
let lab; const checks = [];
function passed(name){checks.push(name);}
async function request(payload={version:1,kind:'workspace.list'},token=bearer,path='/r05') {
  const response = await fetch(lab.endpoint.replace('/r05',path), {method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+token},body:JSON.stringify(payload),signal:AbortSignal.timeout(3000)});
  return {status:response.status,body:await response.json()};
}
try {
  lab = await createR05Lab({upstreamRoot:resolve(upstreamRoot),runtimeParent:temporary,credentialPath});
  let result = await request();
  assert.equal(result.status,200); assert.deepEqual(result.body,{ok:true,workspaces:[
    {workspaceId:'lab-workspace-a',epoch:7,active:true},
    {workspaceId:'lab-workspace-b',epoch:3,active:false}]}); passed('exact_upstream_scoped_list');
  assert(!JSON.stringify(result.body).includes('tenant')); passed('no_tenant_or_identity_leak');
  if (nativeDecoder) {
    const source=join(temporary,'list.json'); await writeFile(source,JSON.stringify(result.body));
    const decoded=spawnSync(resolve(nativeDecoder),['--decode',source],{encoding:'utf8'});
    assert.equal(decoded.status,0,decoded.stderr); assert.deepEqual(JSON.parse(decoded.stdout),{ok:true,rows:2,error:''}); passed('actual_native_decoder');
  }
  result = await request(undefined,randomBytes(32).toString('hex'));
  assert.deepEqual(result,{status:403,body:{ok:false,reason:'denied'}}); passed('bad_credential_denied');
  result = await request({version:1,kind:'workspace.freeze',workspaceId:'lab-workspace-a',requestId:'blocked',expectedEpoch:7});
  assert.equal(result.status,400); passed('mutation_not_dispatched');
  result = await request({version:1,kind:'workspace.list',tenant:'lab-tenant-b'});
  assert.equal(result.status,400); passed('caller_cannot_select_tenant');
  credential.principal.grants = [{kind:'workspace.get',workspaceId:'lab-workspace-b'}];
  await writeFile(credentialPath,JSON.stringify(credential)); result = await request();
  assert.deepEqual(result.body,{ok:true,workspaces:[{workspaceId:'lab-workspace-b',epoch:3,active:false}]}); passed('scope_revalidated_every_request');
  credential.revoked=true; await writeFile(credentialPath,JSON.stringify(credential)); result=await request();
  assert.equal(result.status,403); passed('revocation_no_cached_grants');
  credential.revoked=false;credential.expiresAt=Date.now()-1;await writeFile(credentialPath,JSON.stringify(credential)); result=await request();
  assert.equal(result.status,403); passed('expired_credentials_denied');
  credential.expiresAt=Date.now()+60000;credential.principal.grants=[];await writeFile(credentialPath,JSON.stringify(credential)); result=await request();
  assert.deepEqual(result.body,{ok:true,workspaces:[]}); passed('empty_assignment_is_not_demo');
  await writeFile(credentialPath,'{'); result=await request();assert.equal(result.status,403);passed('malformed_verifier_config_denied');
  credential.principal.grants=[{kind:'workspace.get',workspaceId:'lab-workspace-a'}];await writeFile(credentialPath,JSON.stringify(credential));
  result=await request();assert.equal(result.status,200);passed('fresh_authority_recovery');
  if (nativeHttp) {
    credential.principal.grants=[{kind:'workspace.get',workspaceId:'lab-workspace-a'},{kind:'workspace.get',workspaceId:'lab-workspace-b'}];
    await writeFile(credentialPath,JSON.stringify(credential));
    const child=spawn(resolve(nativeHttp),['--endpoint',lab.endpoint],{env:{...process.env,EM_R05_TEST_TOKEN:bearer},stdio:['ignore','pipe','pipe']});
    let output='',errors='',pending=Promise.resolve();
    const phases=[];const timer=setTimeout(()=>child.kill(),20000);
    child.stdout.on('data',data=>{
      output+=data.toString();let split;
      while((split=output.indexOf('\n'))>=0){
        const line=output.slice(0,split);output=output.slice(split+1);
        pending=pending.then(async()=>{
          const value=JSON.parse(line);
          if(value.phase){phases.push(value.phase);
            if(value.phase==='connected'){credential.principal.grants=[];await writeFile(credentialPath,JSON.stringify(credential));}
            if(value.phase==='empty'){credential.principal.grants=[{kind:'workspace.get',workspaceId:'lab-workspace-b'}];await writeFile(credentialPath,JSON.stringify(credential));}
            if(value.phase==='single'){credential.principal.grants=[{kind:'workspace.get',workspaceId:'lab-workspace-a'},{kind:'workspace.get',workspaceId:'lab-workspace-b'}];await writeFile(credentialPath,JSON.stringify(credential));}
            if(value.phase==='multiple'){credential.revoked=true;await writeFile(credentialPath,JSON.stringify(credential));}
            if(value.phase==='revoked'){credential.revoked=false;await writeFile(credentialPath,JSON.stringify(credential));}
          }else{assert.equal(value.ok,true);assert.equal(value.realWinHTTP,true);assert.equal(value.revocationTested,true);}
        });
      }
    });
    child.stderr.on('data',data=>{errors+=data.toString();});
    const status=await new Promise((accept,reject)=>{child.once('error',reject);child.once('exit',accept);});
    clearTimeout(timer);await pending;
    assert.equal(status,0,errors);assert.deepEqual(phases,['connected','empty','single','multiple','revoked','recovered']);passed('actual_windows_winhttp_personal_0_1_n_revocation_recovery_stop');
  }
  const endpoint=lab.endpoint; await lab.close();
  const db=new DatabaseSync(lab.database,{readOnly:true});
  assert.equal(db.prepare('SELECT revision FROM control_state').get().revision,0);
  for (const table of ['operations','outbox','delivery_receipts']) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
  db.close();passed('reads_and_refused_writes_leave_store_unchanged');
  const journal=(await readFile(lab.auditPath,'utf8')).trim().split('\n').map(JSON.parse);
  assert(journal.some(x=>x.status==='allowed')&&journal.some(x=>x.status==='denied')&&journal.some(x=>x.status==='read_only_refusal'));
  assert(!JSON.stringify(journal).includes(bearer)); assert(journal.every((x,i)=>x.sequence===i+1));passed('durable_bounded_secret_free_audit');
  await assert.rejects(fetch(endpoint,{signal:AbortSignal.timeout(1000)}));passed('stop_closes_listener');
  console.log(JSON.stringify({ok:true,node:process.version,upstream:'5f9598e788a25cc24ee69f9c431159de57c936ad',isolatedLab:true,checks,assertions:checks.length,nativeDecoder:!!nativeDecoder,nativeWinHTTP:!!nativeHttp},null,2));
} finally { if(lab)await lab.close();await rm(temporary,{recursive:true,force:true}); }
