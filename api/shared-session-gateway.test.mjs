import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openSharedSessionGateway} from './shared-session-gateway.mjs';
import {openWorkspaceGateway} from './workspace-gateway.mjs';
import {INPUT_SOURCES,MAX_INPUT_BYTES} from '../core/shared-input-fence.mjs';
import {SESSION_LIMITS,validateSharedSessionState} from '../core/shared-session.mjs';

const denied = {ok:false,reason:'denied'}, invalid = {ok:false,reason:'invalid_request'}, conflict = {ok:false,reason:'conflict'};
const binding = Object.freeze({sessionId:'desk-a',tenant:'red',targetId:'existing-desktop-a',ownerId:'owner'});
const get = (sessionId = binding.sessionId) => ({version:1,kind:'session.get',sessionId});
const makeEnvelope = (incarnationId,authorityRevision,sequence = 1,source = 'keyboard') =>
  ({version:1,sessionId:binding.sessionId,incarnationId,authorityRevision,sequence,source});

function fixture(t,{register = true} = {}) {
  const dir = mkdtempSync(join(tmpdir(),'emergmesh-shared-')), path = join(dir,'control.sqlite3');
  const contexts = {}, identities = new Map(), grants = new Map(), releases = [], deliveries = [], failures = [];
  const controls = {time:100_000,release:true,deliver:true,audit:true,verify:null,authorize:null,clock:null};
  const key = who => [who.id,who.tenant,who.connectionId].join(':');
  function actor(id,permissions = ['observe','control'],tenant = 'red',connectionId = id+'-connection') {
    const context = Object.freeze({fixture:id,connectionId}), who = {id,tenant,connectionId};
    identities.set(context,who);
    grants.set(key(who),{expiresAt:controls.time+60_000,permissions});
    contexts[id] = context;
    return context;
  }
  actor('owner',['observe','control','consent']); actor('bob'); actor('carol'); actor('viewer',['observe']);
  actor('foreign',['observe','control','consent'],'blue');
  const config = {
    initial:{workspaces:{workspaceA:{tenant:'red',active:true,epoch:3}}},
    verifyPrincipal:context => controls.verify ? controls.verify(context) : identities.get(context),
    readAuthorization:who => controls.authorize ? controls.authorize(who) : grants.get(key(who)),
    clock:() => controls.clock ? controls.clock() : controls.time,
    releaseHeld:meta => { releases.push({...meta}); return typeof controls.release === 'function' ? controls.release(meta) : controls.release; },
    deliverInput:(meta,payload) => { deliveries.push({meta:{...meta},payload:Buffer.from(payload)});
      return typeof controls.deliver === 'function' ? controls.deliver(meta,payload) : controls.deliver; },
    reportFailure:meta => { failures.push({...meta}); return typeof controls.audit === 'function' ? controls.audit(meta) : controls.audit; }
  };
  const instances = new Set();
  function open() {const api = openSharedSessionGateway(path,config); instances.add(api); return api;}
  function close(api) {api.close(); instances.delete(api);}
  function read(fn) {const db = new DatabaseSync(path,{readOnly:true}); try {return fn(db);} finally {db.close();}}
  const raw = () => read(db => {
    const row = db.prepare('SELECT revision,payload FROM control_state WHERE id=1').get();
    return {revision:row.revision,state:JSON.parse(row.payload),operations:db.prepare('SELECT * FROM operations ORDER BY revision').all(),
      outbox:db.prepare('SELECT * FROM outbox ORDER BY revision').all()};
  });
  const state = (id = binding.sessionId) => raw().state.sharedSessionsV1?.sessions.find(s => s.sessionId === id);
  let serial = 0;
  const command = (kind,extra = {}) => ({version:1,kind,sessionId:binding.sessionId,requestId:'command-'+(++serial),
    incarnationId:state()?.incarnationId,expectedRevision:state()?.revision ?? 0,...extra});
  const api = open();
  t.after(() => {for (const instance of instances) instance.close(); rmSync(dir,{recursive:true,force:true});});
  if (register) assert.equal(api.registerLocal(binding).ok,true);
  const handle = (actor,kind,extra) => api.handle(contexts[actor],command(kind,extra));
  async function joinActors(...actors) {for (const actor of actors) assert.equal((await handle(actor,'session.join')).ok,true);}
  async function control(actor = 'bob') {
    for (const id of ['owner',actor]) if (!state().members.some(m => m.id === id)) await joinActors(id);
    const request = command('session.request-control');
    assert.equal((await api.handle(contexts[actor],request)).ok,true);
    const consent = command('session.consent',{participantId:actor,controlRequestId:request.requestId});
    const result = await api.handle(contexts.owner,consent);
    assert.equal(result.ok,true);
    return {request,consent,result,generation:state().authorityRevision};
  }
  return {api,path,config,controls,contexts,identities,grants,key,actor,open,close,raw,state,command,handle,joinActors,control,envelope:(...args) => makeEnvelope(state()?.incarnationId,...args),
    releases,deliveries,failures};
}

test('host registration binds an existing desktop; public requests cannot manufacture one or claim local privilege',async t => {
  assert.throws(() => openSharedSessionGateway(':memory:'),/trusted_shared_session_host_required/);
  const f = fixture(t,{register:false});
  assert.deepEqual(await f.api.handle(f.contexts.owner,get()),denied);
  for (const kind of ['session.host-register','session.host-stop','session.host-lost','session.host-invalidate'])
    assert.deepEqual(await f.api.handle(f.contexts.owner,{version:1,kind,sessionId:binding.sessionId}),invalid);
  assert.deepEqual(await f.api.handle(f.contexts.owner,{...get(),host:true}),invalid);
  assert.equal(f.raw().revision,0);
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.equal(f.state().controller.kind,'local');
  for (const key of ['tenant','targetId','ownerId'])
    assert.deepEqual(f.api.registerLocal({...binding,[key]:'different'}),conflict);
  assert.equal(f.raw().revision,1);
  assert.deepEqual(f.raw().state.workspaces,f.config.initial.workspaces);
});

test('read projections and media admission are scoped; cross-tenant or unauthenticated callers learn no inventory',async t => {
  const f = fixture(t);
  for (const context of [f.contexts.foreign,{},null]) assert.deepEqual(await f.api.handle(context,get()),denied);
  for (const id of ['missing','constructor','desk-b']) assert.deepEqual(await f.api.handle(f.contexts.owner,get(id)),denied);
  const before = f.raw();
  const result = await f.api.handle(f.contexts.viewer,get());
  assert.equal(result.ok,true);
  assert.deepEqual(Object.keys(result.session).sort(),['authorityRevision','controller','incarnationId','ownerId','participants','requests','revision','sessionId','targetId']);
  assert.equal(JSON.stringify(result).includes('connectionId'),false);
  assert.equal(JSON.stringify(result).includes('tenant'),false);
  assert.deepEqual(await f.api.authorizeMedia(f.contexts.viewer,{version:1,sessionId:binding.sessionId}),denied);
  assert.deepEqual(f.raw(),before);
  await f.joinActors('viewer','bob');
  assert.equal((await f.api.authorizeMedia(f.contexts.viewer,{version:1,sessionId:binding.sessionId})).ok,true);
  assert.equal((await f.api.authorizeMedia(f.contexts.bob,{version:1,sessionId:binding.sessionId})).ok,true);
  assert.equal(f.state().controller.kind,'local');
  assert.equal(f.deliveries.length,0);
});

