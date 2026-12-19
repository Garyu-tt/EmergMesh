// Pure domain hooks for the existing ControlStore. No simulator or OS imports.
export const SESSION_LIMITS = Object.freeze({sessions:64, members:32, revoked:128, requestMs:60_000, leaseMs:10_000});
export const SESSION_WRITES = Object.freeze(['session.join', 'session.request-control', 'session.consent',
  'session.release', 'session.leave', 'session.heartbeat', 'session.revoke', 'session.restore']);
export const HOST_CAUSES = Object.freeze(['local_stop','connection_lost','lease_expired','authorization_lost',
  'input_host_failure','storage_failure','clock_rollback','gateway_closed']);
const HOST_WRITES = ['session.host-register', 'session.host-stop', 'session.host-lost', 'session.host-invalidate'];
export const sessionId = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(x);
export const revision = x => Number.isSafeInteger(x) && x >= 0;
const positive = x => revision(x) && x > 0;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
const keys = (x, expected) => record(x) && Object.keys(x).length === expected.length && expected.every(k => Object.hasOwn(x,k));
const permission = (p, key) => p.permissions.includes(key);
const member = (s,p) => s.members.find(m => m.id === p.id && m.connectionId === p.connectionId);
const validAuth = p => sessionId(p.id) && sessionId(p.tenant) && sessionId(p.connectionId) && revision(p.now)
  && positive(p.expiresAt) && p.expiresAt > p.now && Array.isArray(p.permissions)
  && p.permissions.every(k => ['observe','control','consent'].includes(k));
const remote = s => s.controller.kind === 'remote';
const ownsInput = (s,p) => remote(s) && s.controller.participantId === p.id && s.controller.connectionId === p.connectionId;
const isOwner = (s,p) => s.ownerId === p.id && permission(p,'consent');

export function validateSharedSessionState(state) {
  if (!record(state)) throw Error('invalid_shared_session_state');
  if (!Object.hasOwn(state,'sharedSessionsV1')) return;
  const ns = state.sharedSessionsV1;
  if (!keys(ns,['sessions']) || !Array.isArray(ns.sessions) || ns.sessions.length > SESSION_LIMITS.sessions)
    throw Error('invalid_shared_session_state');
  const names = new Set();
  for (const s of ns.sessions) {
    if (!keys(s,['sessionId','tenant','targetId','ownerId','incarnationId','revision','authorityRevision','controller','members','revoked'])
        || ![s.sessionId,s.tenant,s.targetId,s.ownerId,s.incarnationId].every(sessionId) || names.has(s.sessionId)
        || !positive(s.revision) || !positive(s.authorityRevision) || s.authorityRevision > s.revision
        || !Array.isArray(s.members) || s.members.length > SESSION_LIMITS.members
        || !Array.isArray(s.revoked) || s.revoked.length > SESSION_LIMITS.revoked
        || !s.revoked.every(sessionId) || new Set(s.revoked).size !== s.revoked.length || s.revoked.includes(s.ownerId))
      throw Error('invalid_shared_session_state');
    names.add(s.sessionId);
    const actors = new Set(), connections = new Set();
    for (const m of s.members) {
      if (!keys(m,['id','connectionId','request']) || !sessionId(m.id) || !sessionId(m.connectionId)
          || actors.has(m.id) || connections.has(m.connectionId) || s.revoked.includes(m.id)
          || (m.request !== null && (!keys(m.request,['requestId','expiresAt'])
              || !sessionId(m.request.requestId) || !positive(m.request.expiresAt))))
        throw Error('invalid_shared_session_state');
      actors.add(m.id); connections.add(m.connectionId);
    }
    const nonAuthorityRevisions = s.revision - s.authorityRevision;
    // A revoked actor is disjoint from current members. Its revoke either
    // consumed a non-authority revision directly or removed a controller
    // whose earlier join consumed one. Neither can cover current membership.
    const membershipRevisions = s.members.length + s.members.filter(m => m.request !== null).length + s.revoked.length;
    if (nonAuthorityRevisions < membershipRevisions) throw Error('invalid_shared_session_state');
    if (keys(s.controller,['kind']) && s.controller.kind === 'local') continue;
    if (!keys(s.controller,['kind','participantId','connectionId','leaseUntil']) || !remote(s)
        || s.authorityRevision < 2 || nonAuthorityRevisions < membershipRevisions + 1 || !positive(s.controller.leaseUntil) || !s.members.some(m => m.id === s.controller.participantId
          && m.connectionId === s.controller.connectionId && m.request === null)) throw Error('invalid_shared_session_state');
  }
}

