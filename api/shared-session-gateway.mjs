import {createHash,randomUUID} from 'node:crypto';
import {isPromise,isProxy} from 'node:util/types';
import {ControlStore} from '../core/store.mjs';
import {SESSION_LIMITS,SESSION_WRITES,sessionId,revision,validateSharedSessionState,sharedSession,
  sharedSessionAuthorize,sharedSessionTransition,projectSharedSession} from '../core/shared-session.mjs';
import {createSharedInputFence,INPUT_SOURCES,MAX_INPUT_BYTES} from '../core/shared-input-fence.mjs';

const plain = x => x !== null && typeof x === 'object' && !isProxy(x) && Object.getPrototypeOf(x) === Object.prototype;
const field = (x,k) => {const d = Object.getOwnPropertyDescriptor(x,k); return d?.enumerable && Object.hasOwn(d,'value') ? d.value : undefined;};
function exact(x,names) {
  if (!plain(x)) return false;
  const keys = Reflect.ownKeys(x);
  return keys.length === names.length && names.every(k => keys.includes(k) && field(x,k) !== undefined);
}
const denied = () => ({ok:false,reason:'denied'});
const invalid = () => ({ok:false,reason:'invalid_request'});
const unavailable = () => ({ok:false,reason:'unavailable'});
const conflict = () => ({ok:false,reason:'conflict'});
const has = (auth,key) => auth?.permissions.includes(key) === true;
const identityKeys = ['id','tenant','connectionId'];
function identity(value) {
  if (!exact(value,identityKeys) || !identityKeys.every(k => sessionId(field(value,k)))) return null;
  return Object.fromEntries(identityKeys.map(k => [k,field(value,k)]));
}
function synchronous(value) {
  if (!isPromise(value)) return value;
  Promise.prototype.then.call(value,undefined,()=>{});
  return null;
}
function decode(input) {
  if (!plain(input) || field(input,'version') !== 1) return null;
  const kind = field(input,'kind');
  if (kind !== 'session.get' && !SESSION_WRITES.includes(kind)) return null;
  const names = ['version','kind','sessionId'];
  if (kind !== 'session.get') names.push('incarnationId','requestId','expectedRevision');
  if (kind === 'session.consent') names.push('participantId','controlRequestId');
  if (kind === 'session.revoke' || kind === 'session.restore') names.push('participantId');
  if (kind === 'session.heartbeat') names.push('authorityRevision');
  if (!exact(input,names)) return null;
  const result = Object.fromEntries(names.map(k => [k,field(input,k)]));
  if (!sessionId(result.sessionId) || (kind !== 'session.get' && (!sessionId(result.incarnationId) || !sessionId(result.requestId) || !revision(result.expectedRevision)))
      || (Object.hasOwn(result,'participantId') && !sessionId(result.participantId))
      || (Object.hasOwn(result,'controlRequestId') && !sessionId(result.controlRequestId))
      || (Object.hasOwn(result,'authorityRevision') && !revision(result.authorityRevision))) return null;
  return result;
}
function decodeEnvelope(input,media = false) {
  const names = media ? ['version','sessionId'] : ['version','sessionId','incarnationId','authorityRevision','sequence','source'];
  if (!exact(input,names) || field(input,'version') !== 1 || !sessionId(field(input,'sessionId'))) return null;
  const r = Object.fromEntries(names.map(k => [k,field(input,k)]));
  if (!media && (!sessionId(r.incarnationId) || !revision(r.authorityRevision) || !revision(r.sequence) || r.sequence === 0 || !INPUT_SOURCES.includes(r.source))) return null;
  return r;
}
// Copy transport-owned bytes before awaiting identity verification. No codec or
// OS input format is invented here; the trusted native adapter owns validation.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype,'byteLength').get;
const byteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype,'byteOffset').get;
const buffer = Object.getOwnPropertyDescriptor(typedArrayPrototype,'buffer').get;
function payloadCopy(value) {
  if (isProxy(value) || !(value instanceof Uint8Array)) return null;
  const length = byteLength.call(value);
  if (length < 1 || length > MAX_INPUT_BYTES) return null;
  return Buffer.from(new Uint8Array(buffer.call(value),byteOffset.call(value),length));
}
function operationId(p,r) {
  return createHash('sha256').update(JSON.stringify(['shared-session',1,p.tenant,p.id,r.requestId])).digest('hex');
}