for (const action of ['close','stopLocal'])
test('media admission cannot outlive a reentrant '+action+' from the policy callback',async t => {
  const f = fixture(t);
  await f.joinActors('viewer');
  assert.equal((await f.api.authorizeMedia(f.contexts.viewer,{version:1,sessionId:binding.sessionId})).ok,true);
  let interrupted = false;
  f.controls.authorize = who => {
    if (!interrupted) {
      interrupted = true;
      const result = action === 'close' ? f.api.close() : f.api.stopLocal(binding.sessionId);
      assert.equal(result.heldInputReleased,true);
    }
    return f.grants.get(f.key(who));
  };
  assert.deepEqual(await f.api.authorizeMedia(f.contexts.viewer,{version:1,sessionId:binding.sessionId}),
    {ok:false,reason:'unavailable'});
  assert.equal(interrupted,true);
  assert.equal((await f.api.authorizeMedia(f.contexts.viewer,{version:1,sessionId:binding.sessionId})).ok,false);
  assert.equal(f.deliveries.length,0);
});

for (const path of ['get','sweep'])
test('controller policy callback cannot report successful '+path+' after local stop',async t => {
  const f = fixture(t);
  await f.control();
  let controllerReads = 0, stopped = false;
  f.controls.authorize = who => {
    if (who.id === 'bob' && ++controllerReads === (path === 'get' ? 2 : 1)) {
      stopped = true;
      assert.equal(f.api.stopLocal(binding.sessionId).heldInputReleased,true);
    }
    return f.grants.get(f.key(who));
  };
  const result = path === 'get' ? await f.api.handle(f.contexts.owner,get()) : f.api.sweep();
  assert.equal(stopped,true);
  assert.equal(result.ok,false);
  assert.equal((await f.api.handle(f.contexts.owner,get())).ok,false);
  assert.equal(f.deliveries.length,0);
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.equal(f.state().controller.kind,'local');
});

test('clock-triggered local stop during sweep prevents subsequent controller policy calls',async t => {
  const f = fixture(t);
  await f.control();
  let stopped = false, policyReads = 0;
  f.controls.clock = () => {
    if (!stopped) {
      stopped = true;
      assert.equal(f.api.stopLocal(binding.sessionId).heldInputReleased,true);
    }
    return f.controls.time;
  };
  f.controls.authorize = who => {
    ++policyReads;
    return f.grants.get(f.key(who));
  };
  assert.deepEqual(f.api.sweep(),{ok:false});
  assert.equal(stopped,true);
  assert.equal(policyReads,0);
  f.controls.clock = null;
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.equal(f.state().controller.kind,'local');
});

test('every join is observer-only for all input sources and permissions alone cannot take control',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob','viewer');
  const before = f.raw();
  for (const source of INPUT_SOURCES) for (const actor of ['owner','bob','viewer'])
    assert.deepEqual(await f.api.input(f.contexts[actor],f.envelope(f.state().authorityRevision,1,source),Buffer.from([1])),denied);
  assert.equal(f.deliveries.length,0);
  assert.deepEqual(f.raw(),before);
  assert.deepEqual(await f.handle('viewer','session.request-control'),denied);
  assert.deepEqual(await f.handle('bob','session.consent',{participantId:'bob',controlRequestId:'made-up'}),denied);
  assert.equal(f.state().controller.kind,'local');
});

test('explicit owner consent admits exactly one controller; a later handoff demotes the previous controller',async t => {
  const f = fixture(t);
  const first = await f.control('bob');
  for (const [index,source] of INPUT_SOURCES.entries())
    assert.equal((await f.api.input(f.contexts.bob,f.envelope(first.generation,index+1,source),Buffer.from([index]))).ok,true);
  const second = await f.control('carol');
  assert.ok(second.generation > first.generation);
  assert.equal(second.result.session.participants.find(p => p.id === 'bob').role,'observer');
  assert.equal(second.result.session.participants.filter(p => p.role === 'controller').length,1);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(first.generation,20),Buffer.from([1])),denied);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(second.generation,20),Buffer.from([1])),denied);
  assert.equal((await f.api.input(f.contexts.carol,f.envelope(second.generation),Buffer.from([2]))).ok,true);
  assert.ok(f.releases.some(x => x.reason === 'authority_change' && x.authorityRevision === second.generation));
});

test('competing consent on one session revision has one winner and no duplicated journal or outbox',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob','carol');
  const requests = {};
  for (const actor of ['bob','carol']) {
    requests[actor] = f.command('session.request-control');
    assert.equal((await f.api.handle(f.contexts[actor],requests[actor])).ok,true);
  }
  const before = f.raw();
  const results = await Promise.all(['bob','carol'].map(participantId => f.api.handle(f.contexts.owner,
    f.command('session.consent',{participantId,controlRequestId:requests[participantId].requestId}))));
  assert.equal(results.filter(r => r.ok).length,1);
  assert.deepEqual(results.find(r => !r.ok),conflict);
  assert.equal(f.raw().revision,before.revision+1);
  assert.equal(f.raw().operations.length,before.operations.length+1);
  assert.equal(f.raw().outbox.length,before.outbox.length+1);
  assert.equal(f.state().members.filter(m => m.id === f.state().controller.participantId).length,1);
});