export function sharedSession(state, id) {
  validateSharedSessionState(state);
  return state.sharedSessionsV1?.sessions.find(s => s.sessionId === id) ?? null;
}

// Used only with a bounded principal minted by the trusted gateway. In particular
// host:true is never decoded from public JSON or returned by an identity verifier.
export function sharedSessionAuthorize(p, command, state) {
  const {kind,args} = command;
  if (!record(args) || !sessionId(args.sessionId)) return false;
  const s = sharedSession(state,args.sessionId);
  if (p.host === true) {
    if (!HOST_WRITES.includes(kind) || !sessionId(p.tenant) || !revision(p.now)) return false;
    return kind === 'session.host-register' ? !s || s.tenant === p.tenant : s?.tenant === p.tenant;
  }
  if (!SESSION_WRITES.includes(kind) || !validAuth(p) || args.connectionId !== p.connectionId || args.incarnationId !== s?.incarnationId
      || s?.tenant !== p.tenant || s.revoked.includes(p.id) || !permission(p,'observe')) return false;
  if (kind === 'session.join') return true;
  if (!member(s,p)) return false;
  if (['session.consent','session.revoke','session.restore'].includes(kind)) return isOwner(s,p);
  if (kind === 'session.leave') return true;
  if (kind === 'session.release') return permission(p,'control') || isOwner(s,p);
  return permission(p,'control');
}

function local(s, cancelRequests = false) {
  if (s.authorityRevision === Number.MAX_SAFE_INTEGER) return false;
  s.controller = {kind:'local'};
  s.authorityRevision++;
  if (cancelRequests) for (const m of s.members) m.request = null;
  return true;
}
function receipt(s, kind, cause) {
  return {ok:true, sessionId:s.sessionId, incarnationId:s.incarnationId, sessionRevision:s.revision,
    authorityRevision:s.authorityRevision, controller:s.controller.kind, operation:kind,
    ...(cause === undefined ? {} : {cause})};
}
const fail = () => ({ok:false});