// A host integration must supply authenticated connection identities, current
// policy, a native input boundary and a secret-free local failure logger. No
// network listener, token implementation, capture or native adapter is installed.
export function openSharedSessionGateway(path,{initial,verifyPrincipal,readAuthorization,clock = Date.now,
  releaseHeld,deliverInput,reportFailure} = {}) {
  if ([verifyPrincipal,readAuthorization,clock,reportFailure].some(f => typeof f !== 'function'))
    throw TypeError('trusted_shared_session_host_required');
  const fence = createSharedInputFence({releaseHeld,deliverInput,clock:now});
  // Refresh policy after SQLite has acquired its writer transaction, including
  // before replay. The pure domain still receives explicit immutable inputs.
  const store = new ControlStore(path,{initial,
    authorize:(p,command,state) => {
      const current = principalForCommand(p,command.kind,command.args,state);
      return current !== null && sharedSessionAuthorize(current,command,state);
    },
    transition:(state,kind,args,p) => {
      const current = principalForCommand(p,kind,args,state);
      return current === null ? {ok:false} : sharedSessionTransition(state,kind,args,current);
    }});
  try { validateSharedSessionState(store.snapshot().state); }
  catch (error) { try { store.close(); } catch (closeError) { throw new AggregateError([error,closeError],'shared session open cleanup failed'); } throw error; }
  const registered = new Map(), observed = new Map(), faulted = new Set();
  let closed = false, released = false, inCritical = false, lastNow = 0;

  function authFor(who,id,at) {
    try {
      const value = synchronous(readAuthorization(Object.freeze({...who,sessionId:id})));
      if (!exact(value,['expiresAt','permissions'])) return null;
      const expiresAt = field(value,'expiresAt'), permissions = field(value,'permissions');
      if (!revision(expiresAt) || expiresAt <= at || isProxy(permissions) || !Array.isArray(permissions)
          || permissions.length > 3) return null;
      const list = [];
      for (let i = 0; i < permissions.length; ++i) {
        const key = field(permissions,String(i));
        if (!['observe','control','consent'].includes(key) || list.includes(key)) return null;
        list.push(key);
      }
      const checkedAt = now();
      if (expiresAt <= checkedAt) return null;
      return {...who,now:checkedAt,expiresAt,permissions:list};
    } catch { return null; }
  }
  function principalForCommand(p,kind,args,state) {
    if (p.host === true) return p; // Physical stop never depends on policy/clock.
    if (closed || faulted.has(args.sessionId)) return null;
    const current = authFor({id:p.id,tenant:p.tenant,connectionId:p.connectionId},args.sessionId,now());
    if (!current) return null;
    if (kind === 'session.consent') {
      const s = sharedSession(state,args.sessionId), target = s?.members.find(m => m.id === args.participantId);
      current.targetAuthorization = target ? authFor({id:target.id,tenant:s.tenant,connectionId:target.connectionId},args.sessionId,now()) : null;
    }
    // The actor and target policy reads may have taken different amounts of
    // time. The reducer checks both expirations against one final instant.
    const checkedAt = now();
    current.now = checkedAt;
    if (current.targetAuthorization) current.targetAuthorization.now = checkedAt;
    // Policy/clock callbacks may have synchronously requested local stop.
    // Check again inside the transaction, before authorization or transition.
    return !closed && !faulted.has(args.sessionId) && current.expiresAt > checkedAt ? current : null;
  }
  function audit(id,cause,heldInputReleased,durable) {
    const binding = registered.get(id);
    try { return synchronous(reportFailure(Object.freeze({version:1,sessionId:id,targetId:binding?.targetId ?? id,
      cause,heldInputReleased,durable}))) === true; } catch { return false; }
  }
  function hostExecute(kind,id,args,now) {
    const binding = registered.get(id);
    if (!binding || closed) return unavailable();
    const snapshot = store.snapshot();
    return store.execute({id:'shared-session-host',tenant:binding.tenant,host:true,now},
      {id:randomUUID(),kind,expectedRevision:snapshot.revision,args:{sessionId:id,...args}});
  }
  function failClosed(id,cause) {
    // An early registration failure has no native binding to retain. Audit it,
    // but do not create an unbounded fault registry from never-bound IDs.
    if (registered.has(id) || observed.has(id)) faulted.add(id);
    const s = observed.get(id) ?? registered.get(id);
    const heldInputReleased = s ? fence.stop(s,cause) : false;
    let durable = false;
    try { durable = hostExecute('session.host-stop',id,{cause},lastNow).ok === true; } catch {}
    const recorded = audit(id,cause,heldInputReleased,durable);
    return {ok:false,reason:'local_recovery_required',heldInputReleased,failureRecorded:durable || recorded};
  }
  function now() {
    // A throwing clock is just as untrustworthy as an invalid reading.
    // In particular authFor catches errors, so fence here before propagating.
    let value;
    try { value = synchronous(clock()); } catch { value = null; }
    if (!revision(value) || value < lastNow) {
      for (const id of registered.keys()) failClosed(id,'clock_rollback');
      throw Error('untrusted_clock');
    }
    lastNow = value;
    return value;
  }
  function snapshot(id) {
    const view = store.snapshot(), s = sharedSession(view.state,id), b = registered.get(id);
    if (!s || !b || s.tenant !== b.tenant || s.targetId !== b.targetId || s.ownerId !== b.ownerId)
      throw Error('registration_binding_changed');
    observed.set(id,s);
    return {...view,session:s};
  }
  function synchronize(s,options) {
    if (fence.synchronize(s,options)) return null;
    return failClosed(s.sessionId,'input_host_failure');
  }
  // Synchronous reconciliation; the native host invokes this on its independent
  // watchdog as well as dispatch. It never renews a lease on a participant's behalf.
  function inspect(id) {
    if (!registered.has(id) || faulted.has(id)) return null;
    let view = snapshot(id), s = view.session;
    if (synchronize(s) || closed || faulted.has(id)) return null;
    let time = now();
    if (closed || faulted.has(id)) return null;
    if (s.controller.kind === 'remote') {
      const c = s.controller;
      const current = authFor({id:c.participantId,tenant:s.tenant,connectionId:c.connectionId},id,time);
      time = now();
      // Controller policy and clock callbacks can interrupt the inspection.
      // Never publish a stale successful view or reconcile after local stop.
      if (closed || faulted.has(id)) return null;
      const cause = c.leaseUntil <= time ? 'lease_expired' : !has(current,'observe') || !has(current,'control') || current.expiresAt <= time ? 'authorization_lost' : null;
      if (cause) {
        const heldInputReleased = fence.stop(s,cause);
        if (!heldInputReleased) { failClosed(id,'input_host_failure'); return null; }
        const result = hostExecute('session.host-invalidate',id,{expectedAuthorityRevision:s.authorityRevision,cause},time);
        if (!result.ok) { failClosed(id,'storage_failure'); return null; }
        view = snapshot(id); s = view.session;
        if (synchronize(s,{recover:true})) return null;
      }
    }
    return closed || faulted.has(id) ? null : {...view,now:time};
  }
  function critical(fn) {
    if (inCritical || closed) return unavailable();
    inCritical = true;
    try { return fn(); } finally { inCritical = false; }
  }
  async function verified(context) {
    if (closed) return null;
    try { const result = await verifyPrincipal(context); return closed ? null : identity(result); } catch { return null; }
  }
  function allowedView(s,p) {
    return p && p.expiresAt > p.now && p.tenant === s.tenant && has(p,'observe') && !s.revoked.includes(p.id);
  }
  function executePublic(who,r) {
    try {
      const view = inspect(r.sessionId);
      if (!view) return faulted.has(r.sessionId) ? unavailable() : denied();
      const s = view.session, p = authFor(who,r.sessionId,view.now);
      if (closed || faulted.has(r.sessionId)) return unavailable();
      if (!allowedView(s,p)) return denied();
      if (r.kind === 'session.get') {
        const fresh = inspect(r.sessionId);
        if (!fresh || p.expiresAt <= fresh.now) return denied();
        return {ok:true,session:projectSharedSession(fresh.session,p.id)};
      }
      const args = {sessionId:r.sessionId,incarnationId:r.incarnationId,connectionId:p.connectionId,expectedSessionRevision:r.expectedRevision};
      if (r.kind === 'session.request-control') args.controlRequestId = r.requestId;
      if (Object.hasOwn(r,'participantId')) args.participantId = r.participantId;
      if (Object.hasOwn(r,'controlRequestId')) args.controlRequestId = r.controlRequestId;
      if (r.kind === 'session.heartbeat') args.expectedAuthorityRevision = r.authorityRevision;
      const result = store.execute(p,{id:operationId(p,r),kind:r.kind,expectedRevision:view.revision,args});
      if (closed || faulted.has(r.sessionId)) return unavailable();
      if (!result.ok) return result.reason === 'authorization' ? denied()
        : ['id_conflict','revision_conflict','transition_rejected'].includes(result.reason) ? conflict() : unavailable();
      const current = snapshot(r.sessionId).session;
      const failure = synchronize(current);
      if (failure) return failure;
      const currentPrincipal = authFor(who,r.sessionId,now()), fresh = inspect(r.sessionId);
      if (!fresh || !allowedView(fresh.session,currentPrincipal) || currentPrincipal.expiresAt <= fresh.now) return denied();
      if (!result.replayed && ['session.consent','session.heartbeat'].includes(r.kind)
          && (fresh.session.controller.kind !== 'remote' || fresh.session.authorityRevision !== result.result.authorityRevision))
        return unavailable();
      return {ok:true,replayed:result.replayed === true,session:projectSharedSession(fresh.session,p.id)};
    } catch { return failClosed(r.sessionId,'storage_failure'); }
  }

  return Object.freeze({
    async handle(context,input) {
      if (closed) return unavailable();
      let r; try { r = decode(input); } catch { return invalid(); }
      if (!r) return invalid();
      const who = await verified(context);
      if (!who) return closed ? unavailable() : denied();
      return critical(() => executePublic(who,r));
    },
    async input(context,input,payload) {
      if (closed) return unavailable();
      let r, bytes;
      try { r = decodeEnvelope(input); bytes = payloadCopy(payload); } catch { return invalid(); }
      if (!r || !bytes) return invalid();
      const who = await verified(context);
      if (!who) return closed ? unavailable() : denied();
      return critical(() => {
        try {
          const view = inspect(r.sessionId);
          if (!view) return faulted.has(r.sessionId) ? unavailable() : denied();
          const s = view.session, p = authFor(who,r.sessionId,view.now);
          if (!allowedView(s,p) || !has(p,'control') || !s.members.some(m => m.id === p.id && m.connectionId === p.connectionId)) return denied();
          if (!fence.dispatch(s,p,r,bytes,p.now)) return fence.blocked(r.sessionId)
            ? failClosed(r.sessionId,'input_host_failure') : denied();
          return {ok:true,incarnationId:s.incarnationId,authorityRevision:s.authorityRevision,sequence:r.sequence};
        } catch { return failClosed(r.sessionId,'storage_failure'); }
      });
    },
    // Admission for the approved media adapter only; this is not a reusable token
    // and does not create, encode or deliver a frame or observer-visible notice.
    async authorizeMedia(context,input) {
      if (closed) return unavailable();
      let r; try { r = decodeEnvelope(input,true); } catch { return invalid(); }
      if (!r) return invalid();
      const who = await verified(context);
      if (!who) return closed ? unavailable() : denied();
      return critical(() => {
        try {
          const view = inspect(r.sessionId);
          if (!view) return denied();
          const s = view.session, p = authFor(who,r.sessionId,view.now);
          // A trusted policy/clock callback can synchronously close the host or
          // request local stop. That interruption outranks its returned grant.
          if (closed || faulted.has(r.sessionId)) return unavailable();
          if (!allowedView(s,p) || !s.members.some(m => m.id === p.id && m.connectionId === p.connectionId)) return denied();
          return {ok:true,sessionId:s.sessionId,targetId:s.targetId,participantId:p.id,incarnationId:s.incarnationId,authorityRevision:s.authorityRevision};
        } catch { return failClosed(r.sessionId,'storage_failure'); }
      });
    },
    registerLocal(binding) {
      return critical(() => {
        if (!exact(binding,['sessionId','tenant','targetId','ownerId'])
            || !['sessionId','tenant','targetId','ownerId'].every(k => sessionId(field(binding,k)))) return invalid();
        const b = Object.fromEntries(['sessionId','tenant','targetId','ownerId'].map(k => [k,field(binding,k)]));
        const retained = registered.get(b.sessionId);
        if (retained && ['tenant','targetId','ownerId'].some(k => retained[k] !== b[k])) return conflict();
        if (!retained && registered.size >= SESSION_LIMITS.sessions) return conflict();
        try {
          const time = now(), initialState = store.snapshot().state, previous = sharedSession(initialState,b.sessionId);
          if (previous && ['tenant','targetId','ownerId'].some(k => previous[k] !== b[k])) return conflict();
          // A refused new registration must not consume an in-memory host/fence
          // slot. The reducer repeats this bound inside the durable transaction.
          if (!previous && (initialState.sharedSessionsV1?.sessions.length ?? 0) >= SESSION_LIMITS.sessions) return conflict();
          registered.set(b.sessionId,b);
          const heldInputReleased = fence.stop(previous ?? b,'local_stop');
          if (!heldInputReleased) return failClosed(b.sessionId,'input_host_failure');
          const result = hostExecute('session.host-register',b.sessionId,{targetId:b.targetId,ownerId:b.ownerId,incarnationId:randomUUID()},time);
          if (!result.ok) return failClosed(b.sessionId,'storage_failure');
          const s = snapshot(b.sessionId).session;
          const failure = synchronize(s,{recover:true});
          if (failure) return failure;
          faulted.delete(b.sessionId);
          return {ok:true,session:projectSharedSession(s,b.ownerId)};
        } catch { return failClosed(b.sessionId,'storage_failure'); }
      });
    },
    // Physical local recovery fences before any clock, policy or database call.
    stopLocal(id) {
      if (!sessionId(id) || !registered.has(id)) return invalid();
      const s = observed.get(id) ?? registered.get(id);
      faulted.add(id);
      const heldInputReleased = fence.stop(s,'local_stop');
      let durable = false, synchronized = false;
      try {
        if (!closed && !inCritical) {
          durable = hostExecute('session.host-stop',id,{cause:heldInputReleased ? 'local_stop' : 'input_host_failure'},lastNow).ok === true;
          if (durable && heldInputReleased && !synchronize(snapshot(id).session,{recover:true})) {
            synchronized = true;
            faulted.delete(id);
          }
        }
      } catch {}
      if (!heldInputReleased || !durable) audit(id,!heldInputReleased ? 'input_host_failure' : 'storage_failure',heldInputReleased,durable);
      return {ok:heldInputReleased && durable && synchronized,localStop:true,heldInputReleased,durable};
    },
    connectionLost(id,connectionId) {
      return critical(() => {
        if (!sessionId(id) || !sessionId(connectionId) || !registered.has(id)) return invalid();
        try {
          const view = snapshot(id), s = view.session;
          if (!s.members.some(m => m.connectionId === connectionId)) return {ok:true,changed:false};
          if (s.controller.kind === 'remote' && s.controller.connectionId === connectionId
              && !fence.stop(s,'connection_lost')) return failClosed(id,'input_host_failure');
          const result = hostExecute('session.host-lost',id,{lostConnectionId:connectionId,cause:'connection_lost'},now());
          if (!result.ok) return failClosed(id,'storage_failure');
          const failure = synchronize(snapshot(id).session,{recover:!faulted.has(id)});
          return failure ?? {ok:true,changed:true};
        } catch { return failClosed(id,'storage_failure'); }
      });
    },
    sweep() {
      return critical(() => {
        let ok = true;
        for (const id of registered.keys()) {
          try { if (!inspect(id)) ok = false; } catch { failClosed(id,'storage_failure'); ok = false; }
        }
        return {ok};
      });
    },
    close() {
      closed = true;
      let heldInputReleased = true, failureRecorded = true;
      for (const [id,b] of registered) {
        if (!fence.stop(observed.get(id) ?? b,'gateway_closed')) {
          heldInputReleased = false;
          if (!audit(id,'input_host_failure',false,false)) failureRecorded = false;
        }
      }
      if (!released) { store.close(); released = true; }
      return {ok:heldInputReleased,closed:true,heldInputReleased,failureRecorded};
    }
  });
}
