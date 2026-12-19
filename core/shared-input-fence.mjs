import {isPromise} from 'node:util/types';

export const INPUT_SOURCES = Object.freeze(['keyboard','pointer','touch','gamepad']);
export const MAX_INPUT_BYTES = 16_384;

function synchronousTrue(value) {
  if (isPromise(value)) {
    Promise.prototype.then.call(value,undefined,()=>{});
    return false;
  }
  return value === true;
}

// One instance per native input host. It cannot grant authority: every dispatch
// receives a fresh core snapshot and fresh authorization from the gateway.
// A native adapter must implement synchronous release and validated injection.
export function createSharedInputFence({releaseHeld,deliverInput,clock}) {
  if (typeof releaseHeld !== 'function' || typeof deliverInput !== 'function' || typeof clock !== 'function')
    throw TypeError('trusted_input_host_callbacks_required');
  const entries = new Map();
  let busy = false, interrupted = false;

  function readTime() {
    // The trusted clock is a host callback too. Do not permit it to inject or
    // change authority between snapshot validation and native admission.
    busy = true; interrupted = false;
    try {
      const value = clock();
      if (isPromise(value)) {Promise.prototype.then.call(value,undefined,()=>{}); return null;}
      return !interrupted && Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch {return null;}
    finally { busy = false; }
  }

  function entry(s) {
    let e = entries.get(s.sessionId);
    if (!e) {
      e = {sessionId:s.sessionId,targetId:s.targetId,incarnationId:null,generation:0,signature:null,sequence:0,blocked:true,recovery:false};
      entries.set(s.sessionId,e);
    }
    return e;
  }
  function release(e,reason) {
    e.blocked = true;
    if (busy) { e.recovery = true; interrupted = true; return false; }
    busy = true; interrupted = false;
    let ok = false;
    try { ok = synchronousTrue(releaseHeld(Object.freeze({sessionId:e.sessionId,targetId:e.targetId,
      incarnationId:e.incarnationId,authorityRevision:e.generation,reason}))); } catch {}
    finally { busy = false; }
    // A callback must not undo a local stop (or nested dispatch) issued while it
    // ran. Keep that interruption latched even if the callback returns true.
    if (interrupted) ok = false;
    if (!ok) e.recovery = true;
    return ok;
  }
  function stop(s,reason = 'local_stop') {
    const e = entry(s);
    e.recovery = true;
    return release(e,reason);
  }
  function synchronize(s,{recover = false} = {}) {
    const e = entry(s);
    if (busy) { e.blocked = true; e.recovery = true; interrupted = true; return false; }
    const c = s.controller;
    const signature = JSON.stringify([s.tenant,s.targetId,s.incarnationId,s.authorityRevision,c.kind,
      c.kind === 'remote' ? c.participantId : null,c.kind === 'remote' ? c.connectionId : null]);
    const reincarnated = e.incarnationId !== null && e.incarnationId !== s.incarnationId;
    if (reincarnated && (!recover || c.kind !== 'local')) { stop(s,'incarnation_changed'); return false; }
    if (!reincarnated && (s.authorityRevision < e.generation || (s.authorityRevision === e.generation && e.signature !== signature))) {
      stop(s,'authority_regression'); return false;
    }
    if (!reincarnated && s.authorityRevision === e.generation) return !e.blocked && !e.recovery;
    const previousRecovery = e.recovery;
    // A latched fault can only be cleared by trusted local authority. A
    // newer remote snapshot alone must not undo a local stop or host failure.
    if (previousRecovery && recover && c.kind !== 'local') return false;
    e.incarnationId = s.incarnationId;
    e.generation = s.authorityRevision;
    e.signature = signature;
    e.sequence = 0;
    if (e.targetId !== s.targetId) { stop(s,'target_changed'); return false; }
    if (!release(e,'authority_change')) return false;
    e.recovery = previousRecovery && !recover;
    e.blocked = e.recovery;
    return !e.blocked;
  }
  return Object.freeze({
    synchronize, stop,
    dispatch(s,p,envelope,payload,observedAt) {
      const e = entry(s), c = s.controller;
      if (busy) { e.blocked = true; e.recovery = true; interrupted = true; return false; }
      if (!synchronize(s)) return false;
      // Synchronizing a new generation can call native release. Its duration
      // must not turn an earlier lease check into permission to inject later.
      const now = readTime();
      if (now === null || !Number.isSafeInteger(observedAt) || now < observedAt) {stop(s,'clock_rollback'); return false;}
      if (e.blocked || e.recovery) return false;
      if (c.kind !== 'remote' || c.participantId !== p.id || c.connectionId !== p.connectionId
          || p.tenant !== s.tenant || !p.permissions.includes('observe') || !p.permissions.includes('control')
          || envelope.incarnationId !== s.incarnationId
          || envelope.authorityRevision !== s.authorityRevision
          || !Number.isSafeInteger(envelope.sequence) || envelope.sequence <= e.sequence
          || !INPUT_SOURCES.includes(envelope.source)) return false;
      const validUntil = Math.min(p.expiresAt,c.leaseUntil);
      if (now >= validUntil) {stop(s,c.leaseUntil <= now ? 'lease_expired' : 'authorization_lost'); return false;}
      // Consume before the native call. A failed/ambiguous call is never retried
      // with the same sequence and cannot leave the remote path enabled.
      e.sequence = envelope.sequence;
      busy = true; interrupted = false;
      let ok = false;
      try { ok = synchronousTrue(deliverInput(Object.freeze({sessionId:s.sessionId,targetId:s.targetId,
        participantId:p.id,connectionId:p.connectionId,incarnationId:s.incarnationId,authorityRevision:s.authorityRevision,
        sequence:envelope.sequence,source:envelope.source,admittedAt:now,validUntil,
        leaseUntil:c.leaseUntil,authorizationExpiresAt:p.expiresAt}),payload)); } catch {}
      finally { busy = false; }
      const deliveryInterrupted = interrupted;
      const finishedAt = readTime();
      if (!ok || deliveryInterrupted || interrupted || e.blocked || e.recovery || finishedAt === null || finishedAt < now || finishedAt >= validUntil) {
        stop(s,'input_host_failure'); return false;
      }
      return true;
    },
    blocked(sessionId) { const e = entries.get(sessionId); return !e || e.blocked || e.recovery; }
  });
}