test('independent processes race consent through the real SQLite transaction and commit exactly one authority',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob','carol');
  const requests = {};
  for (const id of ['bob','carol']) {
    requests[id] = f.command('session.request-control');
    assert.equal((await f.api.handle(f.contexts[id],requests[id])).ok,true);
  }
  const before = f.raw(), owner = f.identities.get(f.contexts.owner);
  const program = `
    import {ControlStore} from './core/store.mjs';
    import {sharedSessionAuthorize,sharedSessionTransition} from './core/shared-session.mjs';
    const {path,principal,command} = JSON.parse(process.argv[1]);
    const store = new ControlStore(path,{authorize:sharedSessionAuthorize,transition:sharedSessionTransition});
    process.stdout.write('ready\\n');
    process.stdin.once('data',() => {
      try { process.stdout.write(JSON.stringify(store.execute(principal,command))+'\\n'); }
      finally { store.close(); process.stdin.pause(); }
    });
  `;
  const children = ['bob','carol'].map(id => {
    const target = f.identities.get(f.contexts[id]);
    const principal = {...owner,now:f.controls.time,...f.grants.get(f.key(owner)),
      targetAuthorization:{...target,now:f.controls.time,...f.grants.get(f.key(target))}};
    const command = {id:'race-'+id,kind:'session.consent',expectedRevision:before.revision,
      args:{sessionId:binding.sessionId,incarnationId:f.state().incarnationId,connectionId:owner.connectionId,expectedSessionRevision:f.state().revision,
        participantId:id,controlRequestId:requests[id].requestId}};
    const child = spawn(process.execPath,['--input-type=module','-e',program,JSON.stringify({path:f.path,principal,command})],
      {cwd:fileURLToPath(new URL('../',import.meta.url)),timeout:10_000,windowsHide:true});
    t.after(() => {if (child.exitCode === null) child.kill('SIGKILL');});
    let output = '',error = '',markReady,rejectReady;
    const ready = new Promise((resolve,reject) => {markReady = resolve; rejectReady = reject;});
    const result = new Promise((resolve,reject) => {
      child.stdout.on('data',bytes => {output += bytes; if (output.startsWith('ready\n')) markReady();});
      child.stderr.on('data',bytes => {error += bytes;});
      child.once('error',e => {rejectReady(e); reject(e);});
      child.once('close',(code,signal) => {
        if (code !== 0) {const e = Error(error || signal || String(code)); rejectReady(e); reject(e); return;}
        try {resolve(JSON.parse(output.slice('ready\n'.length).trim()));} catch (e) {rejectReady(e); reject(e);}
      });
    });
    return {child,ready,result};
  });
  await Promise.all(children.map(c => c.ready));
  for (const c of children) c.child.stdin.end('go\n');
  const results = await Promise.all(children.map(c => c.result));
  assert.equal(results.filter(r => r.ok).length,1);
  assert.equal(results.find(r => !r.ok).reason,'revision_conflict');
  const after = f.raw();
  assert.equal(after.revision,before.revision+1);
  assert.equal(after.operations.length,after.revision);
  assert.equal(after.outbox.length,after.revision);
  assert.equal(f.state().authorityRevision,before.state.sharedSessionsV1.sessions[0].authorityRevision+1);
  assert.ok(['bob','carol'].includes(f.state().controller.participantId));
});

test('consent requires a pending exact request and freshly authorized target connection',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob');
  const request = f.command('session.request-control');
  assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
  const before = f.raw();
  assert.deepEqual(await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:'different'}),conflict);
  f.grants.get(f.key(f.identities.get(f.contexts.bob))).permissions = ['observe'];
  assert.deepEqual(await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:request.requestId}),conflict);
  assert.deepEqual(f.raw(),before);
  f.grants.get(f.key(f.identities.get(f.contexts.bob))).permissions = ['observe','control'];
  f.controls.time += SESSION_LIMITS.requestMs;
  // Refresh owner only. The target's expired identity cannot satisfy old consent.
  f.grants.get(f.key(f.identities.get(f.contexts.owner))).expiresAt = f.controls.time+60_000;
  assert.deepEqual(await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:request.requestId}),conflict);
  assert.equal(f.state().controller.kind,'local');
});

test('retries return current authority without reapplying old consent; current authorization precedes replay',async t => {
  const f = fixture(t), grant = await f.control();
  const before = f.raw();
  const replay = await f.api.handle(f.contexts.owner,grant.consent);
  assert.equal(replay.ok,true); assert.equal(replay.replayed,true);
  assert.deepEqual(f.raw(),before);
  assert.equal((await f.handle('bob','session.release')).ok,true);
  const released = f.raw();
  const staleReplay = await f.api.handle(f.contexts.owner,grant.consent);
  assert.equal(staleReplay.ok,true); assert.equal(staleReplay.replayed,true);
  assert.equal(staleReplay.session.controller.kind,'local');
  assert.deepEqual(f.raw(),released);
  f.grants.get(f.key(f.identities.get(f.contexts.owner))).permissions = ['observe'];
  assert.deepEqual(await f.api.handle(f.contexts.owner,grant.consent),denied);
  assert.deepEqual(f.raw(),released);
});

test('stale revisions and changed reuse of request IDs do not mutate authority',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob');
  const request = f.command('session.request-control');
  assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
  const before = f.raw();
  assert.deepEqual(await f.api.handle(f.contexts.bob,{...request,expectedRevision:f.state().revision}),conflict);
  assert.deepEqual(await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:request.requestId,expectedRevision:0}),conflict);
  assert.deepEqual(f.raw(),before);
});

test('input binds actor, connection, generation, source and strictly increasing sequence without persisting payloads',async t => {
  const f = fixture(t), {generation} = await f.control();
  const before = f.raw(), bytes = Buffer.from('fixture-input-sensitive-value');
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,2),bytes)).ok,true);
  for (const packet of [f.envelope(generation,2),f.envelope(generation,1),f.envelope(generation-1,3),f.envelope(generation+1,3)])
    assert.deepEqual(await f.api.input(f.contexts.bob,packet,bytes),denied);
  await f.joinActors('carol');
  assert.deepEqual(await f.api.input(f.contexts.carol,f.envelope(generation,3),bytes),denied);
  const writes = f.raw();
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,3),bytes)).ok,true);
  assert.equal(f.deliveries.length,2);
  assert.deepEqual(f.raw(),writes);
  assert.equal(JSON.stringify(f.raw()).includes(bytes.toString()),false);
  assert.equal(before.operations.length+1,writes.operations.length);
});

test('heartbeat extends a current lease, is capped by token expiry and cannot revive an expired generation',async t => {
  const f = fixture(t), {generation} = await f.control();
  const firstUntil = f.state().controller.leaseUntil;
  f.controls.time += 1000;
  const auth = f.grants.get(f.key(f.identities.get(f.contexts.bob)));
  auth.expiresAt = f.controls.time+2000;
  assert.equal((await f.handle('bob','session.heartbeat',{authorityRevision:generation})).ok,true);
  assert.equal(f.state().controller.leaseUntil,auth.expiresAt);
  assert.ok(f.state().controller.leaseUntil < firstUntil);
  const heartbeat = f.command('session.heartbeat',{authorityRevision:generation});
  f.controls.time = auth.expiresAt;
  assert.deepEqual(await f.api.handle(f.contexts.bob,heartbeat),denied);
  assert.equal(f.state().controller.kind,'local');
  assert.ok(f.state().authorityRevision > generation);
  assert.ok(f.releases.some(r => r.reason === 'lease_expired'));
  auth.expiresAt = f.controls.time+60_000;
  assert.deepEqual(await f.api.handle(f.contexts.bob,heartbeat),conflict);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1])),denied);
});