export function sharedSessionTransition(state, kind, a, p) {
  // Repeat policy checks in the pure reducer; callers cannot accidentally attach
  // this transition to a permissive store authorizer and gain extra operations.
  if (!sharedSessionAuthorize(p,{kind,args:a},state)) return fail();
  let s = sharedSession(state,a.sessionId);
  if (kind === 'session.host-register') {
    if (![a.targetId,a.ownerId,a.incarnationId].every(sessionId)) return fail();
    if (!s) {
      if (!Object.hasOwn(state,'sharedSessionsV1')) state.sharedSessionsV1 = {sessions:[]};
      if (state.sharedSessionsV1.sessions.length >= SESSION_LIMITS.sessions) return fail();
      s = {sessionId:a.sessionId,tenant:p.tenant,targetId:a.targetId,ownerId:a.ownerId,incarnationId:a.incarnationId,revision:1,
        authorityRevision:1,controller:{kind:'local'},members:[],revoked:[]};
      state.sharedSessionsV1.sessions.push(s);
      return receipt(s,kind);
    }
    if (s.targetId !== a.targetId || s.ownerId !== a.ownerId || s.incarnationId === a.incarnationId || s.revision === Number.MAX_SAFE_INTEGER
        || !local(s)) return fail();
    s.incarnationId = a.incarnationId;
    s.members = [];
    s.revision++;
    return receipt(s,kind);
  }
  if (s.revision === Number.MAX_SAFE_INTEGER) return fail();
  if (p.host === true) {
    if (!HOST_CAUSES.includes(a.cause)) return fail();
    if (kind === 'session.host-stop') {
      if (!local(s,true)) return fail();
    } else if (kind === 'session.host-lost') {
      if (!sessionId(a.lostConnectionId) || !s.members.some(m => m.connectionId === a.lostConnectionId)) return fail();
      if (remote(s) && s.controller.connectionId === a.lostConnectionId && !local(s)) return fail();
      s.members = s.members.filter(m => m.connectionId !== a.lostConnectionId);
    } else if (kind === 'session.host-invalidate') {
      if (!remote(s) || s.authorityRevision !== a.expectedAuthorityRevision || !local(s,true)) return fail();
    } else return fail();
    s.revision++;
    return receipt(s,kind,a.cause);
  }
  if (!revision(a.expectedSessionRevision) || a.expectedSessionRevision !== s.revision) return fail();
  const m = member(s,p);
  if (kind === 'session.join') {
    if (m || s.members.some(other => other.connectionId === p.connectionId)) return fail();
    const previous = s.members.find(other => other.id === p.id);
    if (previous) {
      if (remote(s) && s.controller.participantId === p.id && !local(s)) return fail();
      previous.connectionId = p.connectionId;
      previous.request = null;
    } else {
      if (s.members.length >= SESSION_LIMITS.members) return fail();
      s.members.push({id:p.id,connectionId:p.connectionId,request:null});
    }
  } else if (kind === 'session.request-control') {
    if (!sessionId(a.controlRequestId) || ownsInput(s,p) || m.request?.expiresAt > p.now
        || !revision(p.now + SESSION_LIMITS.requestMs)) return fail();
    m.request = {requestId:a.controlRequestId,expiresAt:Math.min(p.now + SESSION_LIMITS.requestMs,p.expiresAt)};
  } else if (kind === 'session.consent') {
    const target = s.members.find(other => other.id === a.participantId);
    const auth = p.targetAuthorization;
    if (!target || target.request?.requestId !== a.controlRequestId || target.request.expiresAt <= p.now
        || !auth || !validAuth(auth) || auth.now !== p.now || auth.id !== target.id || auth.tenant !== s.tenant
        || auth.connectionId !== target.connectionId || !permission(auth,'observe') || !permission(auth,'control')
        || s.authorityRevision === Number.MAX_SAFE_INTEGER || !revision(p.now + SESSION_LIMITS.leaseMs)) return fail();
    s.authorityRevision++;
    s.controller = {kind:'remote',participantId:target.id,connectionId:target.connectionId,
      leaseUntil:Math.min(p.now + SESSION_LIMITS.leaseMs,auth.expiresAt)};
    target.request = null;
  } else if (kind === 'session.release') {
    if (!remote(s) || (!ownsInput(s,p) && !isOwner(s,p)) || !local(s)) return fail();
  } else if (kind === 'session.leave') {
    if (ownsInput(s,p) && !local(s)) return fail();
    s.members = s.members.filter(other => other !== m);
  } else if (kind === 'session.heartbeat') {
    if (!ownsInput(s,p) || a.expectedAuthorityRevision !== s.authorityRevision || p.now >= s.controller.leaseUntil
        || !revision(p.now + SESSION_LIMITS.leaseMs)) return fail();
    const until = Math.min(p.now + SESSION_LIMITS.leaseMs,p.expiresAt);
    if (until === s.controller.leaseUntil) return fail();
    s.controller.leaseUntil = until;
  } else if (kind === 'session.revoke') {
    if (!sessionId(a.participantId) || a.participantId === s.ownerId || s.revoked.includes(a.participantId)
        || s.revoked.length >= SESSION_LIMITS.revoked) return fail();
    if (remote(s) && s.controller.participantId === a.participantId && !local(s)) return fail();
    s.members = s.members.filter(other => other.id !== a.participantId);
    s.revoked.push(a.participantId);
  } else if (kind === 'session.restore') {
    if (!sessionId(a.participantId) || !s.revoked.includes(a.participantId)) return fail();
    s.revoked = s.revoked.filter(id => id !== a.participantId);
  } else return fail();
  s.revision++;
  return receipt(s,kind);
}

export function projectSharedSession(s, actor) {
  return {sessionId:s.sessionId,targetId:s.targetId,ownerId:s.ownerId,incarnationId:s.incarnationId,revision:s.revision,authorityRevision:s.authorityRevision,
    controller:remote(s) ? {kind:'remote',participantId:s.controller.participantId,leaseUntil:s.controller.leaseUntil} : {kind:'local'},
    participants:s.members.map(m => ({id:m.id,role:remote(s) && s.controller.participantId === m.id ? 'controller' : 'observer'})),
    requests:s.members.filter(m => m.request && (actor === s.ownerId || actor === m.id))
      .map(m => ({participantId:m.id,requestId:m.request.requestId,expiresAt:m.request.expiresAt}))};
}