test('watchdog returns input to local on silent lease expiry or current policy loss',async t => {
  for (const cause of ['lease_expired','authorization_lost']) {
    const f = fixture(t), {generation} = await f.control();
    if (cause === 'lease_expired') f.controls.time = f.state().controller.leaseUntil;
    else f.grants.delete(f.key(f.identities.get(f.contexts.bob)));
    assert.equal(f.api.sweep().ok,true);
    assert.equal(f.state().controller.kind,'local');
    assert.ok(f.state().authorityRevision > generation);
    assert.ok(f.releases.some(r => r.reason === cause));
    assert.equal(f.raw().operations.at(-1).kind,'session.host-invalidate');
    assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1])),denied);
  }
});

test('a delayed policy read cannot admit input using a timestamp from before lease expiry',async t => {
  const f = fixture(t), {generation} = await f.control();
  let advanced = false;
  f.controls.authorize = who => {
    if (who.id === 'bob' && !advanced) {advanced = true; f.controls.time = f.state().controller.leaseUntil+1;}
    return f.grants.get(f.key(who));
  };
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]))).ok,false);
  assert.equal(f.deliveries.length,0);
  assert.equal(f.state().controller.kind,'local');
});

test('native release that outlives a new consent lease is reconciled locally and not acknowledged as a live grant',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob');
  const request = f.command('session.request-control');
  assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
  let delayed = false;
  f.controls.release = meta => {
    if (meta.reason === 'authority_change' && !delayed) {
      delayed = true;
      f.controls.time = f.state().controller.leaseUntil+1;
    }
    return true;
  };
  const result = await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:request.requestId});
  assert.deepEqual(result,{ok:false,reason:'unavailable'});
  assert.equal(f.state().controller.kind,'local');
  assert.equal(f.deliveries.length,0);
});

test('a late native input completion returns failure, releases held input and durably returns local authority',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.controls.deliver = meta => {f.controls.time = meta.validUntil; return true;};
  const result = await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]));
  assert.equal(result.ok,false); assert.equal(result.reason,'local_recovery_required');
  assert.equal(f.state().controller.kind,'local');
  assert.equal(f.deliveries.length,1); // Callback invocation is not proof of valid OS input.
  assert.ok(f.releases.some(r => r.reason === 'input_host_failure'));
});

test('policy reads that outlive the actor token cannot return a view or commit consent',async t => {
  for (const kind of ['session.get','session.consent']) {
    const f = fixture(t);
    await f.joinActors('owner','bob');
    const request = f.command('session.request-control');
    assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
    const command = kind === 'session.get' ? get() : f.command(kind,{participantId:'bob',controlRequestId:request.requestId});
    const before = f.raw();
    f.controls.authorize = who => {
      const grant = f.grants.get(f.key(who));
      if (who.id === 'owner') f.controls.time = grant.expiresAt+1;
      return grant;
    };
    assert.deepEqual(await f.api.handle(f.contexts.owner,command),denied);
    assert.deepEqual(f.raw(),before);
  }
});

for (const change of ['request-expiry','target-policy','owner-policy'])
test('authorization is refreshed inside SQLite after a delayed BEGIN: '+change,async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob');
  const request = f.command('session.request-control');
  assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
  const consent = f.command('session.consent',{participantId:'bob',controlRequestId:request.requestId});
  const before = f.raw(), original = DatabaseSync.prototype.exec;
  let advanced = false;
  const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    const result = original.call(this,sql);
    if (sql === 'BEGIN IMMEDIATE' && !advanced) {
      advanced = true;
      if (change === 'request-expiry') {
        f.controls.time = before.state.sharedSessionsV1.sessions[0].members.find(m => m.id === 'bob').request.expiresAt+1;
        for (const grant of f.grants.values()) grant.expiresAt = f.controls.time+60_000;
      } else f.grants.get(f.key(f.identities.get(f.contexts[change === 'owner-policy' ? 'owner' : 'bob']))).permissions = ['observe'];
    }
    return result;
  });
  try {
    const result = await f.api.handle(f.contexts.owner,consent);
    assert.equal(result.ok,false);
    assert.equal(result.reason,change === 'owner-policy' ? 'denied' : 'conflict');
  } finally {mock.mock.restore();}
  assert.equal(advanced,true);
  assert.deepEqual(f.raw(),before);
});

test('idempotent replay rechecks current policy after acquiring the SQLite transaction',async t => {
  const f = fixture(t), {consent} = await f.control();
  const before = f.raw(), original = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    const result = original.call(this,sql);
    if (sql === 'BEGIN IMMEDIATE') f.grants.get(f.key(f.identities.get(f.contexts.owner))).permissions = ['observe'];
    return result;
  });
  try {assert.deepEqual(await f.api.handle(f.contexts.owner,consent),denied);}
  finally {mock.mock.restore();}
  assert.deepEqual(f.raw(),before);
});

test('controller disconnect returns local control; observer disconnect does not disturb controller sequence',async t => {
  const f = fixture(t), {generation} = await f.control();
  await f.joinActors('viewer');
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,7),Buffer.from([1]))).ok,true);
  assert.deepEqual(f.api.connectionLost(binding.sessionId,f.identities.get(f.contexts.viewer).connectionId),{ok:true,changed:true});
  assert.equal(f.state().authorityRevision,generation);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation,7),Buffer.from([1])),denied);
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,8),Buffer.from([1]))).ok,true);
  assert.deepEqual(f.api.connectionLost(binding.sessionId,f.identities.get(f.contexts.bob).connectionId),{ok:true,changed:true});
  assert.equal(f.state().controller.kind,'local');
  assert.equal(f.state().members.some(m => m.id === 'bob'),false);
  assert.ok(f.releases.some(r => r.reason === 'connection_lost'));
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation,9),Buffer.from([1])),denied);
});

test('reconnect replaces the trusted connection as an observer and fences every old packet and command',async t => {
  const f = fixture(t), {generation,request} = await f.control();
  const old = f.contexts.bob;
  f.actor('bob',['observe','control'],'red','bob-new-connection');
  assert.equal((await f.handle('bob','session.join')).ok,true);
  assert.equal(f.state().controller.kind,'local');
  assert.deepEqual(await f.api.input(old,f.envelope(generation),Buffer.from([1])),denied);
  assert.deepEqual(await f.api.handle(old,request),denied);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(f.state().authorityRevision),Buffer.from([1])),denied);
  const next = await f.control();
  assert.ok(next.generation > generation);
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(next.generation),Buffer.from([1]))).ok,true);
});

test('owner revocation removes active authority and media admission, persists through recovery and needs explicit restoration',async t => {
  const f = fixture(t), {generation} = await f.control();
  assert.deepEqual(await f.handle('bob','session.revoke',{participantId:'owner'}),denied);
  assert.deepEqual(await f.handle('owner','session.revoke',{participantId:'owner'}),conflict);
  assert.equal((await f.handle('owner','session.revoke',{participantId:'bob'})).ok,true);
  assert.equal(f.state().controller.kind,'local');
  assert.deepEqual(f.state().revoked,['bob']);
  assert.deepEqual(await f.handle('bob','session.join'),denied);
  assert.deepEqual(await f.api.authorizeMedia(f.contexts.bob,{version:1,sessionId:binding.sessionId}),denied);
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1])),denied);
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.deepEqual(f.state().revoked,['bob']);
  await f.joinActors('owner');
  assert.equal((await f.handle('owner','session.restore',{participantId:'bob'})).ok,true);
  await f.joinActors('bob');
  assert.equal(f.state().controller.kind,'local');
});

test('owner and current controller can return control; unrelated authorized observers cannot',async t => {
  const f = fixture(t);
  await f.control(); await f.joinActors('carol');
  assert.deepEqual(await f.handle('carol','session.release'),conflict);
  assert.equal((await f.handle('owner','session.release')).ok,true);
  await f.control();
  assert.equal((await f.handle('bob','session.leave')).ok,true);
  assert.equal(f.state().controller.kind,'local');
  assert.equal(f.state().members.some(m => m.id === 'bob'),false);
});

test('local emergency stop operates without remote verifier or policy and releases held input before durable work',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.controls.verify = () => {throw Error('identity service unavailable');};
  f.controls.authorize = () => {throw Error('policy service unavailable');};
  const before = f.raw().revision;
  f.controls.release = meta => {if (meta.reason === 'local_stop') assert.equal(f.raw().revision,before); return true;};
  assert.deepEqual(f.api.stopLocal(binding.sessionId),{ok:true,localStop:true,heldInputReleased:true,durable:true});
  assert.equal(f.state().controller.kind,'local');
  assert.ok(f.state().authorityRevision > generation);
  assert.equal(f.raw().operations.at(-1).kind,'session.host-stop');
});

test('restart admits neither media nor input until local recovery clears members and advances generation',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.close(f.api); const api = f.open();
  assert.deepEqual(await api.handle(f.contexts.owner,get()),denied);
  assert.deepEqual(await api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1])),denied);
  assert.deepEqual(await api.authorizeMedia(f.contexts.bob,{version:1,sessionId:binding.sessionId}),denied);
  assert.equal(api.registerLocal(binding).ok,true);
  assert.equal(f.state().controller.kind,'local');
  assert.ok(f.state().authorityRevision > generation);
  assert.deepEqual(f.state().members,[]);
  assert.deepEqual(await api.input(f.contexts.bob,f.envelope(f.state().authorityRevision),Buffer.from([1])),denied);
});

test('restoring an old database cannot revive packets or commands when revisions and connection IDs repeat',async t => {
  const f = fixture(t), backup = join(f.path+'-backup');
  const db = new DatabaseSync(f.path);
  try {db.prepare('VACUUM INTO ?').run(backup);} finally {db.close();}
  await f.control('bob');
  const old = await f.control('carol'), oldPacket = f.envelope(old.generation,7);
  assert.equal((await f.api.input(f.contexts.carol,oldPacket,Buffer.from([1]))).ok,true);
  const oldCommand = f.command('session.heartbeat',{authorityRevision:old.generation});
  f.close(f.api);
  copyFileSync(backup,f.path);
  const recovered = f.open();
  assert.equal(recovered.registerLocal(binding).ok,true);
  assert.notEqual(f.state().incarnationId,oldPacket.incarnationId);
  for (const id of ['owner','carol'])
    assert.equal((await recovered.handle(f.contexts[id],f.command('session.join'))).ok,true);
  const request = f.command('session.request-control');
  assert.equal((await recovered.handle(f.contexts.carol,request)).ok,true);
  assert.equal((await recovered.handle(f.contexts.owner,f.command('session.consent',
    {participantId:'carol',controlRequestId:request.requestId}))).ok,true);
  // Numeric generation and trusted connection identity deliberately repeat.
  assert.equal(f.state().authorityRevision,old.generation);
  assert.equal(f.state().controller.connectionId,'carol-connection');
  const before = f.raw(), deliveries = f.deliveries.length;
  assert.deepEqual(await recovered.input(f.contexts.carol,oldPacket,Buffer.from([2])),denied);
  assert.deepEqual(await recovered.handle(f.contexts.carol,{...oldCommand,expectedRevision:f.state().revision}),denied);
  assert.deepEqual(f.raw(),before); assert.equal(f.deliveries.length,deliveries);
  assert.equal((await recovered.input(f.contexts.carol,f.envelope(old.generation,7),Buffer.from([3]))).ok,true);
});

test('clock rollback closes remote authority and requires explicit trusted recovery at a valid clock',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.controls.time--;
  assert.equal(f.api.sweep().ok,false);
  assert.equal(f.state().controller.kind,'local');
  assert.ok(f.failures.some(r => r.cause === 'clock_rollback'));
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]))).ok,false);
  assert.equal(f.api.registerLocal(binding).ok,false);
  f.controls.time += 2;
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.deepEqual(f.state().members,[]);
});

test('failed, thrown or asynchronous input delivery latches remote off and never retries an ambiguous packet',async t => {
  for (const failure of [false,() => {throw Error('native input failed');},() => Promise.reject(Error('async unsupported'))]) {
    const f = fixture(t), {generation} = await f.control();
    f.controls.deliver = failure;
    const result = await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]));
    assert.equal(result.ok,false); assert.equal(result.reason,'local_recovery_required');
    assert.equal(f.state().controller.kind,'local');
    f.controls.deliver = true;
    assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,2),Buffer.from([1]))).ok,false);
    assert.equal(f.deliveries.length,1);
    assert.equal(f.api.registerLocal(binding).ok,true);
    assert.equal(f.state().controller.kind,'local');
  }
});

test('failed or asynchronous release never enables a new controller and reports recovery required',async t => {
  for (const failure of [false,() => {throw Error('release failed');},() => Promise.reject(Error('async unsupported'))]) {
    const f = fixture(t);
    await f.joinActors('owner','bob');
    const request = f.command('session.request-control');
    assert.equal((await f.api.handle(f.contexts.bob,request)).ok,true);
    f.controls.release = failure;
    const result = await f.handle('owner','session.consent',{participantId:'bob',controlRequestId:request.requestId});
    assert.equal(result.ok,false); assert.equal(result.reason,'local_recovery_required');
    assert.equal(result.heldInputReleased,false);
    assert.equal(f.state().controller.kind,'local');
    assert.equal(f.failures.at(-1).cause,'input_host_failure');
    assert.equal((await f.api.input(f.contexts.bob,f.envelope(f.state().authorityRevision),Buffer.from([1]))).ok,false);
    f.controls.release = true;
    assert.equal(f.api.registerLocal(binding).ok,true);
  }
});

test('ambiguous commit failure returns local recovery, preserving an atomic journal and no usable old authority',async t => {
  for (const committed of [false,true]) {
    const f = fixture(t), {generation} = await f.control();
    f.controls.time += 100;
    const original = DatabaseSync.prototype.exec;
    let injected = false;
    const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
      if (sql === 'COMMIT' && !injected) {
        injected = true;
        if (committed) original.call(this,sql);
        throw Error('fixture commit acknowledgement lost');
      }
      return original.call(this,sql);
    });
    try {
      const result = await f.handle('bob','session.heartbeat',{authorityRevision:generation});
      assert.equal(result.ok,false); assert.equal(result.reason,'local_recovery_required');
    } finally {mock.mock.restore();}
    assert.equal(f.state().controller.kind,'local');
    assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]))).ok,false);
    const raw = f.raw();
    assert.equal(raw.revision,raw.operations.length);
    assert.equal(raw.revision,raw.outbox.length);
    assert.deepEqual(raw.operations.map(x => [x.id,x.revision]),raw.outbox.map(x => [x.id,x.revision]));
    assert.equal(f.api.registerLocal(binding).ok,true);
  }
});

test('database outage still releases local input and reports the failed durable audit without false success',async t => {
  const f = fixture(t), {generation} = await f.control();
  const original = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    if (sql === 'BEGIN IMMEDIATE') throw Error('fixture storage unavailable');
    return original.call(this,sql);
  });
  try {
    assert.deepEqual(f.api.stopLocal(binding.sessionId),{ok:false,localStop:true,heldInputReleased:true,durable:false});
    assert.equal(f.failures.at(-1).durable,false);
    assert.equal(f.failures.at(-1).heldInputReleased,true);
    assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]))).ok,false);
  } finally {mock.mock.restore();}
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.equal(f.state().controller.kind,'local');
});

test('local stop reports a failed post-commit native synchronization rather than a false successful recovery',async t => {
  const f = fixture(t);
  await f.control();
  f.controls.release = meta => meta.reason === 'local_stop';
  const result = f.api.stopLocal(binding.sessionId);
  assert.equal(result.ok,false);
  assert.equal(result.heldInputReleased,true);
  assert.equal(result.durable,true);
  assert.ok(f.failures.some(r => r.cause === 'input_host_failure'));
  assert.equal((await f.api.handle(f.contexts.owner,get())).ok,false);
  f.controls.release = true;
  assert.equal(f.api.registerLocal(binding).ok,true);
});

test('local release failure is durably identified even when the independent failure logger also fails',async t => {
  const f = fixture(t);
  await f.control();
  f.controls.release = false;
  f.controls.audit = false;
  assert.deepEqual(f.api.stopLocal(binding.sessionId),{ok:false,localStop:true,heldInputReleased:false,durable:true});
  assert.equal(JSON.parse(f.raw().operations.at(-1).result).cause,'input_host_failure');
  assert.equal(f.state().controller.kind,'local');
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(f.state().authorityRevision),Buffer.from([1]))).ok,false);
});

test('request and bytes are captured before asynchronous identity verification; final permission is read afterwards',async t => {
  const f = fixture(t), {generation} = await f.control();
  let unblock;
  f.controls.verify = context => context === f.contexts.bob ? new Promise(resolve => {unblock = resolve;}) : f.identities.get(context);
  const packet = f.envelope(generation), bytes = Buffer.from([1,2,3]);
  const pending = f.api.input(f.contexts.bob,packet,bytes);
  packet.authorityRevision = 999; packet.sessionId = 'different'; packet.source = 'gamepad'; bytes.fill(9);
  unblock(f.identities.get(f.contexts.bob));
  assert.equal((await pending).ok,true);
  assert.deepEqual(f.deliveries.at(-1).payload,Buffer.from([1,2,3]));
  assert.equal(f.deliveries.at(-1).meta.source,'keyboard');
  const later = f.api.input(f.contexts.bob,f.envelope(generation,2),Buffer.from([4]));
  f.grants.get(f.key(f.identities.get(f.contexts.bob))).permissions = ['observe'];
  unblock(f.identities.get(f.contexts.bob));
  assert.deepEqual(await later,denied);
  assert.equal(f.deliveries.length,1);
});

test('malformed envelopes, accessors and proxies fail before invoking caller code or native input',async t => {
  const f = fixture(t), {generation} = await f.control();
  let invoked = 0;
  const trap = () => {invoked++; throw Error('must not invoke');};
  const inputs = [
    {...get(),host:true}, {...get(),version:2}, {...get(),[Symbol('secret')]:true},
    Object.defineProperty({...get()},'kind',{enumerable:true,get:trap}),
    Object.defineProperty({...get()},'version',{value:1,enumerable:false}),
    new Proxy(get(),{get:trap,ownKeys:trap,getPrototypeOf:trap,getOwnPropertyDescriptor:trap})
  ];
  const before = f.raw();
  for (const input of inputs) assert.deepEqual(await f.api.handle(f.contexts.bob,input),invalid);
  for (const packet of [f.envelope(generation,0),f.envelope(generation,NaN),f.envelope(generation,1,'unknown'),
    {...f.envelope(generation),participantId:'owner'},{...f.envelope(generation),connectionId:'spoof'}])
    assert.deepEqual(await f.api.input(f.contexts.bob,packet,Buffer.from([1])),invalid);
  for (const payload of [null,[],new Uint8Array(0),new Uint8Array(MAX_INPUT_BYTES+1),
    new Proxy(new Uint8Array([1]),{get:trap,getPrototypeOf:trap})])
    assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation),payload),invalid);
  assert.equal(invoked,0); assert.equal(f.deliveries.length,0); assert.deepEqual(f.raw(),before);
});

test('identity and policy errors, extra authority flags, proxies and async policy fail closed',async t => {
  const f = fixture(t);
  const before = f.raw();
  let invoked = 0;
  const trap = () => {invoked++; throw Error('must not invoke');};
  for (const identity of [null,{...f.identities.get(f.contexts.owner),host:true},
    Object.defineProperty({},'id',{enumerable:true,get:trap}),
    new Proxy({}, {getPrototypeOf:trap,ownKeys:trap,getOwnPropertyDescriptor:trap})]) {
    f.controls.verify = () => identity;
    assert.deepEqual(await f.api.handle(f.contexts.owner,get()),denied);
  }
  f.controls.verify = null;
  for (const auth of [null,{expiresAt:0,permissions:['observe']},{expiresAt:200_000,permissions:['admin']},
    {expiresAt:200_000,permissions:['observe','observe']},{expiresAt:200_000,permissions:['observe'],host:true},
    Promise.resolve({expiresAt:200_000,permissions:['observe']})]) {
    f.controls.authorize = () => auth;
    assert.deepEqual(await f.api.handle(f.contexts.owner,get()),denied);
  }
  assert.equal(invoked,0); assert.deepEqual(f.raw(),before);
});

test('pending verification cannot outlive close; close immediately releases the local fence and is retryable',async t => {
  const f = fixture(t), {generation} = await f.control();
  let unblock;
  f.controls.verify = () => new Promise(resolve => {unblock = resolve;});
  const pending = f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]));
  f.close(f.api);
  unblock(f.identities.get(f.contexts.bob));
  assert.deepEqual(await pending,{ok:false,reason:'unavailable'});
  f.api.close();
  assert.equal(f.deliveries.length,0);
  assert.ok(f.releases.some(r => r.reason === 'gateway_closed'));
});

test('close surfaces failed held-input release and failed failure logging while keeping every remote path closed',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.controls.release = false; f.controls.audit = false;
  assert.deepEqual(f.api.close(),{ok:false,closed:true,heldInputReleased:false,failureRecorded:false});
  assert.deepEqual(await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1])),{ok:false,reason:'unavailable'});
  f.controls.release = true;
  assert.deepEqual(f.api.close(),{ok:true,closed:true,heldInputReleased:true,failureRecorded:true});
});

test('reentrant native callback cannot undo a local emergency stop or report successful remote input',async t => {
  const f = fixture(t), {generation} = await f.control();
  f.controls.deliver = () => {
    const stop = f.api.stopLocal(binding.sessionId);
    assert.equal(stop.ok,false);
    return true;
  };
  const result = await f.api.input(f.contexts.bob,f.envelope(generation),Buffer.from([1]));
  assert.equal(result.ok,false); assert.equal(result.reason,'local_recovery_required');
  assert.equal(f.state().controller.kind,'local');
  f.controls.deliver = true;
  assert.equal((await f.api.input(f.contexts.bob,f.envelope(generation,2),Buffer.from([1]))).ok,false);
  assert.equal(f.deliveries.length,1);
});

test('shared sessions preserve existing R05 workspace namespace and use the same transactional store',async t => {
  const f = fixture(t);
  await f.control();
  const shared = structuredClone(f.raw().state.sharedSessionsV1);
  const workspace = openWorkspaceGateway(f.path,{verifyPrincipal:async () => ({id:'workspace-operator',tenant:'red',
    grants:[{kind:'workspace.get',workspaceId:'workspaceA'},{kind:'workspace.freeze',workspaceId:'workspaceA'}]})});
  try {
    assert.equal((await workspace.handle({}, {version:1,kind:'workspace.freeze',workspaceId:'workspaceA',requestId:'freeze',expectedEpoch:3})).ok,true);
    assert.deepEqual(f.raw().state.sharedSessionsV1,shared);
    assert.equal(f.raw().state.workspaces.workspaceA.active,false);
    assert.equal((await f.api.handle(f.contexts.owner,get())).ok,true);
  } finally {workspace.close();}
  const raw = f.raw();
  assert.equal(raw.revision,raw.operations.length);
  assert.equal(raw.revision,raw.outbox.length);
  assert.equal(raw.operations.at(-1).kind,'workspace.freeze');
});

test('invalid persisted shared state refuses open rather than repairing authority or consuming a revision',t => {
  const f = fixture(t);
  f.close(f.api);
  const db = new DatabaseSync(f.path);
  try {
    const state = JSON.parse(db.prepare('SELECT payload FROM control_state').get().payload);
    state.sharedSessionsV1.sessions[0].controller = {kind:'remote',participantId:'absent',connectionId:'absent',leaseUntil:123};
    db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(state));
  } finally {db.close();}
  const before = f.raw();
  assert.throws(() => f.open(),/invalid_shared_session_state/);
  assert.deepEqual(f.raw(),before);
  for (const state of [null,[],{sharedSessionsV1:{sessions:'invalid'}},{sharedSessionsV1:{sessions:[],extra:true}}])
    assert.throws(() => validateSharedSessionState(state),/invalid_shared_session_state/);
});

test('session and member limits bound registration and joining without dropping an existing participant',async t => {
  const f = fixture(t);
  for (let i = 1; i < SESSION_LIMITS.sessions; ++i)
    assert.equal(f.api.registerLocal({...binding,sessionId:'session-'+i,targetId:'target-'+i}).ok,true);
  const prior = f.raw(), released = f.releases.length;
  for (let i = 0; i < 10; ++i)
    assert.deepEqual(f.api.registerLocal({...binding,sessionId:'over-limit-'+i,targetId:'over-limit'}),conflict);
  assert.deepEqual(f.raw(),prior);
  assert.equal(f.releases.length,released);
  assert.equal(f.raw().state.sharedSessionsV1.sessions.length,SESSION_LIMITS.sessions);
  for (let i = 0; i < SESSION_LIMITS.members; ++i) {
    f.actor('member-'+i,['observe']);
    assert.equal((await f.handle('member-'+i,'session.join')).ok,true);
  }
  const before = f.raw();
  assert.deepEqual(await f.handle('viewer','session.join'),conflict);
  assert.deepEqual(f.raw(),before);
  assert.equal(f.state().members.length,SESSION_LIMITS.members);
});

test('failed registrations during a BEGIN outage stay within the host binding limit and an existing ID can recover',t => {
  const f = fixture(t,{register:false}), original = DatabaseSync.prototype.exec, outcomes = [];
  const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    if (sql === 'BEGIN IMMEDIATE') throw Error('fixture storage outage');
    return original.call(this,sql);
  });
  try {
    for (let i = 0; i < SESSION_LIMITS.sessions+6; ++i)
      outcomes.push(f.api.registerLocal({...binding,sessionId:'failed-'+i,targetId:'target-'+i}));
  } finally {mock.mock.restore();}
  assert.equal(outcomes.filter(r => r.ok).length,0);
  assert.equal(outcomes.filter(r => r.reason === 'conflict').length,6);
  assert.equal(f.raw().revision,0);
  assert.equal(f.api.registerLocal({...binding,sessionId:'failed-0',targetId:'target-0'}).ok,true);
  assert.deepEqual(f.api.registerLocal({...binding,sessionId:'new-at-cap',targetId:'new-at-cap'}),conflict);
  f.api.close();
  assert.equal(new Set(f.releases.filter(r => r.reason === 'gateway_closed').map(r => r.sessionId)).size,SESSION_LIMITS.sessions);
});

test('failure before host binding retains no unknown fault IDs or native fence entries',async t => {
  for (const cause of ['clock','snapshot']) {
    const f = fixture(t,{register:false});
    let mock;
    if (cause === 'clock') f.controls.clock = () => NaN;
    else {
      const original = DatabaseSync.prototype.prepare;
      mock = t.mock.method(DatabaseSync.prototype,'prepare',function(sql) {
        if (sql === 'SELECT revision,payload FROM control_state WHERE id=1') throw Error('fixture snapshot outage');
        return original.call(this,sql);
      });
    }
    try {
      for (let i = 0; i < SESSION_LIMITS.sessions+6; ++i)
        assert.equal(f.api.registerLocal({...binding,sessionId:'unbound-'+i}).ok,false);
    } finally {mock?.mock.restore(); f.controls.clock = null;}
    for (let i = 0; i < SESSION_LIMITS.sessions+6; ++i)
      assert.deepEqual(await f.api.handle(f.contexts.owner,get('unbound-'+i)),denied);
    assert.equal(f.releases.length,0);
    assert.equal(f.api.registerLocal(binding).ok,true);
    f.api.close();
    assert.deepEqual([...new Set(f.releases.filter(r => r.reason === 'gateway_closed').map(r => r.sessionId))],[binding.sessionId]);
  }
});

test('a retained failed registration keeps its tenant, target and owner binding until recovery',t => {
  const f = fixture(t,{register:false}), original = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    if (sql === 'BEGIN IMMEDIATE') throw Error('fixture storage outage');
    return original.call(this,sql);
  });
  try {assert.equal(f.api.registerLocal(binding).ok,false);} finally {mock.mock.restore();}
  const released = f.releases.length;
  for (const field of ['tenant','targetId','ownerId'])
    assert.deepEqual(f.api.registerLocal({...binding,[field]:'different'}),conflict);
  assert.equal(f.releases.length,released);
  assert.equal(f.raw().revision,0);
  assert.equal(f.api.registerLocal(binding).ok,true);
  for (const field of ['tenant','targetId','ownerId']) assert.equal(f.state()[field],binding[field]);
});

for (const phase of [1,2,3])
test('reentrant local stop fences a public join at policy read '+phase,async t => {
  const f = fixture(t);
  const before = f.raw();
  let calls = 0, stopped;
  f.controls.authorize = who => {
    if (++calls === phase) stopped = f.api.stopLocal(binding.sessionId);
    return f.grants.get(f.key(who));
  };
  const result = await f.handle('bob','session.join');
  assert.equal(stopped?.heldInputReleased,true);
  assert.equal(stopped.durable,false);
  assert.equal(result.ok,false);
  assert.equal(f.state().members.some(m => m.id === 'bob'),false,'stopped join must not publish membership');
  assert.deepEqual(f.raw(),before,'local stop must fence command before durable publication');
  f.controls.authorize = null;
  assert.equal((await f.api.handle(f.contexts.bob,get())).ok,false);
  assert.equal(f.api.registerLocal(binding).ok,true);
  assert.equal((await f.handle('bob','session.join')).ok,true);
});

test('persisted authority generation cannot exceed the session revision',t => {
  const f = fixture(t);
  const valid = f.raw().state;
  assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  const corrupt = structuredClone(valid);
  const session = corrupt.sharedSessionsV1.sessions[0];
  session.authorityRevision = session.revision + 1;
  const db = new DatabaseSync(f.path);
  try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
  finally { db.close(); }
  const before = f.raw();
  assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
  assert.throws(() => f.open(),/invalid_shared_session_state/);
  assert.deepEqual(f.raw(),before);
});

test('persisted active controller cannot simultaneously hold a pending control request',async t => {
  const f = fixture(t);
  await f.control();
  await f.joinActors('carol');
  assert.equal((await f.handle('carol','session.request-control')).ok,true);
  const valid = f.raw().state;
  assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  const corrupt = structuredClone(valid);
  const session = corrupt.sharedSessionsV1.sessions[0];
  session.members.find(m => m.id === session.controller.participantId).request =
    {requestId:'impossible-request',expiresAt:120000};
  const db = new DatabaseSync(f.path);
  try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
  finally { db.close(); }
  const before = f.raw();
  assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
  assert.throws(() => f.open(),/invalid_shared_session_state/);
  assert.deepEqual(f.raw(),before);
});

test('initial authority generation cannot represent a persisted remote controller',async t => {
  const f = fixture(t);
  assert.equal(f.state().authorityRevision,1);
  assert.doesNotThrow(() => validateSharedSessionState(f.raw().state));
  await f.control();
  const valid = f.raw().state;
  assert.equal(f.state().authorityRevision,2);
  assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  const corrupt = structuredClone(valid);
  corrupt.sharedSessionsV1.sessions[0].authorityRevision = 1;
  const db = new DatabaseSync(f.path);
  try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
  finally { db.close(); }
  const before = f.raw();
  assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
  assert.throws(() => f.open(),/invalid_shared_session_state/);
  assert.deepEqual(f.raw(),before);
});

test('persisted remote authority requires membership and request revisions before the grant',async t => {
  const f = fixture(t);
  // The owner may also be the controller: one join and one request are
  // sufficient, so exercise the minimum reachable revision difference.
  await f.control('owner');
  const valid = f.raw().state;
  const session = valid.sharedSessionsV1.sessions[0];
  assert.equal(session.revision - session.authorityRevision,2);
  assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  for (const delta of [0,1]) {
    const corrupt = structuredClone(valid);
    const s = corrupt.sharedSessionsV1.sessions[0];
    s.authorityRevision = s.revision - delta;
    const db = new DatabaseSync(f.path);
    try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
    finally { db.close(); }
    const before = f.raw();
    assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
    assert.throws(() => f.open(),/invalid_shared_session_state/);
    assert.deepEqual(f.raw(),before);
  }
});

test('persisted membership and requests require distinct non-authority revisions',async t => {
  const f = fixture(t);
  await f.joinActors('owner','bob');
  assert.equal((await f.handle('bob','session.request-control')).ok,true);
  const local = f.raw().state;
  await f.control('owner');
  const remote = f.raw().state;
  assert.equal(local.sharedSessionsV1.sessions[0].revision-local.sharedSessionsV1.sessions[0].authorityRevision,3);
  assert.equal(remote.sharedSessionsV1.sessions[0].revision-remote.sharedSessionsV1.sessions[0].authorityRevision,4);
  for (const valid of [local,remote]) assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  for (const valid of [local,remote]) {
    const corrupt = structuredClone(valid);
    const s = corrupt.sharedSessionsV1.sessions[0];
    s.authorityRevision++;
    const db = new DatabaseSync(f.path);
    try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
    finally { db.close(); }
    const before = f.raw();
    assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
    assert.throws(() => f.open(),/invalid_shared_session_state/);
    assert.deepEqual(f.raw(),before);
  }
});

test('persisted revocations require distinct historical revisions',async t => {
  const f = fixture(t);
  await f.joinActors('owner');
  for (const participantId of ['bob','carol'])
    assert.equal((await f.handle('owner','session.revoke',{participantId})).ok,true);
  const valid = f.raw().state;
  const session = valid.sharedSessionsV1.sessions[0];
  assert.equal(session.revision-session.authorityRevision,3);
  assert.doesNotThrow(() => validateSharedSessionState(valid));
  f.close(f.api);
  const corrupt = structuredClone(valid);
  const s = corrupt.sharedSessionsV1.sessions[0];
  s.authorityRevision++;
  const db = new DatabaseSync(f.path);
  try { db.prepare('UPDATE control_state SET payload=?').run(JSON.stringify(corrupt)); }
  finally { db.close(); }
  const before = f.raw();
  assert.throws(() => validateSharedSessionState(corrupt),/invalid_shared_session_state/);
  assert.throws(() => f.open(),/invalid_shared_session_state/);
  assert.deepEqual(f.raw(),before);
});
