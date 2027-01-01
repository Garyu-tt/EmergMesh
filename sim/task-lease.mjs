function stableIdempotencyKey(workUnitId, capabilityRequestId) {
  if (typeof workUnitId !== 'string' || !workUnitId.trim() ||
      typeof capabilityRequestId !== 'string' || !capabilityRequestId.trim())
    throw new TypeError('invalid effect identity');
  return JSON.stringify([workUnitId, capabilityRequestId]);
}

function arrayHas(values, expected) {
  for (let index = 0; index < values.length; index++)
    if (values[index] === expected) return true;
  return false;
}
function arrayHasExactKeys(actualKeys, expectedKeys) {
  if (actualKeys.length !== expectedKeys.length) return false;
  for (let index = 0; index < expectedKeys.length; index++)
    if (!arrayHas(actualKeys, expectedKeys[index])) return false;
  return true;
}
function arraySome(values, predicate) {
  for (let index = 0; index < values.length; index++)
    if (predicate(values[index], index, values)) return true;
  return false;
}

function sameTuple(record, token) {
  if (!record || !token || typeof token !== 'object') return false;
  try {
    if (Array.isArray(token)) return false;
    const prototype = Object.getPrototypeOf(token);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const descriptors = Object.getOwnPropertyDescriptors(token);
    const keys = ['workUnitId', 'digest', 'leaseId', 'fencingToken', 'stateRevision'];
    const actualKeys = Reflect.ownKeys(descriptors);
    if (!arrayHasExactKeys(actualKeys, keys)) return false;
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      const key = keys[keyIndex];
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.enumerable !== true || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return false;
    }
    return descriptors.workUnitId.value === record.workUnitId &&
      descriptors.digest.value === record.digest &&
      descriptors.leaseId.value === record.leaseId &&
      descriptors.fencingToken.value === record.fencingToken &&
      descriptors.stateRevision.value === record.stateRevision;
  } catch {
    return false;
  }
}


function sameTupleFenced(record, token) {
  // Inspecting a caller-supplied token can execute Proxy traps. A matching
  // tuple is not sufficient if those traps re-entered and changed the record.
  const revision = record.stateRevision;
  const matches = sameTuple(record, token);
  return matches && record.stateRevision === revision;
}
function canonicalReceiptId(value) {
  return typeof value === 'string' && value.length > 0 &&
    value === value.trim() && value.normalize('NFC') === value &&
    !/[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

function ownReconciliationReceipt(input) {
  if (!input || typeof input !== 'object') return null;
  try {
    if (Array.isArray(input)) return null;
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = ['capabilityRequestId', 'receiptId'];
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const actualKeys = Reflect.ownKeys(descriptors);
    if (!arrayHasExactKeys(actualKeys, keys)) return null;
    const result = Object.create(null);
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      const key = keys[keyIndex];
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.enumerable !== true ||
          !Object.prototype.hasOwnProperty.call(descriptor, 'value') ||
          !canonicalReceiptId(descriptor.value)) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function ownDataInput(input) {
  if (!input || typeof input !== 'object') return null;
  try {
    if (Array.isArray(input)) return null;
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = ['workUnitId','digest','tenantId','agentPassportId','passportRevision','grantId','policyRevision','deadline','maxAttempts'];
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const actualKeys = Reflect.ownKeys(descriptors);
    if (!arrayHasExactKeys(actualKeys, keys)) return null;
    const result = Object.create(null);
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      const key = keys[keyIndex];
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.enumerable !== true || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function createTaskLeaseStoreInternal({clock, authorize = () => true, leaseMs = 1000, initialFencingTokenForTests = 0, initialStateRevisionForTests = 0} = {}) {
  if (typeof clock !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 ||
      !Number.isSafeInteger(initialFencingTokenForTests) || initialFencingTokenForTests < 0 ||
      !Number.isSafeInteger(initialStateRevisionForTests) || initialStateRevisionForTests < 0)
    throw new TypeError('clock, positive leaseMs and non-negative safe test seeds are required');
  function readNow() {
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0)
      throw new RangeError('clock must return a non-negative safe integer');
    return now;
  }
  function boundedExpiry(now, deadline) {
    return now + Math.min(leaseMs, deadline - now);
  }
  const records = new Map();
  let leaseSequence = 0;

  function snapshot(record) {
    return Object.freeze({...record, receipts:Object.freeze(record.receipts.map(x=>Object.freeze({...x})))});
  }

  function enqueue(input) {
    const data = ownDataInput(input);
    if (!data ||
        !['workUnitId','tenantId','agentPassportId','grantId'].every(k => canonicalReceiptId(data[k])) ||
        typeof data.digest !== 'string' || !data.digest.trim() ||
        !Number.isSafeInteger(data.deadline) ||
        !Number.isSafeInteger(data.maxAttempts) || data.maxAttempts < 1 ||
        !Number.isSafeInteger(data.passportRevision) || data.passportRevision < 0 ||
        !Number.isSafeInteger(data.policyRevision) || data.policyRevision < 0)
      throw new TypeError('invalid WorkUnit lease descriptor');
    const now = readNow();
    if (data.deadline <= now)
      throw new TypeError('invalid WorkUnit lease descriptor');
    if (records.has(data.workUnitId)) throw new Error('work_unit_exists');
    const record = {
      workUnitId: data.workUnitId, digest: data.digest, tenantId: data.tenantId,
      agentPassportId: data.agentPassportId, passportRevision: data.passportRevision,
      grantId: data.grantId, policyRevision: data.policyRevision,
      deadline: data.deadline, maxAttempts: data.maxAttempts,
      attempt: 0, fencingToken: initialFencingTokenForTests, leaseId: null, holderId: null,
      expiresAt: null, state: 'queued', stateRevision: initialStateRevisionForTests, receipts: []
    };
    records.set(data.workUnitId, record);
    return snapshot(record);
  }

  function current(id) {
    const record = records.get(id);
    if (!record) throw new Error('work_unit_not_found');
    return record;
  }

  function canAdvanceRevision(record) {
    return record.stateRevision < Number.MAX_SAFE_INTEGER;
  }

  function authorized(record, phase) {
    try { return authorize(snapshot(record), phase) === true; }
    catch { return false; }
  }

  function token(record) {
    return Object.freeze({
      workUnitId: record.workUnitId, digest: record.digest, leaseId: record.leaseId,
      fencingToken: record.fencingToken, stateRevision: record.stateRevision
    });
  }

  function acquire(id, holderId, expectedRevision) {
    const r = current(id);
    if (!canonicalReceiptId(holderId))
      return {ok:false,reason:'invalid_holder'};
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      return {ok:false,reason:'stale_revision'};
    const clockRevision = r.stateRevision;
    const now = readNow();
    if (r.stateRevision !== clockRevision || r.stateRevision !== expectedRevision)
      return {ok:false, reason:'stale_revision'};
    if (!arrayHas(['queued','retry_wait'], r.state)) return {ok:false, reason:'not_queued'};
    if (now >= r.deadline) return {ok:false, reason:'deadline_expired'};
    if (r.attempt >= r.maxAttempts) return {ok:false, reason:'attempts_exhausted'};
    if (r.fencingToken >= Number.MAX_SAFE_INTEGER) {
      // Never wrap or reuse a fencing epoch. Make this generation terminal;
      // if the diagnostic revision is itself exhausted, leave it unchanged.
      r.state = 'fencing_exhausted';
      r.leaseId = null;
      r.holderId = null;
      r.expiresAt = null;
      if (r.stateRevision < Number.MAX_SAFE_INTEGER) r.stateRevision++;
      return {ok:false, reason:'fencing_exhausted'};
    }
    // A successful acquire or denial must advance the revision. Refuse before
    // invoking policy or mutating the record when no safe revision remains.
    if (r.stateRevision >= Number.MAX_SAFE_INTEGER)
      return {ok:false, reason:'state_revision_exhausted'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r, 'acquire');
    if (r.stateRevision !== authorizationRevision) return {ok:false,reason:'stale_revision'};
    if (!permitted) { r.state='denied'; r.stateRevision++; return {ok:false,reason:'denied'}; }
    r.attempt++;
    r.fencingToken++;
    r.leaseId = 'lease-' + (++leaseSequence);
    r.holderId = holderId;
    r.expiresAt = boundedExpiry(now, r.deadline);
    r.state = 'leased';
    r.stateRevision++;
    return {ok:true, lease:snapshot(r), token:token(r)};
  }

  function transition(id, supplied, from, to, phase) {
    const r = current(id);
    if (!sameTupleFenced(r, supplied)) return {ok:false,reason:'stale_fence'};
    const clockRevision = r.stateRevision;
    const now = readNow();
    if (r.stateRevision !== clockRevision) return {ok:false,reason:'stale_fence'};
    if (now >= r.expiresAt || now >= r.deadline) return {ok:false,reason:'lease_expired'};
    if (r.state !== from) return {ok:false,reason:'invalid_state'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r, phase);
    if (r.stateRevision !== authorizationRevision) return {ok:false,reason:'stale_fence'};
    if (!permitted) { r.state='denied'; r.stateRevision++; return {ok:false,reason:'denied'}; }
    r.state=to;
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r)};
  }

  function start(id, supplied) { return transition(id,supplied,'leased','running','start'); }

  function renew(id, supplied, expectedExpiry) {
    const r=current(id);
    if (!sameTupleFenced(r, supplied)) return {ok:false,reason:'stale_fence'};
    const clockRevision = r.stateRevision;
    const now=readNow();
    if (r.stateRevision !== clockRevision) return {ok:false,reason:'stale_fence'};
    if (r.state!=='leased' && r.state!=='running') return {ok:false,reason:'invalid_state'};
    if (now>=r.expiresAt || now>=r.deadline || r.expiresAt!==expectedExpiry)
      return {ok:false,reason:'lease_expired_or_stale'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r,'renew');
    if (r.stateRevision !== authorizationRevision) return {ok:false,reason:'stale_fence'};
    if (!permitted) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    r.expiresAt=boundedExpiry(now, r.deadline);
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r)};
  }

  function commitReceipt(id, supplied, capabilityRequestId, receiptId) {
    const r=current(id);
    if (!sameTupleFenced(r, supplied)) return {ok:false,reason:'stale_fence'};
    if (!canonicalReceiptId(capabilityRequestId) || !canonicalReceiptId(receiptId))
      return {ok:false,reason:'invalid_receipt'};
    const clockRevision = r.stateRevision;
    const now = readNow();
    if (r.stateRevision !== clockRevision) return {ok:false,reason:'stale_fence'};
    if (r.state!=='running' || now>=r.expiresAt || now>=r.deadline)
      return {ok:false,reason:'lease_expired_or_not_running'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r,'effect');
    if (r.stateRevision !== authorizationRevision) return {ok:false,reason:'stale_fence'};
    if (!permitted) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    const key=stableIdempotencyKey(r.workUnitId,capabilityRequestId);
    if (arraySome(r.receipts, x=>x.key===key)) return {ok:false,reason:'duplicate_effect'};
    if (typeof receiptId!=='string' || !receiptId.trim()) return {ok:false,reason:'invalid_receipt'};
    r.receipts.push(Object.freeze({key,receiptId}));
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r),idempotencyKey:key};
  }

  function ownStringArray(input) {
  if (!input || typeof input !== 'object') return null;
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return null;
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const length = descriptors.length?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > 4096) return null;
    const actualKeys = Reflect.ownKeys(descriptors);
    if (actualKeys.length !== length + 1 || !arrayHas(actualKeys, 'length')) return null;
    const result = [];
    for (let index = 0; index < length; index++) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || descriptor.enumerable !== true ||
          !Object.prototype.hasOwnProperty.call(descriptor, 'value') ||
          !canonicalReceiptId(descriptor.value)) return null;
      result.push(descriptor.value);
    }
    return result;
  } catch {
    return null;
  }
}

function complete(id, supplied, requiredCapabilityRequestIds = []) {
    const r=current(id);
    if (!sameTupleFenced(r, supplied)) return {ok:false,reason:'stale_fence'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    // Array inspection can execute caller-controlled Proxy traps. Fence it
    // before allowing validation to influence the completion decision.
    const inputRevision = r.stateRevision;
    const requiredIds = ownStringArray(requiredCapabilityRequestIds);
    if (r.stateRevision !== inputRevision || r.state !== 'running')
      return {ok:false,reason:'stale_fence'};
    if (!requiredIds) return {ok:false,reason:'invalid_required_effects'};
    const clockRevision = r.stateRevision;
    const now = readNow();
    if (r.stateRevision !== clockRevision) return {ok:false,reason:'stale_fence'};
    if (r.state!=='running' || now>=r.expiresAt || now>=r.deadline)
      return {ok:false,reason:'lease_expired_or_not_running'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r,'complete');
    if (r.stateRevision !== authorizationRevision) return {ok:false,reason:'stale_fence'};
    if (!permitted) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    const committed=new Set(r.receipts.map(x=>x.key));
    if (arraySome(requiredIds, x=>!committed.has(stableIdempotencyKey(r.workUnitId,x))))
      return {ok:false,reason:'missing_verified_receipt'};
    r.state='succeeded'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function cancel(id, expectedRevision) {
    const r=current(id);
    if (r.stateRevision!==expectedRevision) return {ok:false,reason:'stale_revision'};
    if (arrayHas(['succeeded','failed','cancelled','denied','expired','fencing_exhausted'], r.state))
      return {ok:false,reason:'terminal'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r, 'cancel');
    // Authorization is injected code and may re-enter the store. Never apply
    // either an allow or deny decision to a record that changed during policy evaluation.
    if (r.stateRevision!==authorizationRevision) return {ok:false,reason:'stale_revision'};
    if (!permitted) return {ok:false,reason:'denied'};
    if (arrayHas(['succeeded','failed','cancelled','denied','expired','fencing_exhausted'], r.state))
      return {ok:false,reason:'terminal'};
    r.state='cancelled'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function expire(id) {
    const r=current(id);
    if (!arrayHas(['leased','running'], r.state))
      return {ok:false,reason:'not_expired'};
    const clockRevision = r.stateRevision;
    const now = readNow();
    // The injected clock may re-enter the store and renew or otherwise move
    // this WorkUnit. A changed revision takes precedence over the sampled
    // expiry comparison: the outer expiry must not classify a renewed lease
    // as merely not-yet-expired using a stale observation.
    if (r.stateRevision !== clockRevision) return {ok:false,reason:'stale_revision'};
    if (now<r.expiresAt) return {ok:false,reason:'not_expired'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};
    r.state='expired'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function reconcileRetry(id, expectedRevision, outcome, retryAllowed, reconciliation = null) {
    const r=current(id);
    if (r.state!=='expired' || r.stateRevision!==expectedRevision)
      return {ok:false,reason:'stale_or_not_expired'};
    if (outcome!=='no_effect' && outcome!=='effect_confirmed')
      return {ok:false,reason:'uncertain_outcome'};
    if (!canAdvanceRevision(r)) return {ok:false,reason:'state_revision_exhausted'};

    let receipt = null;
    let receiptKey = null;
    if (outcome==='effect_confirmed') {
      // Receipt validation invokes caller-controlled Proxy traps. Treat them
      // as re-entrant code just like the authorization callback and fence any
      // nested WorkUnit transition before policy evaluation.
      const receiptValidationRevision = r.stateRevision;
      receipt = ownReconciliationReceipt(reconciliation);
      if (r.stateRevision !== receiptValidationRevision || r.state !== 'expired')
        return {ok:false,reason:'stale_or_not_expired'};
      if (!receipt) return {ok:false,reason:'verified_receipt_required'};
      receiptKey=stableIdempotencyKey(r.workUnitId,receipt.capabilityRequestId);
      if (arraySome(r.receipts, x=>x.key===receiptKey))
        return {ok:false,reason:'duplicate_effect'};
    }

    // Reconciliation changes durable execution state just like acquire,
    // complete and cancel. Treat the policy callback as re-entrant code:
    // never apply its decision to a WorkUnit changed while it was running.
    const authorizationRevision = r.stateRevision;
    const permitted = authorized(r, 'reconcile');
    if (r.stateRevision !== authorizationRevision || r.state !== 'expired')
      return {ok:false,reason:'stale_or_not_expired'};
    if (!permitted) return {ok:false,reason:'denied'};

    if (outcome==='effect_confirmed') {
      r.receipts.push(Object.freeze({key:receiptKey,receiptId:receipt.receiptId}));
      r.state='succeeded'; r.stateRevision++;
      return {ok:true,lease:snapshot(r)};
    }
    if (retryAllowed!==true || r.attempt>=r.maxAttempts) {
      r.state='failed'; r.stateRevision++;
      return {ok:false,reason:'retry_not_permitted',lease:snapshot(r)};
    }
    const clockRevision = r.stateRevision;
    const now = readNow();
    if (r.stateRevision !== clockRevision || r.state !== 'expired')
      return {ok:false,reason:'stale_or_not_expired'};
    if (now>=r.deadline) {
      r.state='failed'; r.stateRevision++;
      return {ok:false,reason:'retry_not_permitted',lease:snapshot(r)};
    }
    r.state='retry_wait'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function inspect(id) { return snapshot(current(id)); }
  return Object.freeze({enqueue,acquire,start,renew,commitReceipt,complete,cancel,expire,reconcileRetry,inspect});
}

export function createTaskLeaseStore({clock, authorize = () => true, leaseMs = 1000} = {}) {
  return createTaskLeaseStoreInternal({clock, authorize, leaseMs});
}

export function runTaskLeaseTests() {
  const tests=[];
  let now=100;
  let allowed=true;
  let lastAuthorizationPhase=null;
  let authorizationCalls=0;
  const store=createTaskLeaseStore({
    clock:()=>now, leaseMs:10,
    authorize:(_record,phase)=>{authorizationCalls++;lastAuthorizationPhase=phase;return allowed;}
  });
  const base={workUnitId:'wu-1',digest:'sha256:abc',tenantId:'tenant-a',agentPassportId:'agent-a',
    passportRevision:1,grantId:'grant-a',policyRevision:4,deadline:100,maxAttempts:3};
  // Use a deadline beyond the injected current time.
  base.deadline=1000;
  const publicSeedProbe=createTaskLeaseStore({
    clock:()=>now, leaseMs:10,
    initialFencingTokenForTests:Number.MAX_SAFE_INTEGER,
    initialStateRevisionForTests:Number.MAX_SAFE_INTEGER
  });
  publicSeedProbe.enqueue({...base,workUnitId:'wu-public-seed-ignored'});
  const publicSeedSnapshot=publicSeedProbe.inspect('wu-public-seed-ignored');
  tests.push(['public TaskLease factory ignores private test seeds',
    publicSeedSnapshot.fencingToken===0 && publicSeedSnapshot.stateRevision===0]);
  let invalidInputClockCalls = 0;
  const invalidInputStore = createTaskLeaseStore({clock:()=>{invalidInputClockCalls++;return now;}});
  const revokedInput = Proxy.revocable({...base},{});
  revokedInput.revoke();
  let invalidInputRejected = false;
  try { invalidInputStore.enqueue(revokedInput.proxy); }
  catch (error) { invalidInputRejected = error instanceof TypeError; }
  tests.push(['enqueue rejects revoked Proxy before reading clock',
    invalidInputRejected && invalidInputClockCalls === 0]);
  let enqueueGetterCalled=false;
  const accessorInput={...base};
  Object.defineProperty(accessorInput,'workUnitId',{enumerable:true,get(){enqueueGetterCalled=true;throw new Error('input getter executed');}});
  let accessorInputRejected=false;
  try { store.enqueue(accessorInput); } catch (error) { accessorInputRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects accessor input without invoking getter',accessorInputRejected&&!enqueueGetterCalled]);
  let inputGetTrapCalled=false;
  const getTrapInput=new Proxy({...base,workUnitId:'wu-get-trap'},{get(){inputGetTrapCalled=true;throw new Error('input get trap executed');}});
  let getTrapInputAccepted=false;
  try { getTrapInputAccepted=store.enqueue(getTrapInput).workUnitId==='wu-get-trap'; } catch {}
  tests.push(['enqueue uses detached identifier without invoking Proxy get trap',getTrapInputAccepted&&!inputGetTrapCalled]);
  for (const invalidNow of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalidClockStore=createTaskLeaseStore({clock:()=>invalidNow});
    let invalidClockRejected=false;
    try { invalidClockStore.enqueue(base); } catch (error) { invalidClockRejected=error instanceof RangeError; }
    tests.push(['invalid clock value rejected: '+String(invalidNow),invalidClockRejected]);
  }
  let clockCalls=0;
  const clockStore=createTaskLeaseStore({clock:()=>{clockCalls++;return 100;}});
  clockStore.enqueue({...base,workUnitId:'wu-clock'});
  tests.push(['enqueue samples clock exactly once',clockCalls===1]);
  const hostileInput=new Proxy({...base,workUnitId:'wu-hostile'},{ownKeys(){throw new Error('input ownKeys trap executed');}});
  let hostileInputRejected=false;
  try { store.enqueue(hostileInput); } catch (error) { hostileInputRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects throwing Proxy descriptors without leaking exception',hostileInputRejected]);
  const revokedEnqueuePair=Proxy.revocable({...base,workUnitId:'wu-revoked-enqueue'}, {});
  revokedEnqueuePair.revoke();
  let revokedEnqueueRejected=false;
  try { store.enqueue(revokedEnqueuePair.proxy); } catch (error) { revokedEnqueueRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects revoked Proxy without leaking reflection exception',revokedEnqueueRejected]);
  const acquireInputClockCalls = {clock:0, authorize:0};
  const acquireInputStore = createTaskLeaseStore({
    clock:()=>{acquireInputClockCalls.clock++;return now;},
    authorize:()=>{acquireInputClockCalls.authorize++;return true;}
  });
  acquireInputStore.enqueue({...base,workUnitId:'wu-invalid-acquire-input'});
  acquireInputClockCalls.clock=0;
  acquireInputClockCalls.authorize=0;
  const acquireInputBefore=acquireInputStore.inspect('wu-invalid-acquire-input');
  const invalidHolderResult=acquireInputStore.acquire('wu-invalid-acquire-input',{},0);
  const invalidHolderAfter=acquireInputStore.inspect('wu-invalid-acquire-input');
  tests.push(['acquire rejects invalid holder before clock or authorization without mutation',
    invalidHolderResult.reason==='invalid_holder' &&
    acquireInputClockCalls.clock===0 && acquireInputClockCalls.authorize===0 &&
    invalidHolderAfter.state===acquireInputBefore.state &&
    invalidHolderAfter.stateRevision===acquireInputBefore.stateRevision &&
    invalidHolderAfter.attempt===acquireInputBefore.attempt]);
  const invalidRevisionResult=acquireInputStore.acquire('wu-invalid-acquire-input','worker-valid',-1);
  tests.push(['acquire rejects invalid expected revision before clock or authorization',
    invalidRevisionResult.reason==='stale_revision' &&
    acquireInputClockCalls.clock===0 && acquireInputClockCalls.authorize===0]);
  for (const invalidHolder of [' worker-padded ', 'worker-\u0085-id', 'worker-\u007f-id']) {
    const result=acquireInputStore.acquire('wu-invalid-acquire-input',invalidHolder,0);
    tests.push(['acquire rejects non-canonical holder identity without side effects: '+JSON.stringify(invalidHolder),
      result.reason==='invalid_holder' && acquireInputClockCalls.clock===0 && acquireInputClockCalls.authorize===0 &&
      acquireInputStore.inspect('wu-invalid-acquire-input').stateRevision===acquireInputBefore.stateRevision]);
  }
  const identityClockCalls={clock:0,authorize:0};
  const identityStore=createTaskLeaseStore({
    clock:()=>{identityClockCalls.clock++;return now;},
    authorize:()=>{identityClockCalls.authorize++;return true;}
  });
  for (const field of ['workUnitId','tenantId','agentPassportId','grantId']) {
    for (const invalidId of ['Cafe\u0301','line\u2028separator','paragraph\u2029separator',
                             'format\u200bcontrol','surrogate\ud800']) {
      const invalidIdentity={...base,[field]:invalidId};
      let rejected=false;
      try { identityStore.enqueue(invalidIdentity); } catch (error) { rejected=error instanceof TypeError; }
      tests.push(['enqueue rejects non-canonical '+field+' '+JSON.stringify(invalidId)+' before side effects',
        rejected && identityClockCalls.clock===0 && identityClockCalls.authorize===0]);
    }
  }
  store.enqueue(base);
  const first=store.acquire('wu-1','worker-a',0);
  tests.push(['first acquire wins',first.ok&&first.lease.fencingToken===1&&first.lease.attempt===1]);
  const revokedTokenPair=Proxy.revocable({...first.token},{});
  revokedTokenPair.revoke();
  const beforeRevokedToken=store.inspect('wu-1');
  let revokedTokenResult=null;
  let revokedTokenThrew=false;
  try { revokedTokenResult=store.start('wu-1',revokedTokenPair.proxy); }
  catch { revokedTokenThrew=true; }
  const afterRevokedToken=store.inspect('wu-1');
  tests.push(['start rejects revoked token Proxy without throwing or mutating lease',
    !revokedTokenThrew && revokedTokenResult?.ok===false && revokedTokenResult.reason==='stale_fence' &&
    afterRevokedToken.state===beforeRevokedToken.state &&
    afterRevokedToken.stateRevision===beforeRevokedToken.stateRevision]);
  const revokedRenewPair=Proxy.revocable({...first.token},{});
  revokedRenewPair.revoke();
  const beforeRevokedRenew=store.inspect('wu-1');
  let revokedRenewResult=null;
  let revokedRenewThrew=false;
  try { revokedRenewResult=store.renew('wu-1',revokedRenewPair.proxy,first.lease.expiresAt); }
  catch { revokedRenewThrew=true; }
  const afterRevokedRenew=store.inspect('wu-1');
  tests.push(['renew rejects revoked token Proxy without throwing or mutating lease',
    !revokedRenewThrew && revokedRenewResult?.ok===false && revokedRenewResult.reason==='stale_fence' &&
    afterRevokedRenew.state===beforeRevokedRenew.state &&
    afterRevokedRenew.stateRevision===beforeRevokedRenew.stateRevision &&
    afterRevokedRenew.expiresAt===beforeRevokedRenew.expiresAt]);
  const transitionTimes=[100,100,109,111];
  let transitionClockCalls=0;
  const transitionClockStore=createTaskLeaseStore({clock:()=>transitionTimes[transitionClockCalls++] ?? 111,leaseMs:10});
  transitionClockStore.enqueue({...base,workUnitId:'wu-clock-transition'});
  const transitionLease=transitionClockStore.acquire('wu-clock-transition','worker-clock',0);
  const transitionStarted=transitionClockStore.start('wu-clock-transition',transitionLease.token);
  tests.push(['transition samples clock once at lease boundary',transitionStarted.ok&&transitionClockCalls===3]);
  const receiptTimes=[100,100,100,109,111];
  let receiptClockCalls=0;
  const receiptClockStore=createTaskLeaseStore({clock:()=>receiptTimes[receiptClockCalls++] ?? 111,leaseMs:10});
  receiptClockStore.enqueue({...base,workUnitId:'wu-clock-receipt'});
  const receiptLease=receiptClockStore.acquire('wu-clock-receipt','worker-receipt',0);
  const receiptStarted=receiptClockStore.start('wu-clock-receipt',receiptLease.token);
  const clockReceipt=receiptClockStore.commitReceipt('wu-clock-receipt',receiptStarted.token,'cap-clock','receipt-clock');
  tests.push(['commitReceipt samples clock once at lease boundary',clockReceipt.ok&&receiptClockCalls===4]);
  let invalidReceiptClockCalls=0;
  let invalidReceiptAuthorizationCalls=0;
  const invalidReceiptStore=createTaskLeaseStore({
    clock:()=>{invalidReceiptClockCalls++;return 100;},
    authorize:()=>{invalidReceiptAuthorizationCalls++;return true;}
  });
  invalidReceiptStore.enqueue({...base,workUnitId:'wu-invalid-receipt-identity'});
  const invalidReceiptLease=invalidReceiptStore.acquire('wu-invalid-receipt-identity','worker-receipt',0);
  const invalidReceiptStarted=invalidReceiptStore.start('wu-invalid-receipt-identity',invalidReceiptLease.token);
  const callsBeforeInvalidReceipt=invalidReceiptClockCalls;
  const authorizationBeforeInvalidReceipt=invalidReceiptAuthorizationCalls;
  for (const [capabilityId, receiptId] of [
    ['cap-e\u0301','receipt-valid'],
    ['cap-valid','receipt-e\u0301'],
    [' cap-padded','receipt-valid'],
    ['cap-valid','receipt-padded '],
    ['cap-\u0085-id','receipt-valid'],
    ['cap-valid','receipt-\u007f-id'],
    ['cap-\u200b-id','receipt-valid'],
    ['cap-valid','receipt-\u202e-id']
  ]) {
    const rejected=invalidReceiptStore.commitReceipt('wu-invalid-receipt-identity',
      invalidReceiptStarted.token,capabilityId,receiptId);
    tests.push(['commitReceipt rejects non-canonical identity before side effects',
      rejected.reason==='invalid_receipt' &&
      invalidReceiptClockCalls===callsBeforeInvalidReceipt &&
      invalidReceiptAuthorizationCalls===authorizationBeforeInvalidReceipt &&
      invalidReceiptStore.inspect('wu-invalid-receipt-identity').receipts.length===0]);
  }
  const completionTimes=[100,100,100,100,109,111];
  let completionClockCalls=0;
  const completionClockStore=createTaskLeaseStore({clock:()=>completionTimes[completionClockCalls++] ?? 111,leaseMs:10});
  completionClockStore.enqueue({...base,workUnitId:'wu-clock-complete'});
  const completionLease=completionClockStore.acquire('wu-clock-complete','worker-complete',0);
  const completionStarted=completionClockStore.start('wu-clock-complete',completionLease.token);
  const completionReceipt=completionClockStore.commitReceipt('wu-clock-complete',completionStarted.token,'cap-complete','receipt-complete');
  const clockCompleted=completionClockStore.complete('wu-clock-complete',completionReceipt.token,[]);
  tests.push(['complete samples clock once at lease boundary',clockCompleted.ok&&completionClockCalls===5]);
  const raced=store.acquire('wu-1','worker-b',0);
  tests.push(['second acquire loses CAS race',!raced.ok&&raced.reason==='stale_revision']);
  let tokenGetterCalled=false;
  const accessorToken={};
  for (const [key,value] of Object.entries(first.token)) {
    if (key === 'workUnitId') Object.defineProperty(accessorToken,key,{enumerable:true,get(){tokenGetterCalled=true;throw new Error('getter executed');}});
    else Object.defineProperty(accessorToken,key,{enumerable:true,value});
  }
  tests.push(['accessor token is rejected without invoking getter',
    !store.start('wu-1',accessorToken).ok && !tokenGetterCalled]);
  let tokenGetTrapCalled=false;
  const getTrapToken=new Proxy(first.token,{get(){tokenGetTrapCalled=true;throw new Error('get trap executed');}});
  const started=store.start('wu-1',getTrapToken);
  tests.push(['proxy get trap is never invoked while validating token',started.ok&&!tokenGetTrapCalled&&started.lease.state==='running']);
  const ownKeysTrapToken=new Proxy(first.token,{ownKeys(){throw new Error('ownKeys trap executed');}});
  tests.push(['throwing ownKeys trap fails closed',!store.start('wu-1',ownKeysTrapToken).ok]);
  const descriptorTrapToken=new Proxy(first.token,{getOwnPropertyDescriptor(){throw new Error('descriptor trap executed');}});
  tests.push(['throwing descriptor trap fails closed',!store.start('wu-1',descriptorTrapToken).ok]);
  const oldToken=first.token;
  now=110;
  const expired=store.expire('wu-1');
  tests.push(['lease expires at exact boundary',expired.ok&&expired.lease.state==='expired']);
  const retried=store.reconcileRetry('wu-1',expired.lease.stateRevision,'no_effect',true);
  tests.push(['known no-effect permits retry',retried.ok&&retried.lease.state==='retry_wait']);

  let reconcileNow=100;
  let reconcilePolicyCalls=0;
  const reconcileDeniedStore=createTaskLeaseStoreInternal({
    clock:()=>reconcileNow, leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile') { reconcilePolicyCalls++; return false; }
      return true;
    }
  });
  reconcileDeniedStore.enqueue({...base,workUnitId:'wu-reconcile-denied-effect'});
  const reconcileDeniedLease=reconcileDeniedStore.acquire(
    'wu-reconcile-denied-effect','worker-reconcile-denied',0);
  const reconcileDeniedStart=reconcileDeniedStore.start(
    'wu-reconcile-denied-effect',reconcileDeniedLease.token);
  reconcileNow=110;
  const reconcileDeniedExpiry=reconcileDeniedStore.expire('wu-reconcile-denied-effect');
  const reconcileDeniedBefore=reconcileDeniedStore.inspect('wu-reconcile-denied-effect');
  const deniedConfirmedEffect=reconcileDeniedStore.reconcileRetry(
    'wu-reconcile-denied-effect',reconcileDeniedExpiry.lease.stateRevision,
    'effect_confirmed',false,{capabilityRequestId:'cap-reconcile-denied',receiptId:'receipt-reconcile-denied'});
  const reconcileDeniedAfter=reconcileDeniedStore.inspect('wu-reconcile-denied-effect');
  tests.push(['reconciliation authorization denial cannot commit a confirmed effect', 
    reconcileDeniedStart.ok && reconcileDeniedExpiry.ok &&
    deniedConfirmedEffect.reason==='denied' && reconcilePolicyCalls===1 &&
    reconcileDeniedAfter.state==='expired' &&
    reconcileDeniedAfter.stateRevision===reconcileDeniedBefore.stateRevision &&
    reconcileDeniedAfter.attempt===reconcileDeniedBefore.attempt &&
    reconcileDeniedAfter.receipts.length===0]);

  reconcileDeniedStore.enqueue({...base,workUnitId:'wu-reconcile-denied-retry'});
  const deniedRetryLease=reconcileDeniedStore.acquire(
    'wu-reconcile-denied-retry','worker-reconcile-retry',0);
  reconcileDeniedStore.start('wu-reconcile-denied-retry',deniedRetryLease.token);
  reconcileNow=120;
  const deniedRetryExpiry=reconcileDeniedStore.expire('wu-reconcile-denied-retry');
  const deniedRetryBefore=reconcileDeniedStore.inspect('wu-reconcile-denied-retry');
  const deniedRetry=reconcileDeniedStore.reconcileRetry(
    'wu-reconcile-denied-retry',deniedRetryExpiry.lease.stateRevision,'no_effect',true);
  const deniedRetryAfter=reconcileDeniedStore.inspect('wu-reconcile-denied-retry');
  tests.push(['reconciliation authorization denial cannot schedule a retry',
    deniedRetry.reason==='denied' && reconcilePolicyCalls===2 &&
    deniedRetryAfter.state==='expired' &&
    deniedRetryAfter.stateRevision===deniedRetryBefore.stateRevision &&
    deniedRetryAfter.attempt===deniedRetryBefore.attempt &&
    deniedRetryAfter.receipts.length===0]);
  const second=store.acquire('wu-1','worker-b',retried.lease.stateRevision);
  tests.push(['retry allocates greater fence',second.ok&&second.lease.fencingToken===2&&second.lease.attempt===2]);
  tests.push(['stale worker cannot start',!store.start('wu-1',oldToken).ok]);
  const secondStart=store.start('wu-1',second.token);
  tests.push(['new worker starts',secondStart.ok]);
  const staleEffect=store.commitReceipt('wu-1',oldToken,'cap-stale','receipt-stale');
  tests.push(['stale worker cannot commit an effect after retry',
    !staleEffect.ok && staleEffect.reason==='stale_fence' && store.inspect('wu-1').receipts.length===0]);
  const completionBefore=store.inspect('wu-1');
  const staleCompletion=store.complete('wu-1',oldToken,['cap-stale']);
  const completionAfter=store.inspect('wu-1');
  tests.push(['stale worker cannot complete after retry',
    !staleCompletion.ok && staleCompletion.reason==='stale_fence' &&
    completionAfter.state==='running' && completionAfter.receipts.length===0 &&
    completionAfter.stateRevision===completionBefore.stateRevision &&
    completionAfter.fencingToken===completionBefore.fencingToken]);
  const renewalBefore=store.inspect('wu-1');
  const staleRenewal=store.renew('wu-1',oldToken,first.lease.expiresAt);
  const renewalAfter=store.inspect('wu-1');
  tests.push(['stale worker cannot renew after retry',
    !staleRenewal.ok && staleRenewal.reason==='stale_fence' &&
    renewalAfter.state==='running' &&
    renewalAfter.stateRevision===renewalBefore.stateRevision &&
    renewalAfter.expiresAt===renewalBefore.expiresAt &&
    renewalAfter.fencingToken===renewalBefore.fencingToken]);
  const cancelBefore=store.inspect('wu-1');
  const authorizationCallsBeforeStaleCancel=authorizationCalls;
  const staleCancel=store.cancel('wu-1',first.lease.stateRevision);
  const cancelAfter=store.inspect('wu-1');
  tests.push(['stale pre-retry revision cannot cancel replacement worker or invoke policy',
    !staleCancel.ok && staleCancel.reason==='stale_revision' &&
    authorizationCalls===authorizationCallsBeforeStaleCancel &&
    cancelAfter.state==='running' && cancelAfter.stateRevision===cancelBefore.stateRevision &&
    cancelAfter.expiresAt===cancelBefore.expiresAt &&
    cancelAfter.receipts.length===cancelBefore.receipts.length &&
    cancelAfter.fencingToken===cancelBefore.fencingToken]);
  const cancelDeniedBefore=store.inspect('wu-1');
  allowed=false;
  const deniedCancel=store.cancel('wu-1',cancelDeniedBefore.stateRevision,true);
  allowed=true;
  const cancelDeniedAfter=store.inspect('wu-1');
  tests.push(['unauthorized cancellation preserves active lease state',
    !deniedCancel.ok && deniedCancel.reason==='denied' &&
    cancelDeniedAfter.state===cancelDeniedBefore.state &&
    cancelDeniedAfter.stateRevision===cancelDeniedBefore.stateRevision &&
    cancelDeniedAfter.expiresAt===cancelDeniedBefore.expiresAt &&
    cancelDeniedAfter.fencingToken===cancelDeniedBefore.fencingToken &&
    cancelDeniedAfter.receipts.length===cancelDeniedBefore.receipts.length]);
  const effect=store.commitReceipt('wu-1',secondStart.token,'cap-1','receipt-1');
  tests.push(['effect receipt commits with stable key',effect.ok&&effect.idempotencyKey==='["wu-1","cap-1"]']);
  let receiptArrayMutationRejected=false;
  let receiptRecordMutationRejected=false;
  try { effect.lease.receipts.push({key:'forged',receiptId:'forged'}); } catch { receiptArrayMutationRejected=true; }
  try { effect.lease.receipts[0].receiptId='forged'; } catch { receiptRecordMutationRejected=true; }
  const committedReceiptAfterSnapshotMutation=store.inspect('wu-1').receipts[0];
  tests.push(['lease snapshot receipt array and records are immutable copies',
    receiptArrayMutationRejected && receiptRecordMutationRejected &&
    Object.isFrozen(effect.lease.receipts) && Object.isFrozen(effect.lease.receipts[0]) &&
    effect.lease.receipts[0]!==committedReceiptAfterSnapshotMutation &&
    committedReceiptAfterSnapshotMutation.receiptId==='receipt-1' &&
    store.inspect('wu-1').receipts.length===1]);
  tests.push(['duplicate effect receipt rejected',!store.commitReceipt('wu-1',effect.token,'cap-1','receipt-2').ok]);
  tests.push(['same capability key independent of attempt',stableIdempotencyKey('wu-1','cap-1')==='["wu-1","cap-1"]']);
  const collisionLeft=stableIdempotencyKey('wu:a','b');
  const collisionRight=stableIdempotencyKey('wu','a:b');
  tests.push(['idempotency tuple prevents delimiter collision',collisionLeft!==collisionRight]);
  const escapedParts=JSON.parse(stableIdempotencyKey('wu"\\\\snow','cap:\\\\'));
  tests.push(['idempotency tuple preserves escaped components',
    escapedParts[0]==='wu"\\\\snow' && escapedParts[1]==='cap:\\\\']);
  const cancel=store.cancel('wu-1',effect.lease.stateRevision);
  tests.push(['authorized cancellation is terminal',cancel.ok&&cancel.lease.state==='cancelled']);
  const cancelledSnapshot=store.inspect('wu-1');
  tests.push(['prior receipt snapshot remains stable after later cancellation',
    effect.lease.state==='running' && effect.lease.stateRevision===cancelledSnapshot.stateRevision-1 &&
    effect.lease.receipts.length===1 && effect.lease.receipts[0].receiptId==='receipt-1' &&
    effect.lease.receipts[0]!==cancelledSnapshot.receipts[0] &&
    cancelledSnapshot.state==='cancelled' && cancelledSnapshot.receipts[0].receiptId==='receipt-1']);
  tests.push(['cancellation consults injected policy phase',lastAuthorizationPhase==='cancel']);
  const terminalRevision=cancel.lease.stateRevision;
  const terminalToken=cancel.lease.fencingToken;
  const repeatedCancel=store.cancel('wu-1',terminalRevision);
  const afterRepeatedCancel=store.inspect('wu-1');
  tests.push(['repeated cancellation is terminal and side-effect free',
    !repeatedCancel.ok && repeatedCancel.reason==='terminal' &&
    afterRepeatedCancel.state==='cancelled' &&
    afterRepeatedCancel.stateRevision===terminalRevision &&
    afterRepeatedCancel.fencingToken===terminalToken &&
    afterRepeatedCancel.receipts.length===cancel.lease.receipts.length]);
  const terminalSnapshotBeforeStaleCancel=store.inspect('wu-1');
  const staleTerminalCancel=store.cancel('wu-1',terminalRevision-1);
  const afterStaleTerminalCancel=store.inspect('wu-1');
  tests.push(['stale revision cannot rewrite terminal cancellation',
    !staleTerminalCancel.ok && staleTerminalCancel.reason==='stale_revision' &&
    JSON.stringify(afterStaleTerminalCancel)===JSON.stringify(terminalSnapshotBeforeStaleCancel) &&
    afterStaleTerminalCancel.state==='cancelled' &&
    afterStaleTerminalCancel.stateRevision===terminalRevision &&
    afterStaleTerminalCancel.fencingToken===terminalToken]);
  tests.push(['terminal state cannot be reopened',!store.acquire('wu-1','worker-c',cancel.lease.stateRevision).ok]);
  store.enqueue({...base,workUnitId:'wu-2',tenantId:'tenant-b'});
  allowed=false;
  const denied=store.acquire('wu-2','worker-x',0);
  tests.push(['revoked authorization denies acquisition',!denied.ok&&store.inspect('wu-2').state==='denied']);
  allowed=true;
  store.enqueue({...base,workUnitId:'wu-3'});
  let exhaustedFenceAuthorizations=0;
  const exhaustedFenceStore=createTaskLeaseStoreInternal({clock:()=>100,leaseMs:10,
    authorize:()=>{exhaustedFenceAuthorizations++;return true;},
    initialFencingTokenForTests:Number.MAX_SAFE_INTEGER});
  exhaustedFenceStore.enqueue({...base,workUnitId:'wu-fencing-exhausted',deadline:200});
  const exhaustedFence=exhaustedFenceStore.acquire('wu-fencing-exhausted','worker-exhausted',0);
  const exhaustedFenceAfter=exhaustedFenceStore.inspect('wu-fencing-exhausted');
  const exhaustedFenceRetry=exhaustedFenceStore.acquire('wu-fencing-exhausted','worker-retry',exhaustedFenceAfter.stateRevision);
  const exhaustedFenceCancel=exhaustedFenceStore.cancel('wu-fencing-exhausted',exhaustedFenceAfter.stateRevision);
  tests.push(['fencing epoch exhaustion is terminal and never wraps',
    !exhaustedFence.ok && exhaustedFence.reason==='fencing_exhausted' &&
    exhaustedFenceAfter.state==='fencing_exhausted' &&
    exhaustedFenceAfter.fencingToken===Number.MAX_SAFE_INTEGER &&
    exhaustedFenceAfter.attempt===0 && exhaustedFenceAfter.leaseId===null &&
    exhaustedFenceAfter.holderId===null && exhaustedFenceAfter.expiresAt===null &&
    exhaustedFenceAuthorizations===0 &&
    !exhaustedFenceRetry.ok && exhaustedFenceRetry.reason==='not_queued' &&
    !exhaustedFenceCancel.ok && exhaustedFenceCancel.reason==='terminal']);

  let exhaustedRevisionAuthorizations=0;
  const exhaustedRevisionStore=createTaskLeaseStoreInternal({clock:()=>100,leaseMs:10,
    authorize:()=>{exhaustedRevisionAuthorizations++;return true;},
    initialFencingTokenForTests:Number.MAX_SAFE_INTEGER,
    initialStateRevisionForTests:Number.MAX_SAFE_INTEGER});
  exhaustedRevisionStore.enqueue({...base,workUnitId:'wu-fencing-and-revision-exhausted',deadline:200});
  const exhaustedRevisionBefore=exhaustedRevisionStore.inspect('wu-fencing-and-revision-exhausted');
  const exhaustedRevisionAcquire=exhaustedRevisionStore.acquire(
    'wu-fencing-and-revision-exhausted','worker-exhausted-revision',Number.MAX_SAFE_INTEGER);
  const exhaustedRevisionAfter=exhaustedRevisionStore.inspect('wu-fencing-and-revision-exhausted');
  const exhaustedRevisionRetry=exhaustedRevisionStore.acquire(
    'wu-fencing-and-revision-exhausted','worker-retry-revision',Number.MAX_SAFE_INTEGER);
  const exhaustedRevisionCancel=exhaustedRevisionStore.cancel(
    'wu-fencing-and-revision-exhausted',Number.MAX_SAFE_INTEGER);
  tests.push(['fencing exhaustion remains terminal without overflowing a maximal state revision',
    exhaustedRevisionBefore.stateRevision===Number.MAX_SAFE_INTEGER &&
    !exhaustedRevisionAcquire.ok && exhaustedRevisionAcquire.reason==='fencing_exhausted' &&
    exhaustedRevisionAfter.state==='fencing_exhausted' &&
    exhaustedRevisionAfter.fencingToken===Number.MAX_SAFE_INTEGER &&
    exhaustedRevisionAfter.stateRevision===Number.MAX_SAFE_INTEGER &&
    exhaustedRevisionAuthorizations===0 &&
    !exhaustedRevisionRetry.ok && exhaustedRevisionRetry.reason==='not_queued' &&
    !exhaustedRevisionCancel.ok && exhaustedRevisionCancel.reason==='terminal']);

  let exhaustedAcquireRevisionAuthorizations=0;
  const exhaustedAcquireRevisionStore=createTaskLeaseStoreInternal({clock:()=>100,leaseMs:10,
    authorize:()=>{exhaustedAcquireRevisionAuthorizations++;return true;},
    initialStateRevisionForTests:Number.MAX_SAFE_INTEGER});
  exhaustedAcquireRevisionStore.enqueue({...base,workUnitId:'wu-acquire-revision-exhausted',deadline:200});
  const exhaustedAcquireRevisionBefore=exhaustedAcquireRevisionStore.inspect('wu-acquire-revision-exhausted');
  const exhaustedAcquireRevision=exhaustedAcquireRevisionStore.acquire(
    'wu-acquire-revision-exhausted','worker-revision-exhausted',Number.MAX_SAFE_INTEGER);
  const exhaustedAcquireRevisionAfter=exhaustedAcquireRevisionStore.inspect('wu-acquire-revision-exhausted');
  tests.push(['acquire refuses exhausted state revision before authorization or mutation',
    !exhaustedAcquireRevision.ok && exhaustedAcquireRevision.reason==='state_revision_exhausted' &&
    exhaustedAcquireRevisionBefore.state==='queued' &&
    exhaustedAcquireRevisionAfter.state==='queued' &&
    exhaustedAcquireRevisionAfter.stateRevision===Number.MAX_SAFE_INTEGER &&
    exhaustedAcquireRevisionAfter.fencingToken===0 &&
    exhaustedAcquireRevisionAfter.attempt===0 &&
    exhaustedAcquireRevisionAfter.leaseId===null &&
    exhaustedAcquireRevisionAuthorizations===0]);

  const revisionLimit=Number.MAX_SAFE_INTEGER;
  let revisionBoundaryNow=100;
  let revisionBoundaryAuthorizations=0;
  const revisionBoundaryStore=createTaskLeaseStoreInternal({
    clock:()=>revisionBoundaryNow,
    leaseMs:10,
    authorize:()=>{revisionBoundaryAuthorizations++;return true;},
    initialStateRevisionForTests:revisionLimit-1
  });
  revisionBoundaryStore.enqueue({...base,workUnitId:'wu-revision-boundary-leased',deadline:200});
  const revisionBoundaryLease=revisionBoundaryStore.acquire(
    'wu-revision-boundary-leased','worker-revision-boundary',revisionLimit-1);
  const revisionBoundaryCalls=revisionBoundaryAuthorizations;
  const revisionBoundaryStart=revisionBoundaryStore.start(
    'wu-revision-boundary-leased',revisionBoundaryLease.token);
  const revisionBoundaryRenew=revisionBoundaryStore.renew(
    'wu-revision-boundary-leased',revisionBoundaryLease.token,revisionBoundaryLease.lease.expiresAt);
  const revisionBoundaryCancel=revisionBoundaryStore.cancel(
    'wu-revision-boundary-leased',revisionLimit);
  revisionBoundaryNow=revisionBoundaryLease.lease.expiresAt;
  const revisionBoundaryExpire=revisionBoundaryStore.expire('wu-revision-boundary-leased');
  const revisionBoundaryAfter=revisionBoundaryStore.inspect('wu-revision-boundary-leased');
  tests.push(['all leased-state mutations fail closed at the maximum safe revision', 
    revisionBoundaryLease.ok===true && revisionBoundaryLease.lease.stateRevision===revisionLimit &&
    revisionBoundaryStart.reason==='state_revision_exhausted' &&
    revisionBoundaryRenew.reason==='state_revision_exhausted' &&
    revisionBoundaryCancel.reason==='state_revision_exhausted' &&
    revisionBoundaryExpire.reason==='state_revision_exhausted' &&
    revisionBoundaryAfter.state==='leased' && revisionBoundaryAfter.stateRevision===revisionLimit &&
    revisionBoundaryAfter.attempt===1 && revisionBoundaryAfter.receipts.length===0 &&
    revisionBoundaryAuthorizations===revisionBoundaryCalls]);

  let runningBoundaryNow=100;
  let runningBoundaryAuthorizations=0;
  const runningBoundaryStore=createTaskLeaseStoreInternal({
    clock:()=>runningBoundaryNow,
    leaseMs:10,
    authorize:()=>{runningBoundaryAuthorizations++;return true;},
    initialStateRevisionForTests:revisionLimit-2
  });
  runningBoundaryStore.enqueue({...base,workUnitId:'wu-revision-boundary-running',deadline:200});
  const runningBoundaryLease=runningBoundaryStore.acquire(
    'wu-revision-boundary-running','worker-revision-running',revisionLimit-2);
  const runningBoundaryStart=runningBoundaryStore.start(
    'wu-revision-boundary-running',runningBoundaryLease.token);
  const runningBoundaryCalls=runningBoundaryAuthorizations;
  const runningBoundaryReceipt=runningBoundaryStore.commitReceipt(
    'wu-revision-boundary-running',runningBoundaryStart.token,
    'cap-revision-boundary','receipt-revision-boundary');
  let exhaustedCompleteProxyCalls=0;
  const exhaustedCompleteRequired=new Proxy([],{
    getPrototypeOf(){exhaustedCompleteProxyCalls++;return Array.prototype;}
  });
  const runningBoundaryComplete=runningBoundaryStore.complete(
    'wu-revision-boundary-running',runningBoundaryStart.token,exhaustedCompleteRequired);
  const runningBoundaryAfter=runningBoundaryStore.inspect('wu-revision-boundary-running');
  tests.push(['receipt and completion mutations fail closed at the maximum safe revision',
    runningBoundaryLease.ok===true && runningBoundaryStart.ok===true &&
    runningBoundaryStart.lease.stateRevision===revisionLimit &&
    runningBoundaryReceipt.reason==='state_revision_exhausted' &&
    runningBoundaryComplete.reason==='state_revision_exhausted' &&
    runningBoundaryAfter.state==='running' && runningBoundaryAfter.stateRevision===revisionLimit &&
    runningBoundaryAfter.receipts.length===0 &&
    exhaustedCompleteProxyCalls===0 &&
    runningBoundaryAuthorizations===runningBoundaryCalls]);

  let expiredBoundaryNow=100;
  let expiredBoundaryAuthorizations=0;
  const expiredBoundaryStore=createTaskLeaseStoreInternal({
    clock:()=>expiredBoundaryNow,
    leaseMs:10,
    authorize:()=>{expiredBoundaryAuthorizations++;return true;},
    initialStateRevisionForTests:revisionLimit-3
  });
  expiredBoundaryStore.enqueue({...base,workUnitId:'wu-revision-boundary-expired',deadline:200});
  const expiredBoundaryLease=expiredBoundaryStore.acquire(
    'wu-revision-boundary-expired','worker-revision-expired',revisionLimit-3);
  const expiredBoundaryStart=expiredBoundaryStore.start(
    'wu-revision-boundary-expired',expiredBoundaryLease.token);
  expiredBoundaryNow=expiredBoundaryStart.lease.expiresAt;
  const expiredBoundaryExpire=expiredBoundaryStore.expire('wu-revision-boundary-expired');
  const expiredBoundaryBefore=expiredBoundaryStore.inspect('wu-revision-boundary-expired');
  const expiredBoundaryCalls=expiredBoundaryAuthorizations;
  const expiredBoundaryRetry=expiredBoundaryStore.reconcileRetry(
    'wu-revision-boundary-expired',revisionLimit,'no_effect',true);
  const expiredBoundaryAfter=expiredBoundaryStore.inspect('wu-revision-boundary-expired');
  tests.push(['reconciliation fails closed at the maximum safe revision',
    expiredBoundaryLease.ok===true && expiredBoundaryStart.ok===true &&
    expiredBoundaryExpire.ok===true && expiredBoundaryBefore.state==='expired' &&
    expiredBoundaryBefore.stateRevision===revisionLimit &&
    expiredBoundaryRetry.reason==='state_revision_exhausted' &&
    expiredBoundaryAfter.state==='expired' && expiredBoundaryAfter.stateRevision===revisionLimit &&
    expiredBoundaryAfter.receipts.length===0 &&
    expiredBoundaryAuthorizations===expiredBoundaryCalls]);

  const third=store.acquire('wu-3','worker-c',0);
  tests.push(['deadline caps lease expiry',third.ok&&third.lease.expiresAt===120]);
  const nearLimit=Number.MAX_SAFE_INTEGER-5;
  const boundedStore=createTaskLeaseStore({clock:()=>nearLimit,leaseMs:10});
  boundedStore.enqueue({...base,workUnitId:'wu-safe-expiry',deadline:Number.MAX_SAFE_INTEGER});
  const bounded=boundedStore.acquire('wu-safe-expiry','worker-safe',0);
  tests.push(['lease expiry arithmetic remains within safe integer deadline',
    bounded.ok&&bounded.lease.expiresAt===Number.MAX_SAFE_INTEGER&&Number.isSafeInteger(bounded.lease.expiresAt)]);
  let renewalNow=Number.MAX_SAFE_INTEGER-15;
  const renewalBoundaryStore=createTaskLeaseStore({clock:()=>renewalNow,leaseMs:10});
  renewalBoundaryStore.enqueue({...base,workUnitId:'wu-safe-renewal',deadline:Number.MAX_SAFE_INTEGER});
  const renewalInitial=renewalBoundaryStore.acquire('wu-safe-renewal','worker-safe-renewal',0);
  renewalNow=Number.MAX_SAFE_INTEGER-6;
  const renewalBoundary=renewalBoundaryStore.renew('wu-safe-renewal',renewalInitial.token,renewalInitial.lease.expiresAt);
  tests.push(['renewal near safe integer limit remains bounded and safe',
    renewalInitial.ok&&renewalBoundary.ok&&renewalBoundary.lease.expiresAt===Number.MAX_SAFE_INTEGER&&
    Number.isSafeInteger(renewalBoundary.lease.expiresAt)]);
  now=120;
  const uncertain = store.expire('wu-3');
  tests.push(['exact lease deadline expires',uncertain.ok&&uncertain.lease.state==='expired']);
  const unknown = store.reconcileRetry('wu-3',uncertain.lease.stateRevision,'ambiguous',true);
  tests.push(['ambiguous outcome is not retried',!unknown.ok&&unknown.reason==='uncertain_outcome'&&store.inspect('wu-3').state==='expired']);
  const missingReceipt = store.reconcileRetry('wu-3',uncertain.lease.stateRevision,'effect_confirmed',false);
  tests.push(['effect confirmation requires a receipt',!missingReceipt.ok&&missingReceipt.reason==='verified_receipt_required']);
  const wrongDigest={...third.token,digest:'sha256:forged'};
  tests.push(['digest substitution rejected',!store.start('wu-3',wrongDigest).ok]);
  tests.push(['stale revision cancellation rejected',!store.cancel('wu-3',0).ok]);
  store.enqueue({...base,workUnitId:'wu-4'});
  const fourth=store.acquire('wu-4','worker-d',0);
  store.start('wu-4',fourth.token);
  now=140;
  const fourthExpired=store.expire('wu-4');
  const confirmed=store.reconcileRetry('wu-4',fourthExpired.lease.stateRevision,'effect_confirmed',false,
    {capabilityRequestId:'cap-4',receiptId:'provider-receipt-4'});
  tests.push(['reconciled effect succeeds only with durable receipt',confirmed.ok&&confirmed.lease.state==='succeeded'&&confirmed.lease.receipts.length===1]);
  store.enqueue({...base,workUnitId:'wu-6'});
  const sixth=store.acquire('wu-6','worker-f',0);
  const sixthStart=store.start('wu-6',sixth.token);
  allowed=false;
  const revokedEffect=store.commitReceipt('wu-6',sixthStart.token,'cap-6','receipt-6');
  tests.push(['mid-task revocation blocks the next effect',!revokedEffect.ok&&revokedEffect.reason==='denied'&&store.inspect('wu-6').state==='denied']);
  allowed=true;
  store.enqueue({...base,workUnitId:'wu-7'});
  const seventh=store.acquire('wu-7','worker-g',0);
  now=145;
  const renewed=store.renew('wu-7',seventh.token,seventh.lease.expiresAt);
  tests.push(['live lease renews with compare-and-swap revision',renewed.ok&&renewed.lease.expiresAt===155]);
  tests.push(['pre-renewal token is fenced out',!store.start('wu-7',seventh.token).ok]);
  const afterRenewStart=store.start('wu-7',renewed.token);
  tests.push(['renewed token can start work',afterRenewStart.ok]);
  let threw=false;
  try { stableIdempotencyKey('', 'cap'); } catch { threw=true; }
  tests.push(['invalid effect identity rejected',threw]);
  store.enqueue({...base,workUnitId:'wu-5'});
  const fifth=store.acquire('wu-5','worker-e',0);
  const fifthStart=store.start('wu-5',fifth.token);
  tests.push(['completion requires every effect receipt',!store.complete('wu-5',fifthStart.token,['cap-5']).ok]);
  const completionInputClockStore=createTaskLeaseStore({clock:()=>{completionInputClockCalls++;return 100;},leaseMs:10});
  let completionInputClockCalls=0;
  completionInputClockStore.enqueue({...base,workUnitId:'wu-completion-input-clock'});
  const completionInputClockLease=completionInputClockStore.acquire('wu-completion-input-clock','worker-input-clock',0);
  const completionInputClockStarted=completionInputClockStore.start('wu-completion-input-clock',completionInputClockLease.token);
  completionInputClockCalls=0;
  let nonCanonicalRequiredIdsRejected=true;
  for (const invalidRequiredId of ['cap\u0000invalid','e\u0301']) {
    const beforeInvalidRequiredId=completionInputClockStore.inspect('wu-completion-input-clock');
    const invalidRequiredIdResult=completionInputClockStore.complete(
      'wu-completion-input-clock',completionInputClockStarted.token,[invalidRequiredId]);
    const afterInvalidRequiredId=completionInputClockStore.inspect('wu-completion-input-clock');
    nonCanonicalRequiredIdsRejected = nonCanonicalRequiredIdsRejected &&
      invalidRequiredIdResult.reason==='invalid_required_effects' &&
      completionInputClockCalls===0 &&
      afterInvalidRequiredId.state===beforeInvalidRequiredId.state &&
      afterInvalidRequiredId.stateRevision===beforeInvalidRequiredId.stateRevision &&
      afterInvalidRequiredId.receipts.length===beforeInvalidRequiredId.receipts.length;
  }
  tests.push(['complete rejects non-canonical required capability IDs before clock or mutation',
    nonCanonicalRequiredIdsRejected]);
  const beforeCanonicalRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  const canonicalRequiredIdsResult=completionInputClockStore.complete(
    'wu-completion-input-clock',completionInputClockStarted.token,['cap-valid','é']);
  const afterCanonicalRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  tests.push(['complete accepts canonical ASCII and NFC required IDs before receipt lookup',
    canonicalRequiredIdsResult.reason==='missing_verified_receipt' &&
    completionInputClockCalls===1 &&
    afterCanonicalRequiredIds.state===beforeCanonicalRequiredIds.state &&
    afterCanonicalRequiredIds.stateRevision===beforeCanonicalRequiredIds.stateRevision &&
    afterCanonicalRequiredIds.receipts.length===beforeCanonicalRequiredIds.receipts.length]);
  completionInputClockCalls=0;
  const oversizedRequiredIdsClockCase=Array(4097).fill('cap-valid');
  const beforeOversizedRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  const oversizedRequiredIdsClockCaseResult=completionInputClockStore.complete(
    'wu-completion-input-clock',completionInputClockStarted.token,oversizedRequiredIdsClockCase);
  const afterOversizedRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  tests.push(['complete rejects oversized required ID arrays before clock or mutation',
    oversizedRequiredIdsClockCaseResult.reason==='invalid_required_effects' &&
    completionInputClockCalls===0 &&
    afterOversizedRequiredIds.state===beforeOversizedRequiredIds.state &&
    afterOversizedRequiredIds.stateRevision===beforeOversizedRequiredIds.stateRevision &&
    afterOversizedRequiredIds.receipts.length===beforeOversizedRequiredIds.receipts.length]);
  completionInputClockCalls=0;
  const maximumRequiredIds=Array.from({length:4096},(_,index)=>'cap-'+index);
  const beforeMaximumRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  const maximumRequiredIdsResult=completionInputClockStore.complete(
    'wu-completion-input-clock',completionInputClockStarted.token,maximumRequiredIds);
  const afterMaximumRequiredIds=completionInputClockStore.inspect('wu-completion-input-clock');
  tests.push(['complete accepts the maximum 4096 required IDs and reaches receipt lookup',
    maximumRequiredIdsResult.reason==='missing_verified_receipt' &&
    completionInputClockCalls===1 &&
    afterMaximumRequiredIds.state===beforeMaximumRequiredIds.state &&
    afterMaximumRequiredIds.stateRevision===beforeMaximumRequiredIds.stateRevision &&
    afterMaximumRequiredIds.receipts.length===beforeMaximumRequiredIds.receipts.length]);
  completionInputClockCalls=0;
  const revokedClockInput=Proxy.revocable(['cap-input-clock'],{});
  revokedClockInput.revoke();
  const beforeClockInput=completionInputClockStore.inspect('wu-completion-input-clock');
  const clockInputResult=completionInputClockStore.complete('wu-completion-input-clock',completionInputClockStarted.token,revokedClockInput.proxy);
  const afterClockInput=completionInputClockStore.inspect('wu-completion-input-clock');
  tests.push(['complete rejects revoked required-effect Proxy before reading clock',
    clockInputResult.reason==='invalid_required_effects' && completionInputClockCalls===0 &&
    afterClockInput.state===beforeClockInput.state &&
    afterClockInput.stateRevision===beforeClockInput.stateRevision &&
    afterClockInput.receipts.length===beforeClockInput.receipts.length]);
  const prototypeTrapBefore=store.inspect('wu-5');
  const prototypeTrapInput=new Proxy([], {getPrototypeOf(){throw new Error('prototype trap');}});
  const prototypeTrapResult=store.complete('wu-5',fifthStart.token,prototypeTrapInput);
  const prototypeTrapAfter=store.inspect('wu-5');
  tests.push(['complete rejects throwing getPrototypeOf trap without mutation',
    prototypeTrapResult.reason==='invalid_required_effects' &&
    prototypeTrapAfter.state===prototypeTrapBefore.state &&
    prototypeTrapAfter.stateRevision===prototypeTrapBefore.stateRevision &&
    prototypeTrapAfter.receipts.length===prototypeTrapBefore.receipts.length]);
  const duplicateKeysBefore=completionInputClockStore.inspect('wu-completion-input-clock');
  const duplicateKeysInput=new Proxy(['cap-input-clock'], {
    ownKeys(){ return ['0','0','length']; }
  });
  const duplicateKeysResult=completionInputClockStore.complete(
    'wu-completion-input-clock',completionInputClockStarted.token,duplicateKeysInput);
  const duplicateKeysAfter=completionInputClockStore.inspect('wu-completion-input-clock');
  tests.push(['complete rejects duplicate required-effect Proxy keys before clock or mutation',
    duplicateKeysResult.reason==='invalid_required_effects' &&
    completionInputClockCalls===0 &&
    duplicateKeysAfter.state===duplicateKeysBefore.state &&
    duplicateKeysAfter.stateRevision===duplicateKeysBefore.stateRevision &&
    duplicateKeysAfter.receipts.length===duplicateKeysBefore.receipts.length]);


  const completionBeforeHostileInput=store.inspect('wu-5');
  let requiredEffectGetterCalled=false;
  const accessorRequiredIds=['cap-5'];
  Object.defineProperty(accessorRequiredIds,'0',{
    configurable:true, enumerable:true,
    get(){ requiredEffectGetterCalled=true; throw new Error('required-effect getter executed'); }
  });
  const accessorRequiredResult=store.complete('wu-5',fifthStart.token,accessorRequiredIds);
  const completionAfterAccessorInput=store.inspect('wu-5');
  tests.push(['complete rejects accessor-backed required-effect entries without invoking getter or mutating lease',
    accessorRequiredResult.reason==='invalid_required_effects' &&
    !requiredEffectGetterCalled &&
    completionAfterAccessorInput.state===completionBeforeHostileInput.state &&
    completionAfterAccessorInput.stateRevision===completionBeforeHostileInput.stateRevision &&
    completionAfterAccessorInput.receipts.length===completionBeforeHostileInput.receipts.length]);
  const revokedRequiredPair=Proxy.revocable(['cap-5'], {});
  revokedRequiredPair.revoke();
  const revokedRequiredResult=store.complete('wu-5',fifthStart.token,revokedRequiredPair.proxy);
  const completionAfterHostileInput=store.inspect('wu-5');
  tests.push(['complete rejects revoked required-effect Proxy without mutating lease',
    revokedRequiredResult.reason==='invalid_required_effects' &&
    completionAfterHostileInput.state===completionBeforeHostileInput.state &&
    completionAfterHostileInput.stateRevision===completionBeforeHostileInput.stateRevision &&
    completionAfterHostileInput.receipts.length===completionBeforeHostileInput.receipts.length]);

  const extraRequiredIds=['cap-5'];
  Object.defineProperty(extraRequiredIds,'unexpected',{enumerable:true,value:'extra'});
  const extraPropertyResult=store.complete('wu-5',fifthStart.token,extraRequiredIds);
  const symbolRequiredIds=['cap-5'];
  Object.defineProperty(symbolRequiredIds,Symbol('unexpected'),{enumerable:true,value:'extra'});
  const symbolPropertyResult=store.complete('wu-5',fifthStart.token,symbolRequiredIds);
  tests.push(['complete rejects required-effect arrays with extra string or symbol properties',
    extraPropertyResult.reason==='invalid_required_effects' &&
    symbolPropertyResult.reason==='invalid_required_effects' &&
    store.inspect('wu-5').state===completionBeforeHostileInput.state &&
    store.inspect('wu-5').stateRevision===completionBeforeHostileInput.stateRevision]);

  let inheritedRequiredGetterCalled=false;
  const previousArrayIndexDescriptor=Object.getOwnPropertyDescriptor(Array.prototype,'0');
  Object.defineProperty(Array.prototype,'0',{
    configurable:true,
    get(){ inheritedRequiredGetterCalled=true; throw new Error('inherited required-effect getter executed'); }
  });
  let inheritedRequiredResult;
  try {
    inheritedRequiredResult=store.complete('wu-5',fifthStart.token,new Array(1));
  } finally {
    if (previousArrayIndexDescriptor)
      Object.defineProperty(Array.prototype,'0',previousArrayIndexDescriptor);
    else
      delete Array.prototype[0];
  }
  tests.push(['complete rejects sparse required-effect array without invoking inherited index getter',
    inheritedRequiredResult?.reason==='invalid_required_effects' &&
    !inheritedRequiredGetterCalled &&
    store.inspect('wu-5').state===completionBeforeHostileInput.state &&
    store.inspect('wu-5').stateRevision===completionBeforeHostileInput.stateRevision &&
    store.inspect('wu-5').receipts.length===completionBeforeHostileInput.receipts.length]);

  const sparseRequiredIds = new Array(1);
  const oversizedRequiredIdsOnStore = new Array(4097);
  const sparseRequiredResult = store.complete('wu-5',fifthStart.token,sparseRequiredIds);
  const oversizedRequiredResult = store.complete('wu-5',fifthStart.token,oversizedRequiredIdsOnStore);
  tests.push(['complete rejects sparse and oversized required-effect arrays without mutation',
    sparseRequiredResult.reason==='invalid_required_effects' &&
    oversizedRequiredResult.reason==='invalid_required_effects' &&
    store.inspect('wu-5').state===completionBeforeHostileInput.state &&
    store.inspect('wu-5').stateRevision===completionBeforeHostileInput.stateRevision &&
    store.inspect('wu-5').receipts.length===completionBeforeHostileInput.receipts.length]);

  const fifthEffect=store.commitReceipt('wu-5',fifthStart.token,'cap-5','receipt-5');
  const fifthDone=store.complete('wu-5',fifthEffect.token,['cap-5']);
  tests.push(['running task succeeds after verified receipts',fifthDone.ok&&fifthDone.lease.state==='succeeded']);
  store.enqueue({...base,workUnitId:'wu-reconcile-accessor'});
  const reconcileAccessorLease=store.acquire('wu-reconcile-accessor','worker-reconcile-accessor',0);
  store.start('wu-reconcile-accessor',reconcileAccessorLease.token);
  now=160;
  const reconcileAccessorExpired=store.expire('wu-reconcile-accessor');
  let reconcileGetterCalled=false;
  const reconcileAccessor={};
  Object.defineProperty(reconcileAccessor,'capabilityRequestId',{enumerable:true,get(){reconcileGetterCalled=true;throw new Error('receipt getter executed');}});
  Object.defineProperty(reconcileAccessor,'receiptId',{enumerable:true,value:'receipt-accessor'});
  const reconcileBefore=store.inspect('wu-reconcile-accessor');
  const reconcileAccessorResult=store.reconcileRetry('wu-reconcile-accessor',reconcileAccessorExpired.lease.stateRevision,'effect_confirmed',false,reconcileAccessor);
  const reconcileAfter=store.inspect('wu-reconcile-accessor');
  tests.push(['reconciliation receipt accessor is rejected without invocation or mutation',
    !reconcileAccessorResult.ok&&reconcileAccessorResult.reason==='verified_receipt_required'&&!reconcileGetterCalled&&
    reconcileAfter.state===reconcileBefore.state&&reconcileAfter.stateRevision===reconcileBefore.stateRevision&&
    reconcileAfter.receipts.length===reconcileBefore.receipts.length]);
  const reconcileProxy=new Proxy({capabilityRequestId:'cap-proxy',receiptId:'receipt-proxy'},{ownKeys(){throw new Error('receipt ownKeys trap executed');}});
  const reconcileProxyResult=store.reconcileRetry('wu-reconcile-accessor',reconcileBefore.stateRevision,'effect_confirmed',false,reconcileProxy);
  tests.push(['reconciliation receipt Proxy trap fails closed without mutation',
    !reconcileProxyResult.ok&&reconcileProxyResult.reason==='verified_receipt_required'&&
    store.inspect('wu-reconcile-accessor').stateRevision===reconcileBefore.stateRevision]);
  const revokedReceiptPair=Proxy.revocable({capabilityRequestId:'cap-revoked',receiptId:'receipt-revoked'},{});
  revokedReceiptPair.revoke();
  const revokedReceiptResult=store.reconcileRetry('wu-reconcile-accessor',reconcileBefore.stateRevision,'effect_confirmed',false,revokedReceiptPair.proxy);
  tests.push(['revoked reconciliation receipt Proxy fails closed without mutation',
    !revokedReceiptResult.ok&&revokedReceiptResult.reason==='verified_receipt_required'&&
    store.inspect('wu-reconcile-accessor').stateRevision===reconcileBefore.stateRevision]);
  for (const invalidId of [' cap-control', 'cap-control ', 'cap\u0085control', 'cap\u009fcontrol', 'cap\u0007control', 'cap\u200bcontrol', 'cap\u202econtrol']) {
    for (const field of ['capabilityRequestId', 'receiptId']) {
      const invalidReceipt = {capabilityRequestId:'cap-valid',receiptId:'receipt-valid'};
      invalidReceipt[field] = invalidId;
      const beforeInvalidIdentity = store.inspect('wu-reconcile-accessor');
      const invalidIdentityResult = store.reconcileRetry('wu-reconcile-accessor',
        beforeInvalidIdentity.stateRevision,'effect_confirmed',false,invalidReceipt);
      const afterInvalidIdentity = store.inspect('wu-reconcile-accessor');
      tests.push(['reconciliation rejects non-canonical '+field+' '+JSON.stringify(invalidId),
        !invalidIdentityResult.ok && invalidIdentityResult.reason==='verified_receipt_required' &&
        afterInvalidIdentity.state===beforeInvalidIdentity.state &&
        afterInvalidIdentity.stateRevision===beforeInvalidIdentity.stateRevision &&
        afterInvalidIdentity.receipts.length===beforeInvalidIdentity.receipts.length]);
    }
  }
  let reentrantNow=200;
  let reentrantStore;
  reentrantStore=createTaskLeaseStore({
    clock:()=>reentrantNow, leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='cancel') {
        reentrantNow=210;
        reentrantStore.expire('wu-reentrant-cancel');
      }
      return true;
    }
  });
  reentrantStore.enqueue({...base,workUnitId:'wu-reentrant-cancel',deadline:300});
  const reentrantLease=reentrantStore.acquire('wu-reentrant-cancel','worker-reentrant',0);
  const reentrantStarted=reentrantStore.start('wu-reentrant-cancel',reentrantLease.token);
  const reentrantCancel=reentrantStore.cancel('wu-reentrant-cancel',reentrantStarted.lease.stateRevision);
  tests.push(['reentrant cancellation policy cannot overwrite an expiry transition',
    !reentrantCancel.ok && reentrantCancel.reason==='stale_revision' &&
    reentrantStore.inspect('wu-reentrant-cancel').state==='expired' &&
    reentrantStore.inspect('wu-reentrant-cancel').stateRevision===reentrantStarted.lease.stateRevision+1]);
  let expiredPolicyCalls=0;
  let expiredNow=300;
  const expiredStore=createTaskLeaseStore({
    clock:()=>expiredNow, leaseMs:10,
    authorize:()=>{expiredPolicyCalls++;return true;}
  });
  expiredStore.enqueue({...base,workUnitId:'wu-already-expired',deadline:400});
  const expiredLease=expiredStore.acquire('wu-already-expired','worker-expired',0);
  const expiredStarted=expiredStore.start('wu-already-expired',expiredLease.token);
  expiredNow=310;
  const expiredTransition=expiredStore.expire('wu-already-expired');
  const callsBeforeExpiredCancel=expiredPolicyCalls;
  const alreadyExpiredCancel=expiredStore.cancel('wu-already-expired',expiredTransition.lease.stateRevision);
  tests.push(['already-expired cancellation is terminal without invoking policy',
    expiredTransition.ok && !alreadyExpiredCancel.ok && alreadyExpiredCancel.reason==='terminal' &&
    expiredPolicyCalls===callsBeforeExpiredCancel &&
    expiredStore.inspect('wu-already-expired').state==='expired' &&
    expiredStore.inspect('wu-already-expired').stateRevision===expiredStarted.lease.stateRevision+1]);
  let acquireReentrantStore;
  let acquireReentrantCalls=0;
  acquireReentrantStore=createTaskLeaseStore({
    clock:()=>550, leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='acquire' && acquireReentrantCalls++===0) {
        const nested=acquireReentrantStore.acquire('wu-reentrant-acquire','worker-inner',0);
        if (!nested.ok) throw new Error('reentrant acquire failed');
        return false;
      }
      return true;
    }
  });
  acquireReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-acquire',deadline:700});
  const acquireReentrantOuter=acquireReentrantStore.acquire(
    'wu-reentrant-acquire','worker-outer',0);
  const acquireReentrantAfter=acquireReentrantStore.inspect('wu-reentrant-acquire');
  tests.push(['reentrant acquire denial cannot overwrite an inner successful lease',
    !acquireReentrantOuter.ok && acquireReentrantOuter.reason==='stale_revision' &&
    acquireReentrantAfter.state==='leased' &&
    acquireReentrantAfter.holderId==='worker-inner' &&
    acquireReentrantAfter.attempt===1 && acquireReentrantAfter.stateRevision===1]);
  let transitionReentrantNow=600;
  let transitionReentrantStore;
  transitionReentrantStore=createTaskLeaseStore({
    clock:()=>transitionReentrantNow, leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='start') {
        transitionReentrantNow=610;
        transitionReentrantStore.expire('wu-reentrant-start');
      }
      return true;
    }
  });
  transitionReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-start',deadline:800});
  const transitionReentrantLease=transitionReentrantStore.acquire('wu-reentrant-start','worker-start',0);
  const transitionReentrantStart=transitionReentrantStore.start('wu-reentrant-start',transitionReentrantLease.token);
  const transitionReentrantAfter=transitionReentrantStore.inspect('wu-reentrant-start');
  tests.push(['reentrant start authorization cannot overwrite an expiry transition',
    !transitionReentrantStart.ok && transitionReentrantStart.reason==='stale_fence' &&
    transitionReentrantAfter.state==='expired' &&
    transitionReentrantAfter.stateRevision===transitionReentrantLease.lease.stateRevision+1]);
  let effectReentrantStore;
  let effectReentrantCalls=0;
  effectReentrantStore=createTaskLeaseStore({
    clock:()=>700, leaseMs:20,
    authorize:(_record,phase)=>{
      if (phase==='effect' && effectReentrantCalls++===0) {
        const nested=effectReentrantStore.commitReceipt('wu-reentrant-effect',
          effectReentrantToken,'cap-inner','receipt-inner');
        if (!nested.ok) throw new Error('reentrant effect receipt failed');
      }
      return true;
    }
  });
  effectReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-effect',deadline:900});
  const effectReentrantLease=effectReentrantStore.acquire('wu-reentrant-effect','worker-effect',0);
  const effectReentrantStart=effectReentrantStore.start('wu-reentrant-effect',effectReentrantLease.token);
  const effectReentrantToken=effectReentrantStart.token;
  const effectReentrantOuter=effectReentrantStore.commitReceipt('wu-reentrant-effect',
    effectReentrantToken,'cap-outer','receipt-outer');
  const effectReentrantAfter=effectReentrantStore.inspect('wu-reentrant-effect');
  tests.push(['reentrant effect receipt cannot be overwritten by outer receipt authorization',
    !effectReentrantOuter.ok && effectReentrantOuter.reason==='stale_fence' &&
    effectReentrantAfter.state==='running' && effectReentrantAfter.receipts.length===1 &&
    effectReentrantAfter.receipts[0].receiptId==='receipt-inner']);
  let completeReentrantStore;
  let completeReentrantToken;
  completeReentrantStore=createTaskLeaseStore({
    clock:()=>750, leaseMs:20,
    authorize:(_record,phase)=>{
      if (phase==='complete') {
        const nested=completeReentrantStore.commitReceipt('wu-reentrant-complete',
          completeReentrantToken,'cap-complete','receipt-complete');
        if (!nested.ok) throw new Error('reentrant completion receipt failed');
      }
      return true;
    }
  });
  completeReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-complete',deadline:950});
  const completeReentrantLease=completeReentrantStore.acquire('wu-reentrant-complete','worker-complete',0);
  const completeReentrantStart=completeReentrantStore.start('wu-reentrant-complete',completeReentrantLease.token);
  completeReentrantToken=completeReentrantStart.token;
  const completeReentrantOuter=completeReentrantStore.complete('wu-reentrant-complete',
    completeReentrantToken,['cap-complete']);
  const completeReentrantAfter=completeReentrantStore.inspect('wu-reentrant-complete');
  tests.push(['reentrant completion receipt fences outer completion until caller retries',
    !completeReentrantOuter.ok && completeReentrantOuter.reason==='stale_fence' &&
    completeReentrantAfter.state==='running' && completeReentrantAfter.receipts.length===1 &&
    completeReentrantAfter.receipts[0].receiptId==='receipt-complete']);
  let renewReentrantNow=800;
  let renewReentrantStore;
  renewReentrantStore=createTaskLeaseStore({
    clock:()=>renewReentrantNow, leaseMs:20,
    authorize:(_record,phase)=>{
      if (phase==='renew') {
        renewReentrantNow=renewReentrantExpiry;
        renewReentrantStore.expire('wu-reentrant-renew');
      }
      return true;
    }
  });
  renewReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-renew',deadline:1000});
  const renewReentrantLease=renewReentrantStore.acquire('wu-reentrant-renew','worker-renew',0);
  const renewReentrantStart=renewReentrantStore.start('wu-reentrant-renew',renewReentrantLease.token);
  const renewReentrantExpiry=renewReentrantStart.lease.expiresAt;
  const renewReentrantResult=renewReentrantStore.renew(
    'wu-reentrant-renew',renewReentrantStart.token,renewReentrantExpiry);
  const renewReentrantAfter=renewReentrantStore.inspect('wu-reentrant-renew');
  tests.push(['reentrant renewal authorization cannot overwrite an expiry transition',
    !renewReentrantResult.ok && renewReentrantResult.reason==='stale_fence' &&
    renewReentrantAfter.state==='expired' &&
    renewReentrantAfter.stateRevision===renewReentrantStart.lease.stateRevision+1]);
  let clockReentrantNow=1000;
  let clockReentrantStore;
  let reenterFromClock=false;
  clockReentrantStore=createTaskLeaseStore({
    clock:()=>{
      if (reenterFromClock) {
        reenterFromClock=false;
        clockReentrantNow=1010;
        const nested=clockReentrantStore.expire('wu-clock-reentrant-renew');
        if (!nested.ok) throw new Error('clock reentrant expiry failed');
      }
      return clockReentrantNow;
    },
    leaseMs:10
  });
  clockReentrantStore.enqueue({...base,workUnitId:'wu-clock-reentrant-renew',deadline:1200});
  const clockReentrantLease=clockReentrantStore.acquire(
    'wu-clock-reentrant-renew','worker-clock-reentrant',0);
  const clockReentrantStart=clockReentrantStore.start(
    'wu-clock-reentrant-renew',clockReentrantLease.token);
  const clockReentrantExpiry=clockReentrantStart.lease.expiresAt;
  reenterFromClock=true;
  const clockReentrantRenew=clockReentrantStore.renew(
    'wu-clock-reentrant-renew',clockReentrantStart.token,clockReentrantExpiry);
  const clockReentrantAfter=clockReentrantStore.inspect('wu-clock-reentrant-renew');
  tests.push(['reentrant clock expiry fences outer renewal',
    !clockReentrantRenew.ok && clockReentrantRenew.reason==='stale_fence' &&
    clockReentrantAfter.state==='expired' &&
    clockReentrantAfter.stateRevision===clockReentrantStart.lease.stateRevision+1]);
  let acquireClockNow=1000;
  let acquireClockStore;
  let reenterAcquireFromClock=false;
  acquireClockStore=createTaskLeaseStore({
    clock:()=>{
      if (reenterAcquireFromClock) {
        reenterAcquireFromClock=false;
        const nested=acquireClockStore.acquire(
          'wu-clock-reentrant-acquire','worker-inner',0);
        if (!nested.ok) throw new Error('clock reentrant acquire failed');
      }
      return acquireClockNow;
    },
    leaseMs:100
  });
  acquireClockStore.enqueue({...base,workUnitId:'wu-clock-reentrant-acquire',deadline:1200});
  reenterAcquireFromClock=true;
  const acquireClockOuter=acquireClockStore.acquire(
    'wu-clock-reentrant-acquire','worker-outer',0);
  const acquireClockAfter=acquireClockStore.inspect('wu-clock-reentrant-acquire');
  tests.push(['reentrant clock acquire fences outer acquisition',
    !acquireClockOuter.ok && acquireClockOuter.reason==='stale_revision' &&
    acquireClockAfter.state==='leased' &&
    acquireClockAfter.holderId==='worker-inner' &&
    acquireClockAfter.fencingToken===1 && acquireClockAfter.attempt===1 &&
    acquireClockAfter.stateRevision===1]);
  let clockFenceReceiptCommitRun202612280831Now=2000;
  let clockFenceReceiptCommitRun202612280831Store;
  let clockFenceReceiptCommitRun202612280831Reenter=false;
  clockFenceReceiptCommitRun202612280831Store=createTaskLeaseStore({
    clock:()=>{
      if (clockFenceReceiptCommitRun202612280831Reenter) {
        clockFenceReceiptCommitRun202612280831Reenter=false;
        const expired=clockFenceReceiptCommitRun202612280831Store.expire('wu-clock-reentrant-receipt');
        if (!expired.ok) throw new Error('clock reentrant receipt expiry failed');
      }
      return clockFenceReceiptCommitRun202612280831Now;
    },
    leaseMs:10
  });
  clockFenceReceiptCommitRun202612280831Store.enqueue({...base,workUnitId:'wu-clock-reentrant-receipt',deadline:2100});
  const clockFenceReceiptCommitRun202612280831Lease=clockFenceReceiptCommitRun202612280831Store.acquire(
    'wu-clock-reentrant-receipt','worker-receipt-clock',0);
  const clockFenceReceiptCommitRun202612280831Started=clockFenceReceiptCommitRun202612280831Store.start(
    'wu-clock-reentrant-receipt',clockFenceReceiptCommitRun202612280831Lease.token);
  clockFenceReceiptCommitRun202612280831Now=clockFenceReceiptCommitRun202612280831Started.lease.expiresAt;
  clockFenceReceiptCommitRun202612280831Reenter=true;
  const clockFenceReceiptCommitRun202612280831Commit=clockFenceReceiptCommitRun202612280831Store.commitReceipt(
    'wu-clock-reentrant-receipt',clockFenceReceiptCommitRun202612280831Started.token,'cap-clock','receipt-clock');
  const clockFenceReceiptCommitRun202612280831After=clockFenceReceiptCommitRun202612280831Store.inspect('wu-clock-reentrant-receipt');
  tests.push(['reentrant clock expiry fences outer receipt commit',
    !clockFenceReceiptCommitRun202612280831Commit.ok && clockFenceReceiptCommitRun202612280831Commit.reason==='stale_fence' &&
    clockFenceReceiptCommitRun202612280831After.state==='expired' && clockFenceReceiptCommitRun202612280831After.receipts.length===0 &&
    clockFenceReceiptCommitRun202612280831After.stateRevision===clockFenceReceiptCommitRun202612280831Started.lease.stateRevision+1]);
  let completeClockNow=3000;
  let completeClockStore;
  let completeClockReenter=false;
  let completeClockToken=null;
  let completeClockExpiry=0;
  completeClockStore=createTaskLeaseStore({
    clock:()=>{
      if (completeClockReenter) {
        completeClockReenter=false;
        completeClockNow=3050;
        const renewed=completeClockStore.renew(
          'wu-clock-reentrant-complete',completeClockToken,completeClockExpiry);
        if (!renewed.ok) throw new Error('clock reentrant completion renewal failed');
      }
      return completeClockNow;
    },
    leaseMs:100
  });
  completeClockStore.enqueue({...base,workUnitId:'wu-clock-reentrant-complete',deadline:4000});
  const completeClockLease=completeClockStore.acquire(
    'wu-clock-reentrant-complete','worker-complete-clock',0);
  const completeClockStarted=completeClockStore.start(
    'wu-clock-reentrant-complete',completeClockLease.token);
  const completeClockReceipt=completeClockStore.commitReceipt(
    'wu-clock-reentrant-complete',completeClockStarted.token,'cap-clock-complete','receipt-clock-complete');
  completeClockToken=completeClockReceipt.token;
  completeClockExpiry=completeClockReceipt.lease.expiresAt;
  completeClockReenter=true;
  const completeClockResult=completeClockStore.complete(
    'wu-clock-reentrant-complete',completeClockToken,['cap-clock-complete']);
  const completeClockAfter=completeClockStore.inspect('wu-clock-reentrant-complete');
  tests.push(['reentrant clock renewal fences stale outer completion',
    !completeClockResult.ok && completeClockResult.reason==='stale_fence' &&
    completeClockAfter.state==='running' && completeClockAfter.receipts.length===1 &&
    completeClockAfter.expiresAt>completeClockExpiry &&
    completeClockAfter.stateRevision===completeClockReceipt.lease.stateRevision+1]);
  let completeExpireNow=5000;
  let completeExpireStore;
  let completeExpireReenter=false;
  let completeExpireToken=null;
  completeExpireStore=createTaskLeaseStore({
    clock:()=>{
      if (completeExpireReenter) {
        completeExpireReenter=false;
        completeExpireNow=5100;
        const expired=completeExpireStore.expire('wu-clock-reentrant-complete-expire');
        if (!expired.ok) throw new Error('clock reentrant completion expiry failed');
      }
      return completeExpireNow;
    },
    leaseMs:100
  });
  completeExpireStore.enqueue({...base,workUnitId:'wu-clock-reentrant-complete-expire',deadline:6000});
  const completeExpireLease=completeExpireStore.acquire(
    'wu-clock-reentrant-complete-expire','worker-complete-expire',0);
  const completeExpireStarted=completeExpireStore.start(
    'wu-clock-reentrant-complete-expire',completeExpireLease.token);
  const completeExpireReceipt=completeExpireStore.commitReceipt(
    'wu-clock-reentrant-complete-expire',completeExpireStarted.token,
    'cap-clock-complete-expire','receipt-clock-complete-expire');
  completeExpireToken=completeExpireReceipt.token;
  completeExpireNow=completeExpireReceipt.lease.expiresAt;
  completeExpireReenter=true;
  const completeExpireResult=completeExpireStore.complete(
    'wu-clock-reentrant-complete-expire',completeExpireToken,
    ['cap-clock-complete-expire']);
  const completeExpireAfter=completeExpireStore.inspect('wu-clock-reentrant-complete-expire');
  tests.push(['reentrant clock expiry fences stale outer completion',
    !completeExpireResult.ok && completeExpireResult.reason==='stale_fence' &&
    completeExpireAfter.state==='expired' && completeExpireAfter.receipts.length===1 &&
    completeExpireAfter.stateRevision===completeExpireReceipt.lease.stateRevision+1]);

  let retryClockNow=7000;
  let retryClockStore;
  let retryClockReenter=false;
  let retryClockRevision=0;
  retryClockStore=createTaskLeaseStore({
    clock:()=>{
      if (retryClockReenter) {
        retryClockReenter=false;
        const nested=retryClockStore.reconcileRetry(
          'wu-clock-reentrant-reconcile',retryClockRevision,'no_effect',true);
        if (!nested.ok) throw new Error('clock reentrant retry reconciliation failed');
      }
      return retryClockNow;
    },
    leaseMs:100
  });
  retryClockStore.enqueue({...base,workUnitId:'wu-clock-reentrant-reconcile',deadline:7300});
  const retryClockLease=retryClockStore.acquire(
    'wu-clock-reentrant-reconcile','worker-reconcile-clock',0);
  const retryClockStarted=retryClockStore.start(
    'wu-clock-reentrant-reconcile',retryClockLease.token);
  retryClockNow=retryClockStarted.lease.expiresAt;
  const retryClockExpired=retryClockStore.expire('wu-clock-reentrant-reconcile');
  if (!retryClockExpired.ok) throw new Error('initial reconciliation expiry failed');
  retryClockRevision=retryClockExpired.lease.stateRevision;
  retryClockReenter=true;
  const retryClockResult=retryClockStore.reconcileRetry(
    'wu-clock-reentrant-reconcile',retryClockRevision,'no_effect',true);
  const retryClockAfter=retryClockStore.inspect('wu-clock-reentrant-reconcile');
  tests.push(['reentrant clock retry cannot overwrite nested reconciliation',
    !retryClockResult.ok && retryClockResult.reason==='stale_or_not_expired' &&
    retryClockAfter.state==='retry_wait' &&
    retryClockAfter.stateRevision===retryClockExpired.lease.stateRevision+1]);
  let retryThrowNow=8000;
  let retryThrowEnabled=false;
  const retryClockFailure=new Error('injected retry clock failure');
  const retryThrowStore=createTaskLeaseStore({
    clock:()=>{
      if (retryThrowEnabled) throw retryClockFailure;
      return retryThrowNow;
    },
    leaseMs:100
  });
  retryThrowStore.enqueue({...base,workUnitId:'wu-retry-clock-throw',deadline:8300});
  const retryThrowLease=retryThrowStore.acquire('wu-retry-clock-throw','worker-retry-throw',0);
  const retryThrowStarted=retryThrowStore.start('wu-retry-clock-throw',retryThrowLease.token);
  retryThrowNow=retryThrowStarted.lease.expiresAt;
  const retryThrowExpired=retryThrowStore.expire('wu-retry-clock-throw');
  if (!retryThrowExpired.ok) throw new Error('initial throwing-clock expiry failed');
  const retryThrowBefore=retryThrowStore.inspect('wu-retry-clock-throw');
  retryThrowEnabled=true;
  let retryClockErrorPropagated=false;
  try {
    retryThrowStore.reconcileRetry('wu-retry-clock-throw',
      retryThrowBefore.stateRevision,'no_effect',true);
  } catch (error) {
    retryClockErrorPropagated=error===retryClockFailure;
  }
  const retryThrowAfter=retryThrowStore.inspect('wu-retry-clock-throw');
  tests.push(['retry clock failure propagates without mutating expired lease',
    retryClockErrorPropagated &&
    retryThrowAfter.state==='expired' &&
    retryThrowAfter.stateRevision===retryThrowBefore.stateRevision &&
    retryThrowAfter.fencingToken===retryThrowBefore.fencingToken &&
    retryThrowAfter.receipts.length===retryThrowBefore.receipts.length]);


  for (const retryAllowed of [false, true]) {
    let retryClockCalls=0;
    let retryClockNow=9000;
    const retryNoClockStore=createTaskLeaseStore({
      clock:()=>{retryClockCalls++;return retryClockNow;}, leaseMs:10
    });
    const maxAttempts=retryAllowed ? 1 : 3;
    retryNoClockStore.enqueue({...base,workUnitId:'wu-retry-no-clock-'+retryAllowed,
      deadline:9500,maxAttempts});
    const retryNoClockLease=retryNoClockStore.acquire(
      'wu-retry-no-clock-'+retryAllowed,'worker-retry-no-clock',0);
    const retryNoClockStarted=retryNoClockStore.start(
      'wu-retry-no-clock-'+retryAllowed,retryNoClockLease.token);
    retryClockNow=retryNoClockStarted.lease.expiresAt;
    const retryNoClockExpiry=retryNoClockStore.expire('wu-retry-no-clock-'+retryAllowed);
    if (!retryNoClockExpiry.ok) throw new Error('retry no-clock expiry setup failed');
    retryClockCalls=0;
    const beforeNoClock=retryNoClockStore.inspect('wu-retry-no-clock-'+retryAllowed);
    const noClockResult=retryNoClockStore.reconcileRetry(
      'wu-retry-no-clock-'+retryAllowed,beforeNoClock.stateRevision,'no_effect',retryAllowed);
    const afterNoClock=retryNoClockStore.inspect('wu-retry-no-clock-'+retryAllowed);
    tests.push(['retry denial does not invoke injected clock: '+retryAllowed,
      !noClockResult.ok && noClockResult.reason==='retry_not_permitted' &&
      retryClockCalls===0 && afterNoClock.state==='failed' &&
      afterNoClock.stateRevision===beforeNoClock.stateRevision+1]);
  }

  let retryDeadlineNow=10000;
  let retryDeadlineClockCalls=0;
  const retryDeadlineStore=createTaskLeaseStore({
    clock:()=>{retryDeadlineClockCalls++;return retryDeadlineNow;},
    leaseMs:10
  });
  retryDeadlineStore.enqueue({...base,workUnitId:'wu-retry-deadline-boundary',
    deadline:10100,maxAttempts:3});
  const retryDeadlineLease=retryDeadlineStore.acquire(
    'wu-retry-deadline-boundary','worker-retry-deadline',0);
  const retryDeadlineStarted=retryDeadlineStore.start(
    'wu-retry-deadline-boundary',retryDeadlineLease.token);
  retryDeadlineNow=retryDeadlineStarted.lease.expiresAt;
  const retryDeadlineExpired=retryDeadlineStore.expire('wu-retry-deadline-boundary');
  if (!retryDeadlineExpired.ok) throw new Error('retry deadline expiry setup failed');
  retryDeadlineNow=10100;
  retryDeadlineClockCalls=0;
  const retryDeadlineBefore=retryDeadlineStore.inspect('wu-retry-deadline-boundary');
  const retryDeadlineResult=retryDeadlineStore.reconcileRetry(
    'wu-retry-deadline-boundary',retryDeadlineBefore.stateRevision,'no_effect',true);
  const retryDeadlineAfter=retryDeadlineStore.inspect('wu-retry-deadline-boundary');
  const retryDeadlineStale=retryDeadlineStore.reconcileRetry(
    'wu-retry-deadline-boundary',retryDeadlineBefore.stateRevision,'no_effect',true);
  tests.push(['retry deadline equality fails exactly once and stale retry skips clock',
    !retryDeadlineResult.ok && retryDeadlineResult.reason==='retry_not_permitted' &&
    retryDeadlineClockCalls===1 && retryDeadlineAfter.state==='failed' &&
    retryDeadlineAfter.stateRevision===retryDeadlineBefore.stateRevision+1 &&
    !retryDeadlineStale.ok && retryDeadlineStale.reason==='stale_or_not_expired' &&
    retryDeadlineClockCalls===1]);

  let retryBeforeDeadlineNow=20000;
  let retryBeforeDeadlineClockCalls=0;
  const retryBeforeDeadlineStore=createTaskLeaseStore({
    clock:()=>{retryBeforeDeadlineClockCalls++;return retryBeforeDeadlineNow;},
    leaseMs:10
  });
  retryBeforeDeadlineStore.enqueue({...base,workUnitId:'wu-retry-before-deadline',
    deadline:20100,maxAttempts:3});
  const retryBeforeDeadlineLease=retryBeforeDeadlineStore.acquire(
    'wu-retry-before-deadline','worker-retry-before-deadline',0);
  const retryBeforeDeadlineStarted=retryBeforeDeadlineStore.start(
    'wu-retry-before-deadline',retryBeforeDeadlineLease.token);
  retryBeforeDeadlineNow=retryBeforeDeadlineStarted.lease.expiresAt;
  retryBeforeDeadlineStore.expire('wu-retry-before-deadline');
  retryBeforeDeadlineNow=20099;
  retryBeforeDeadlineClockCalls=0;
  const retryBeforeDeadlineRecord=retryBeforeDeadlineStore.inspect('wu-retry-before-deadline');
  const retryBeforeDeadlineResult=retryBeforeDeadlineStore.reconcileRetry(
    'wu-retry-before-deadline',retryBeforeDeadlineRecord.stateRevision,'no_effect',true);
  const retryBeforeDeadlineAfter=retryBeforeDeadlineStore.inspect('wu-retry-before-deadline');
  const retryBeforeDeadlineStale=retryBeforeDeadlineStore.reconcileRetry(
    'wu-retry-before-deadline',retryBeforeDeadlineRecord.stateRevision,'no_effect',true);
  const retryBeforeDeadlineReplay=retryBeforeDeadlineStore.inspect('wu-retry-before-deadline');
  tests.push(['successful pre-deadline retry rejects stale replay without another clock read',
    !retryBeforeDeadlineStale.ok && retryBeforeDeadlineStale.reason==='stale_or_not_expired' &&
    retryBeforeDeadlineClockCalls===1 &&
    retryBeforeDeadlineReplay.state==='retry_wait' &&
    retryBeforeDeadlineReplay.stateRevision===retryBeforeDeadlineAfter.stateRevision &&
    retryBeforeDeadlineReplay.attempt===retryBeforeDeadlineAfter.attempt &&
    retryBeforeDeadlineReplay.deadline===retryBeforeDeadlineAfter.deadline]);

  tests.push(['retry immediately before deadline remains retryable without consuming an attempt',
    retryBeforeDeadlineResult.ok && retryBeforeDeadlineAfter.state==='retry_wait' &&
    retryBeforeDeadlineAfter.stateRevision===retryBeforeDeadlineRecord.stateRevision+1 &&
    retryBeforeDeadlineAfter.attempt===retryBeforeDeadlineRecord.attempt &&
    retryBeforeDeadlineAfter.deadline===retryBeforeDeadlineRecord.deadline &&
    retryBeforeDeadlineClockCalls===1]);

  let confirmedClockCalls=0;
  let confirmedNow=500;
  const confirmedStore=createTaskLeaseStore({clock:()=>{confirmedClockCalls++;return confirmedNow;},leaseMs:10});
  confirmedStore.enqueue({...base,workUnitId:'wu-confirmed-reconciliation',deadline:700});
  const confirmedLease=confirmedStore.acquire('wu-confirmed-reconciliation','worker-confirmed',0);
  const confirmedStart=confirmedStore.start('wu-confirmed-reconciliation',confirmedLease.token);
  confirmedNow=confirmedStart.lease.expiresAt;
  const confirmedExpiry=confirmedStore.expire('wu-confirmed-reconciliation');
  confirmedClockCalls=0;
  const confirmedBefore=confirmedStore.inspect('wu-confirmed-reconciliation');
  const confirmedResult=confirmedStore.reconcileRetry('wu-confirmed-reconciliation',
    confirmedExpiry.lease.stateRevision,'effect_confirmed',false,
    {capabilityRequestId:'cap-confirmed',receiptId:'receipt-confirmed'});
  const confirmedAfter=confirmedStore.inspect('wu-confirmed-reconciliation');
  tests.push(['confirmed effect reconciliation commits one receipt without retry clock or attempt consumption',
    confirmedResult.ok && confirmedAfter.state==='succeeded' &&
    confirmedAfter.stateRevision===confirmedBefore.stateRevision+1 &&
    confirmedAfter.attempt===confirmedBefore.attempt &&
    confirmedAfter.deadline===confirmedBefore.deadline &&
    confirmedAfter.receipts.length===1 &&
    confirmedAfter.receipts[0].key==='["wu-confirmed-reconciliation","cap-confirmed"]' &&
    confirmedAfter.receipts[0].receiptId==='receipt-confirmed' &&
    Object.isFrozen(confirmedAfter.receipts[0]) &&
    confirmedResult.lease.receipts.length===1 &&
    confirmedResult.lease.receipts[0].key===confirmedAfter.receipts[0].key &&
    Object.isFrozen(confirmedResult.lease.receipts[0]) && confirmedClockCalls===0]);

  const confirmedReplayRevision=confirmedAfter.stateRevision;
  const confirmedReplay=confirmedStore.reconcileRetry('wu-confirmed-reconciliation',
    confirmedExpiry.lease.stateRevision,'effect_confirmed',false,
    {capabilityRequestId:'cap-confirmed',receiptId:'receipt-confirmed'});
  const confirmedReplayAfter=confirmedStore.inspect('wu-confirmed-reconciliation');
  tests.push(['confirmed reconciliation replay is rejected without duplicating receipt',
    !confirmedReplay.ok && confirmedReplay.reason==='stale_or_not_expired' &&
    confirmedReplayAfter.state==='succeeded' &&
    confirmedReplayAfter.stateRevision===confirmedReplayRevision &&
    confirmedReplayAfter.receipts.length===1 &&
    confirmedReplayAfter.receipts[0].receiptId==='receipt-confirmed' &&
    confirmedClockCalls===0]);

  let hostileReceiptClockCalls=0;
  let hostileReceiptNow=900;
  const hostileReceiptStore=createTaskLeaseStore({clock:()=>{hostileReceiptClockCalls++;return hostileReceiptNow;},leaseMs:10});
  hostileReceiptStore.enqueue({...base,workUnitId:'wu-hostile-confirmed-receipt',deadline:1200});
  const hostileReceiptLease=hostileReceiptStore.acquire('wu-hostile-confirmed-receipt','worker-hostile',0);
  const hostileReceiptStart=hostileReceiptStore.start('wu-hostile-confirmed-receipt',hostileReceiptLease.token);
  hostileReceiptNow=hostileReceiptStart.lease.expiresAt;
  hostileReceiptStore.expire('wu-hostile-confirmed-receipt');
  hostileReceiptClockCalls=0;
  const hostileReceiptBefore=hostileReceiptStore.inspect('wu-hostile-confirmed-receipt');
  const hostileReceipt=new Proxy({}, {ownKeys(){throw new Error('receipt ownKeys trap executed');}});
  const hostileReceiptResult=hostileReceiptStore.reconcileRetry('wu-hostile-confirmed-receipt',
    hostileReceiptBefore.stateRevision,'effect_confirmed',false,hostileReceipt);
  const hostileReceiptAfter=hostileReceiptStore.inspect('wu-hostile-confirmed-receipt');
  tests.push(['confirmed reconciliation rejects hostile receipt reflection without mutation',
    !hostileReceiptResult.ok && hostileReceiptResult.reason==='verified_receipt_required' &&
    hostileReceiptAfter.state==='expired' &&
    hostileReceiptAfter.stateRevision===hostileReceiptBefore.stateRevision &&
    hostileReceiptAfter.receipts.length===0 && hostileReceiptClockCalls===0]);

  let hostilePrototypeClockCalls=0;
  let hostilePrototypeClockBlocked=false;
  let hostilePrototypeNow=900;
  const hostilePrototypeStore=createTaskLeaseStore({clock:()=>{
    hostilePrototypeClockCalls++;
    if(hostilePrototypeClockBlocked) throw new Error('retry clock must not run');
    return hostilePrototypeNow;
  },leaseMs:10});
  hostilePrototypeStore.enqueue({...base,workUnitId:'wu-hostile-receipt-prototype',deadline:1200});
  const hostilePrototypeLease=hostilePrototypeStore.acquire('wu-hostile-receipt-prototype','worker-hostile-prototype',0);
  const hostilePrototypeStarted=hostilePrototypeStore.start('wu-hostile-receipt-prototype',hostilePrototypeLease.token);
  hostilePrototypeNow=hostilePrototypeStarted.lease.expiresAt;
  hostilePrototypeStore.expire('wu-hostile-receipt-prototype');
  hostilePrototypeClockCalls=0;
  hostilePrototypeClockBlocked=true;
  const hostilePrototypeBefore=hostilePrototypeStore.inspect('wu-hostile-receipt-prototype');
  const hostilePrototypeReceipt=new Proxy({capabilityRequestId:'cap-prototype',receiptId:'receipt-prototype'},{
    getPrototypeOf(){throw new Error('receipt getPrototypeOf trap executed');}
  });
  let hostilePrototypeThrew=false;
  let hostilePrototypeResult;
  try {
    hostilePrototypeResult=hostilePrototypeStore.reconcileRetry('wu-hostile-receipt-prototype',
      hostilePrototypeBefore.stateRevision,'effect_confirmed',false,hostilePrototypeReceipt);
  } catch {
    hostilePrototypeThrew=true;
  }
  const hostilePrototypeAfter=hostilePrototypeStore.inspect('wu-hostile-receipt-prototype');
  tests.push(['confirmed reconciliation rejects hostile receipt prototype trap without leaking or mutating',
    !hostilePrototypeThrew && !hostilePrototypeResult.ok &&
    hostilePrototypeResult.reason==='verified_receipt_required' &&
    hostilePrototypeAfter.state==='expired' &&
    hostilePrototypeAfter.stateRevision===hostilePrototypeBefore.stateRevision &&
    hostilePrototypeAfter.receipts.length===0 && hostilePrototypeClockCalls===0]);

  let hostileDescriptorClockCalls=0;
  let hostileDescriptorNow=900;
  const hostileDescriptorStore=createTaskLeaseStore({clock:()=>{hostileDescriptorClockCalls++;return hostileDescriptorNow;},leaseMs:10});
  hostileDescriptorStore.enqueue({...base,workUnitId:'wu-hostile-receipt-descriptor',deadline:1200});
  const hostileDescriptorLease=hostileDescriptorStore.acquire('wu-hostile-receipt-descriptor','worker-hostile-descriptor',0);
  const hostileDescriptorStart=hostileDescriptorStore.start('wu-hostile-receipt-descriptor',hostileDescriptorLease.token);
  hostileDescriptorNow=hostileDescriptorStart.lease.expiresAt;
  hostileDescriptorStore.expire('wu-hostile-receipt-descriptor');
  hostileDescriptorClockCalls=0;
  const hostileDescriptorBefore=hostileDescriptorStore.inspect('wu-hostile-receipt-descriptor');
  const hostileGetDescriptorReceipt=new Proxy({capabilityRequestId:'cap-descriptor',receiptId:'receipt-descriptor'},{
    getOwnPropertyDescriptor(){throw new Error('receipt descriptor trap executed');}
  });
  let hostileGetDescriptorThrew=false;
  let hostileGetDescriptorResult;
  try {
    hostileGetDescriptorResult=hostileDescriptorStore.reconcileRetry('wu-hostile-receipt-descriptor',
      hostileDescriptorBefore.stateRevision,'effect_confirmed',false,hostileGetDescriptorReceipt);
  } catch {
    hostileGetDescriptorThrew=true;
  }
  const hostileGetDescriptorAfter=hostileDescriptorStore.inspect('wu-hostile-receipt-descriptor');
  tests.push(['confirmed reconciliation rejects hostile receipt descriptor trap without leaking or mutating',
    !hostileGetDescriptorThrew && !hostileGetDescriptorResult.ok &&
    hostileGetDescriptorResult.reason==='verified_receipt_required' &&
    hostileGetDescriptorAfter.state==='expired' &&
    hostileGetDescriptorAfter.stateRevision===hostileDescriptorBefore.stateRevision &&
    hostileGetDescriptorAfter.receipts.length===0 && hostileDescriptorClockCalls===0]);


  let revokedProxyReceiptClockCalls=0;
  let revokedProxyReceiptNow=900;
  const revokedProxyReceiptStore=createTaskLeaseStore({clock:()=>{revokedProxyReceiptClockCalls++;return revokedProxyReceiptNow;},leaseMs:10});
  revokedProxyReceiptStore.enqueue({...base,workUnitId:'wu-revoked-receipt-proxy',deadline:1200});
  const revokedProxyReceiptLease=revokedProxyReceiptStore.acquire('wu-revoked-receipt-proxy','worker-revoked-proxy',0);
  const revokedProxyReceiptStart=revokedProxyReceiptStore.start('wu-revoked-receipt-proxy',revokedProxyReceiptLease.token);
  revokedProxyReceiptNow=revokedProxyReceiptStart.lease.expiresAt;
  revokedProxyReceiptStore.expire('wu-revoked-receipt-proxy');
  revokedProxyReceiptClockCalls=0;
  const revokedProxyReceiptBefore=revokedProxyReceiptStore.inspect('wu-revoked-receipt-proxy');
  const revocableReceipt=Proxy.revocable({capabilityRequestId:'cap-revoked',receiptId:'receipt-revoked'},{});
  revocableReceipt.revoke();
  let revokedProxyReceiptThrew=false;
  let revokedProxyReceiptResult;
  try {
    revokedProxyReceiptResult=revokedProxyReceiptStore.reconcileRetry('wu-revoked-receipt-proxy',
      revokedProxyReceiptBefore.stateRevision,'effect_confirmed',false,revocableReceipt.proxy);
  } catch {
    revokedProxyReceiptThrew=true;
  }
  const revokedProxyReceiptAfter=revokedProxyReceiptStore.inspect('wu-revoked-receipt-proxy');
  tests.push(['confirmed reconciliation rejects revoked receipt proxies without leaking or mutating',
    !revokedProxyReceiptThrew && !revokedProxyReceiptResult.ok &&
    revokedProxyReceiptResult.reason==='verified_receipt_required' &&
    revokedProxyReceiptAfter.state==='expired' &&
    revokedProxyReceiptAfter.stateRevision===revokedProxyReceiptBefore.stateRevision &&
    revokedProxyReceiptAfter.receipts.length===0 && revokedProxyReceiptClockCalls===0]);

  let hostileAccessorClockCalls=0;
  let hostileAccessorNow=900;
  const hostileAccessorStore=createTaskLeaseStore({clock:()=>{hostileAccessorClockCalls++;return hostileAccessorNow;},leaseMs:10});
  hostileAccessorStore.enqueue({...base,workUnitId:'wu-hostile-receipt-accessor',deadline:1200});
  const hostileAccessorLease=hostileAccessorStore.acquire('wu-hostile-receipt-accessor','worker-hostile-accessor',0);
  const hostileAccessorStart=hostileAccessorStore.start('wu-hostile-receipt-accessor',hostileAccessorLease.token);
  hostileAccessorNow=hostileAccessorStart.lease.expiresAt;
  hostileAccessorStore.expire('wu-hostile-receipt-accessor');
  hostileAccessorClockCalls=0;
  const hostileAccessorBefore=hostileAccessorStore.inspect('wu-hostile-receipt-accessor');
  let hostileAccessorGetterCalls=0;
  const hostileAccessorReceipt={capabilityRequestId:'cap-accessor',get receiptId(){
    hostileAccessorGetterCalls++;
    throw new Error('receipt accessor must not execute');
  }};
  let hostileAccessorThrew=false;
  let hostileAccessorResult;
  try {
    hostileAccessorResult=hostileAccessorStore.reconcileRetry('wu-hostile-receipt-accessor',
      hostileAccessorBefore.stateRevision,'effect_confirmed',false,hostileAccessorReceipt);
  } catch {
    hostileAccessorThrew=true;
  }
  const hostileAccessorAfter=hostileAccessorStore.inspect('wu-hostile-receipt-accessor');
  tests.push(['confirmed reconciliation rejects receipt accessors without invoking getters or mutating',
    !hostileAccessorThrew && !hostileAccessorResult.ok &&
    hostileAccessorResult.reason==='verified_receipt_required' &&
    hostileAccessorGetterCalls===0 && hostileAccessorAfter.state==='expired' &&
    hostileAccessorAfter.stateRevision===hostileAccessorBefore.stateRevision &&
    hostileAccessorAfter.receipts.length===0 && hostileAccessorClockCalls===0]);

  let nullPrototypeClockCalls=0;
  let nullPrototypeNow=900;
  const nullPrototypeStore=createTaskLeaseStore({clock:()=>{nullPrototypeClockCalls++;return nullPrototypeNow;},leaseMs:10});
  nullPrototypeStore.enqueue({...base,workUnitId:'wu-null-prototype-receipt',deadline:1200});
  const nullPrototypeLease=nullPrototypeStore.acquire('wu-null-prototype-receipt','worker-null-prototype',0);
  const nullPrototypeStart=nullPrototypeStore.start('wu-null-prototype-receipt',nullPrototypeLease.token);
  nullPrototypeNow=nullPrototypeStart.lease.expiresAt;
  nullPrototypeStore.expire('wu-null-prototype-receipt');
  nullPrototypeClockCalls=0;
  const nullPrototypeBefore=nullPrototypeStore.inspect('wu-null-prototype-receipt');
  const nullPrototypeReceipt=Object.assign(Object.create(null),{
    capabilityRequestId:'cap-null-prototype',receiptId:'receipt-null-prototype'
  });
  const nullPrototypeResult=nullPrototypeStore.reconcileRetry('wu-null-prototype-receipt',
    nullPrototypeBefore.stateRevision,'effect_confirmed',false,nullPrototypeReceipt);
  const nullPrototypeAfter=nullPrototypeStore.inspect('wu-null-prototype-receipt');
  tests.push(['confirmed reconciliation accepts safe null-prototype data receipt',
    nullPrototypeResult.ok && nullPrototypeAfter.state==='succeeded' &&
    nullPrototypeAfter.stateRevision===nullPrototypeBefore.stateRevision+1 &&
    nullPrototypeAfter.receipts.length===1 &&
    nullPrototypeAfter.receipts[0].receiptId==='receipt-null-prototype' &&
    nullPrototypeClockCalls===0]);

  let reentrantCompleteNow=100;
  let reentrantCompleteStore;
  let reentrantCompleteCancelResult=null;
  reentrantCompleteStore=createTaskLeaseStore({
    clock:()=>reentrantCompleteNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='complete')
        reentrantCompleteCancelResult=reentrantCompleteStore.cancel(record.workUnitId,record.stateRevision);
      return true;
    }
  });
  reentrantCompleteStore.enqueue({...base,workUnitId:'wu-reentrant-complete',deadline:1200});
  const reentrantCompleteLease=reentrantCompleteStore.acquire('wu-reentrant-complete','worker-reentrant',0);
  const reentrantCompleteStart=reentrantCompleteStore.start('wu-reentrant-complete',reentrantCompleteLease.token);
  const reentrantCompleteBefore=reentrantCompleteStore.inspect('wu-reentrant-complete');
  const reentrantCompleteResult=reentrantCompleteStore.complete('wu-reentrant-complete',reentrantCompleteStart.token,[]);
  const reentrantCompleteAfter=reentrantCompleteStore.inspect('wu-reentrant-complete');
  tests.push(['complete does not overwrite reentrant authorization transition',
    reentrantCompleteCancelResult?.ok===true &&
    reentrantCompleteResult.ok===false && reentrantCompleteResult.reason==='stale_fence' &&
    reentrantCompleteAfter.state==='cancelled' &&
    reentrantCompleteAfter.stateRevision===reentrantCompleteBefore.stateRevision+1 &&
    reentrantCompleteAfter.receipts.length===0]);

  let reentrantRenewNow=100;
  let reentrantRenewStore;
  let reentrantRenewToken=null;
  let reentrantRenewResult=null;
  reentrantRenewStore=createTaskLeaseStore({
    clock:()=>reentrantRenewNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='complete') {
        reentrantRenewNow=105;
        reentrantRenewResult=reentrantRenewStore.renew(record.workUnitId,
          reentrantRenewToken,reentrantRenewStore.inspect(record.workUnitId).expiresAt);
      }
      return true;
    }
  });
  reentrantRenewStore.enqueue({...base,workUnitId:'wu-reentrant-renew-complete',deadline:1200});
  const reentrantRenewLease=reentrantRenewStore.acquire('wu-reentrant-renew-complete','worker-reentrant-renew',0);
  const reentrantRenewStart=reentrantRenewStore.start('wu-reentrant-renew-complete',reentrantRenewLease.token);
  reentrantRenewToken=reentrantRenewStart.token;
  const reentrantRenewBefore=reentrantRenewStore.inspect('wu-reentrant-renew-complete');
  const reentrantRenewComplete=reentrantRenewStore.complete('wu-reentrant-renew-complete',reentrantRenewToken,[]);
  const reentrantRenewAfter=reentrantRenewStore.inspect('wu-reentrant-renew-complete');
  tests.push(['complete preserves reentrant authorization renewal and rejects stale outer commit',
    reentrantRenewResult?.ok===true &&
    reentrantRenewComplete.ok===false && reentrantRenewComplete.reason==='stale_fence' &&
    reentrantRenewAfter.state==='running' &&
    reentrantRenewAfter.stateRevision===reentrantRenewBefore.stateRevision+1 &&
    reentrantRenewAfter.receipts.length===0 &&
    reentrantRenewAfter.expiresAt>reentrantRenewBefore.expiresAt]);

  let rejectedRenewNow=200;
  let rejectedRenewStore;
  let rejectedRenewResult=null;
  rejectedRenewStore=createTaskLeaseStore({
    clock:()=>rejectedRenewNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='complete')
        rejectedRenewResult=rejectedRenewStore.renew(record.workUnitId,
          rejectedRenewToken,rejectedRenewStore.inspect(record.workUnitId).expiresAt+1);
      return true;
    }
  });
  rejectedRenewStore.enqueue({...base,workUnitId:'wu-rejected-reentrant-renew',deadline:1200});
  const rejectedRenewLease=rejectedRenewStore.acquire('wu-rejected-reentrant-renew','worker-rejected-renew',0);
  const rejectedRenewStart=rejectedRenewStore.start('wu-rejected-reentrant-renew',rejectedRenewLease.token);
  const rejectedRenewToken=rejectedRenewStart.token;
  const rejectedRenewBefore=rejectedRenewStore.inspect('wu-rejected-reentrant-renew');
  const rejectedRenewComplete=rejectedRenewStore.complete('wu-rejected-reentrant-renew',rejectedRenewToken,[]);
  const rejectedRenewAfter=rejectedRenewStore.inspect('wu-rejected-reentrant-renew');
  tests.push(['stale reentrant renewal cannot block an otherwise valid completion',
    rejectedRenewResult?.ok===false && rejectedRenewResult.reason==='lease_expired_or_stale' &&
    rejectedRenewComplete.ok===true && rejectedRenewAfter.state==='succeeded' &&
    rejectedRenewAfter.stateRevision===rejectedRenewBefore.stateRevision+1 &&
    rejectedRenewAfter.receipts.length===0]);

  let deniedRenewNow=300;
  let deniedRenewStore;
  let deniedRenewToken=null;
  let deniedRenewResult=null;
  deniedRenewStore=createTaskLeaseStore({
    clock:()=>deniedRenewNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='complete')
        deniedRenewResult=deniedRenewStore.renew(record.workUnitId,
          deniedRenewToken,deniedRenewStore.inspect(record.workUnitId).expiresAt);
      return phase!=='renew';
    }
  });
  deniedRenewStore.enqueue({...base,workUnitId:'wu-denied-reentrant-renew',deadline:1200});
  const deniedRenewLease=deniedRenewStore.acquire('wu-denied-reentrant-renew','worker-denied-renew',0);
  const deniedRenewStart=deniedRenewStore.start('wu-denied-reentrant-renew',deniedRenewLease.token);
  deniedRenewToken=deniedRenewStart.token;
  const deniedRenewBefore=deniedRenewStore.inspect('wu-denied-reentrant-renew');
  const deniedRenewComplete=deniedRenewStore.complete('wu-denied-reentrant-renew',deniedRenewToken,[]);
  const deniedRenewAfter=deniedRenewStore.inspect('wu-denied-reentrant-renew');
  tests.push(['denied reentrant renewal fences the outer completion',
    deniedRenewResult?.ok===false && deniedRenewResult.reason==='denied' &&
    deniedRenewComplete.ok===false && deniedRenewComplete.reason==='stale_fence' &&
    deniedRenewAfter.state==='denied' &&
    deniedRenewAfter.stateRevision===deniedRenewBefore.stateRevision+1 &&
    deniedRenewAfter.receipts.length===0]);

  let throwingReentrantNow=400;
  let throwingReentrantStore;
  let throwingReentrantCancel=null;
  throwingReentrantStore=createTaskLeaseStore({
    clock:()=>throwingReentrantNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='complete') {
        throwingReentrantCancel=throwingReentrantStore.cancel(record.workUnitId,record.stateRevision);
        throw new Error('authorization callback failed after reentrant transition');
      }
      return true;
    }
  });
  throwingReentrantStore.enqueue({...base,workUnitId:'wu-reentrant-throw-after-cancel',deadline:1200});
  const throwingReentrantLease=throwingReentrantStore.acquire('wu-reentrant-throw-after-cancel','worker-reentrant-throw',0);
  const throwingReentrantStart=throwingReentrantStore.start('wu-reentrant-throw-after-cancel',throwingReentrantLease.token);
  const throwingReentrantBefore=throwingReentrantStore.inspect('wu-reentrant-throw-after-cancel');
  const throwingReentrantComplete=throwingReentrantStore.complete('wu-reentrant-throw-after-cancel',throwingReentrantStart.token,[]);
  const throwingReentrantAfter=throwingReentrantStore.inspect('wu-reentrant-throw-after-cancel');
  tests.push(['reentrant transition remains fenced when authorization subsequently throws',
    throwingReentrantCancel?.ok===true &&
    throwingReentrantComplete.ok===false && throwingReentrantComplete.reason==='stale_fence' &&
    throwingReentrantAfter.state==='cancelled' &&
    throwingReentrantAfter.stateRevision===throwingReentrantBefore.stateRevision+1 &&
    throwingReentrantAfter.receipts.length===0]);

  let throwingAuthorizationNow=500;
  let throwingAuthorizationStore;
  throwingAuthorizationStore=createTaskLeaseStore({
    clock:()=>throwingAuthorizationNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='complete') throw new Error('authorization unavailable');
      return true;
    }
  });
  throwingAuthorizationStore.enqueue({...base,workUnitId:'wu-authorization-throws',deadline:1200});
  const throwingAuthorizationLease=throwingAuthorizationStore.acquire('wu-authorization-throws','worker-authorization-throws',0);
  const throwingAuthorizationStart=throwingAuthorizationStore.start('wu-authorization-throws',throwingAuthorizationLease.token);
  const throwingAuthorizationBefore=throwingAuthorizationStore.inspect('wu-authorization-throws');
  const throwingAuthorizationComplete=throwingAuthorizationStore.complete('wu-authorization-throws',throwingAuthorizationStart.token,[]);
  const throwingAuthorizationAfter=throwingAuthorizationStore.inspect('wu-authorization-throws');
  tests.push(['authorization exception fails closed without reentrant mutation',
    throwingAuthorizationComplete.ok===false && throwingAuthorizationComplete.reason==='denied' &&
    throwingAuthorizationAfter.state==='denied' &&
    throwingAuthorizationAfter.stateRevision===throwingAuthorizationBefore.stateRevision+1 &&
    throwingAuthorizationAfter.receipts.length===0]);

  let throwingEffectNow=600;
  let throwingEffectStore;
  throwingEffectStore=createTaskLeaseStore({
    clock:()=>throwingEffectNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='effect') throw new Error('effect authorization unavailable');
      return true;
    }
  });
  throwingEffectStore.enqueue({...base,workUnitId:'wu-effect-authorization-throws',deadline:1200});
  const throwingEffectLease=throwingEffectStore.acquire('wu-effect-authorization-throws','worker-effect-throws',0);
  const throwingEffectStart=throwingEffectStore.start('wu-effect-authorization-throws',throwingEffectLease.token);
  const throwingEffectBefore=throwingEffectStore.inspect('wu-effect-authorization-throws');
  const throwingEffectCommit=throwingEffectStore.commitReceipt('wu-effect-authorization-throws',
    throwingEffectStart.token,'cap-effect-throws','receipt-effect-throws');
  const throwingEffectAfter=throwingEffectStore.inspect('wu-effect-authorization-throws');
  tests.push(['effect authorization exception fails closed without committing a receipt',
    throwingEffectCommit.ok===false && throwingEffectCommit.reason==='denied' &&
    throwingEffectAfter.state==='denied' &&
    throwingEffectAfter.stateRevision===throwingEffectBefore.stateRevision+1 &&
    throwingEffectAfter.receipts.length===0]);

  let reentrantEffectNow=700;
  let reentrantEffectStore;
  let reentrantEffectCancel=null;
  reentrantEffectStore=createTaskLeaseStore({
    clock:()=>reentrantEffectNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='effect')
        reentrantEffectCancel=reentrantEffectStore.cancel(record.workUnitId,record.stateRevision);
      return true;
    }
  });
  reentrantEffectStore.enqueue({...base,workUnitId:'wu-effect-reentrant-cancel',deadline:1200});
  const reentrantEffectLease=reentrantEffectStore.acquire('wu-effect-reentrant-cancel','worker-effect-reentrant',0);
  const reentrantEffectStart=reentrantEffectStore.start('wu-effect-reentrant-cancel',reentrantEffectLease.token);
  const reentrantEffectBefore=reentrantEffectStore.inspect('wu-effect-reentrant-cancel');
  const reentrantEffectCommit=reentrantEffectStore.commitReceipt('wu-effect-reentrant-cancel',
    reentrantEffectStart.token,'cap-effect-reentrant','receipt-effect-reentrant');
  const reentrantEffectAfter=reentrantEffectStore.inspect('wu-effect-reentrant-cancel');
  tests.push(['reentrant cancellation fences effect receipt commit',
    reentrantEffectCancel?.ok===true &&
    reentrantEffectCommit.ok===false && reentrantEffectCommit.reason==='stale_fence' &&
    reentrantEffectAfter.state==='cancelled' &&
    reentrantEffectAfter.stateRevision===reentrantEffectBefore.stateRevision+1 &&
    reentrantEffectAfter.receipts.length===0]);


  let deniedReentrantEffectAuthorizationCalls=0;
  let deniedReentrantCancelAuthorizationCalls=0;
  let deniedReentrantEffectNow=800;
  let deniedReentrantEffectStore;
  let deniedReentrantEffectCancel=null;
  let deniedReentrantEffectSecondCancel=null;
  deniedReentrantEffectStore=createTaskLeaseStore({
    clock:()=>deniedReentrantEffectNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='effect') {
        deniedReentrantEffectAuthorizationCalls++;
        deniedReentrantEffectCancel=deniedReentrantEffectStore.cancel(record.workUnitId,record.stateRevision);
        deniedReentrantEffectSecondCancel=deniedReentrantEffectStore.cancel(record.workUnitId,record.stateRevision);
      }
      if (phase==='cancel') deniedReentrantCancelAuthorizationCalls++;
      return phase !== 'effect';
    }
  });
  deniedReentrantEffectStore.enqueue({...base,workUnitId:'wu-effect-reentrant-denial',deadline:1200});
  const deniedReentrantEffectLease=deniedReentrantEffectStore.acquire('wu-effect-reentrant-denial','worker-effect-reentrant-denial',0);
  const deniedReentrantEffectStart=deniedReentrantEffectStore.start('wu-effect-reentrant-denial',deniedReentrantEffectLease.token);
  const deniedReentrantEffectBefore=deniedReentrantEffectStore.inspect('wu-effect-reentrant-denial');
  const deniedReentrantEffectCommit=deniedReentrantEffectStore.commitReceipt('wu-effect-reentrant-denial',
    deniedReentrantEffectStart.token,'cap-effect-reentrant-denial','receipt-effect-reentrant-denial');
  const deniedReentrantEffectAfter=deniedReentrantEffectStore.inspect('wu-effect-reentrant-denial');
  tests.push(['reentrant cancellation fences denied effect authorization',
    deniedReentrantEffectAuthorizationCalls===1 && deniedReentrantCancelAuthorizationCalls===1 &&
    deniedReentrantEffectCancel?.ok===true &&
    deniedReentrantEffectSecondCancel?.ok===false &&
    deniedReentrantEffectSecondCancel.reason==='stale_revision' &&
    deniedReentrantEffectCommit.ok===false && deniedReentrantEffectCommit.reason==='stale_fence' &&
    deniedReentrantEffectAfter.state==='cancelled' &&
    deniedReentrantEffectAfter.stateRevision===deniedReentrantEffectBefore.stateRevision+1 &&
    deniedReentrantEffectAfter.receipts.length===0]);

  let throwingEffectAuthorizationCalls=0;
  let throwingEffectReentrantNow=900;
  let throwingEffectReentrantStore;
  let throwingEffectReentrantCancel=null;
  throwingEffectReentrantStore=createTaskLeaseStore({
    clock:()=>throwingEffectReentrantNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='effect') {
        throwingEffectAuthorizationCalls++;
        throwingEffectReentrantCancel=throwingEffectReentrantStore.cancel(record.workUnitId,record.stateRevision);
        throw new Error('effect authorization failed after reentrant cancellation');
      }
      return true;
    }
  });
  throwingEffectReentrantStore.enqueue({...base,workUnitId:'wu-effect-reentrant-throw',deadline:1200});
  const throwingEffectReentrantLease=throwingEffectReentrantStore.acquire('wu-effect-reentrant-throw','worker-effect-reentrant-throw',0);
  const throwingEffectReentrantStart=throwingEffectReentrantStore.start('wu-effect-reentrant-throw',throwingEffectReentrantLease.token);
  const throwingEffectReentrantBefore=throwingEffectReentrantStore.inspect('wu-effect-reentrant-throw');
  const throwingEffectReentrantCommit=throwingEffectReentrantStore.commitReceipt('wu-effect-reentrant-throw',
    throwingEffectReentrantStart.token,'cap-effect-reentrant-throw','receipt-effect-reentrant-throw');
  const throwingEffectReentrantAfter=throwingEffectReentrantStore.inspect('wu-effect-reentrant-throw');
  tests.push(['reentrant cancellation fences effect authorization exception',
    throwingEffectAuthorizationCalls===1 && throwingEffectReentrantCancel?.ok===true &&
    throwingEffectReentrantCommit.ok===false && throwingEffectReentrantCommit.reason==='stale_fence' &&
    throwingEffectReentrantAfter.state==='cancelled' &&
    throwingEffectReentrantAfter.stateRevision===throwingEffectReentrantBefore.stateRevision+1 &&
    throwingEffectReentrantAfter.receipts.length===0]);

  let throwingCancelNow=1000;
  let throwingCancelAuthorizationCalls=0;
  const throwingCancelStore=createTaskLeaseStore({
    clock:()=>throwingCancelNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='cancel') { throwingCancelAuthorizationCalls++; throw new Error('cancel authorization unavailable'); }
      return true;
    }
  });
  throwingCancelStore.enqueue({...base,workUnitId:'wu-cancel-authorization-throws',deadline:1200});
  const throwingCancelLease=throwingCancelStore.acquire('wu-cancel-authorization-throws','worker-cancel-throws',0);
  const throwingCancelStart=throwingCancelStore.start('wu-cancel-authorization-throws',throwingCancelLease.token);
  const throwingCancelBefore=throwingCancelStore.inspect('wu-cancel-authorization-throws');
  const throwingCancelResult=throwingCancelStore.cancel('wu-cancel-authorization-throws',throwingCancelBefore.stateRevision);
  const throwingCancelAfter=throwingCancelStore.inspect('wu-cancel-authorization-throws');
  tests.push(['cancel authorization exception denies without mutating the running lease',
    throwingCancelAuthorizationCalls===1 && throwingCancelStart.ok===true &&
    throwingCancelResult.ok===false && throwingCancelResult.reason==='denied' &&
    throwingCancelAfter.state==='running' &&
    throwingCancelAfter.stateRevision===throwingCancelBefore.stateRevision &&
    throwingCancelAfter.receipts.length===0]);


  let reentrantCancelNow=1100;
  let reentrantCancelStore;
  let reentrantCancelComplete=null;
  reentrantCancelStore=createTaskLeaseStore({
    clock:()=>reentrantCancelNow,
    leaseMs:10,
    authorize:(record,phase)=>{
      if (phase==='cancel')
        reentrantCancelComplete=reentrantCancelStore.complete(record.workUnitId,
          reentrantCancelStore.inspect(record.workUnitId) && reentrantCancelToken, []);
      return true;
    }
  });
  reentrantCancelStore.enqueue({...base,workUnitId:'wu-cancel-reentrant-complete',deadline:1400});
  const reentrantCancelLease=reentrantCancelStore.acquire('wu-cancel-reentrant-complete','worker-cancel-reentrant',0);
  const reentrantCancelStart=reentrantCancelStore.start('wu-cancel-reentrant-complete',reentrantCancelLease.token);
  const reentrantCancelToken=reentrantCancelStart.token;
  const reentrantCancelBefore=reentrantCancelStore.inspect('wu-cancel-reentrant-complete');
  const reentrantCancelResult=reentrantCancelStore.cancel('wu-cancel-reentrant-complete',reentrantCancelBefore.stateRevision);
  const reentrantCancelAfter=reentrantCancelStore.inspect('wu-cancel-reentrant-complete');
  tests.push(['reentrant completion fences outer cancellation', 
    reentrantCancelComplete?.ok===true &&
    reentrantCancelResult.ok===false && reentrantCancelResult.reason==='stale_revision' &&
    reentrantCancelAfter.state==='succeeded' &&
    reentrantCancelAfter.stateRevision===reentrantCancelBefore.stateRevision+1 &&
    reentrantCancelAfter.receipts.length===0]);

  let reentrantExpireClockCalls=0;
  let reentrantExpireNow=1300;
  let reentrantExpireStore;
  let reenterOnNextClock=false;
  let reentrantExpireCancel=null;
  reentrantExpireStore=createTaskLeaseStore({
    clock:()=>{
      reentrantExpireClockCalls++;
      if (reenterOnNextClock) {
        reenterOnNextClock=false;
        const observed=reentrantExpireStore.inspect('wu-expire-reentrant-cancel');
        reentrantExpireCancel=reentrantExpireStore.cancel(
          'wu-expire-reentrant-cancel',observed.stateRevision);
      }
      return reentrantExpireNow;
    },
    leaseMs:10
  });
  reentrantExpireStore.enqueue({...base,workUnitId:'wu-expire-reentrant-cancel',deadline:1500});
  const reentrantExpireLease=reentrantExpireStore.acquire(
    'wu-expire-reentrant-cancel','worker-expire-reentrant',0);
  const reentrantExpireStart=reentrantExpireStore.start(
    'wu-expire-reentrant-cancel',reentrantExpireLease.token);
  const reentrantExpireBefore=reentrantExpireStore.inspect('wu-expire-reentrant-cancel');
  reentrantExpireNow=reentrantExpireBefore.expiresAt;
  const reentrantExpireClockCallsBefore=reentrantExpireClockCalls;
  reenterOnNextClock=true;
  const reentrantExpireResult=reentrantExpireStore.expire('wu-expire-reentrant-cancel');
  const reentrantExpireAfter=reentrantExpireStore.inspect('wu-expire-reentrant-cancel');
  tests.push(['reentrant cancellation during clock read fences expiry',
    reentrantExpireStart.ok===true && reentrantExpireCancel?.ok===true &&
    reentrantExpireClockCalls===reentrantExpireClockCallsBefore+1 &&
    reentrantExpireResult.ok===false && reentrantExpireResult.reason==='stale_revision' &&
    reentrantExpireAfter.state==='cancelled' &&
    reentrantExpireAfter.stateRevision===reentrantExpireBefore.stateRevision+1 &&
    reentrantExpireAfter.receipts.length===0]);

  let expireClockThrowNow=()=>1600;
  const expireClockThrowStore=createTaskLeaseStore({
    clock:()=>expireClockThrowNow(),
    leaseMs:10
  });
  expireClockThrowStore.enqueue({...base,workUnitId:'wu-expire-clock-throws',deadline:1900});
  const expireClockThrowLease=expireClockThrowStore.acquire(
    'wu-expire-clock-throws','worker-expire-clock-throws',0);
  const expireClockThrowStart=expireClockThrowStore.start(
    'wu-expire-clock-throws',expireClockThrowLease.token);
  const expireClockThrowBefore=expireClockThrowStore.inspect('wu-expire-clock-throws');
  expireClockThrowNow=()=>{throw new Error('clock unavailable');};
  let expireClockThrowObserved=false;
  try { expireClockThrowStore.expire('wu-expire-clock-throws'); }
  catch (error) { expireClockThrowObserved=error.message==='clock unavailable'; }
  const expireClockThrowAfter=expireClockThrowStore.inspect('wu-expire-clock-throws');
  tests.push(['expiry clock exception leaves the active lease unchanged',
    expireClockThrowStart.ok===true && expireClockThrowObserved &&
    expireClockThrowAfter.state===expireClockThrowBefore.state &&
    expireClockThrowAfter.stateRevision===expireClockThrowBefore.stateRevision &&
    expireClockThrowAfter.expiresAt===expireClockThrowBefore.expiresAt &&
    expireClockThrowAfter.receipts.length===0]);

  let expireClockInvalidNow=()=>1600;
  let expireClockInvalidCalls=0;
  const expireClockInvalidStore=createTaskLeaseStore({
    clock:()=>{expireClockInvalidCalls++;return expireClockInvalidNow();},
    leaseMs:10
  });
  expireClockInvalidStore.enqueue({...base,workUnitId:'wu-expire-clock-invalid',deadline:1900});
  const expireClockInvalidLease=expireClockInvalidStore.acquire(
    'wu-expire-clock-invalid','worker-expire-clock-invalid',0);
  const expireClockInvalidStart=expireClockInvalidStore.start(
    'wu-expire-clock-invalid',expireClockInvalidLease.token);
  const expireClockInvalidBefore=expireClockInvalidStore.inspect('wu-expire-clock-invalid');
  expireClockInvalidCalls=0;
  expireClockInvalidNow=()=>NaN;
  let expireClockInvalidObserved=false;
  try { expireClockInvalidStore.expire('wu-expire-clock-invalid'); }
  catch (error) { expireClockInvalidObserved=error instanceof RangeError; }
  const expireClockInvalidAfter=expireClockInvalidStore.inspect('wu-expire-clock-invalid');
  tests.push(['expiry rejects invalid clock value without mutating active lease',
    expireClockInvalidStart.ok===true && expireClockInvalidObserved &&
    expireClockInvalidCalls===1 &&
    expireClockInvalidAfter.state===expireClockInvalidBefore.state &&
    expireClockInvalidAfter.stateRevision===expireClockInvalidBefore.stateRevision &&
    expireClockInvalidAfter.expiresAt===expireClockInvalidBefore.expiresAt &&
    expireClockInvalidAfter.receipts.length===0]);

  let expireReentrantThrowNow=1700;
  let expireReentrantThrowStore;
  let expireReentrantThrowCancel=null;
  let expireReentrantThrowOnce=false;
  expireReentrantThrowStore=createTaskLeaseStore({
    clock:()=>{
      if (expireReentrantThrowOnce) {
        expireReentrantThrowOnce=false;
        const observed=expireReentrantThrowStore.inspect('wu-expire-reentrant-throw');
        expireReentrantThrowCancel=expireReentrantThrowStore.cancel(
          'wu-expire-reentrant-throw',observed.stateRevision);
        throw new Error('clock failed after reentrant cancellation');
      }
      return expireReentrantThrowNow;
    },
    leaseMs:10
  });
  expireReentrantThrowStore.enqueue({...base,workUnitId:'wu-expire-reentrant-throw',deadline:2000});
  const expireReentrantThrowLease=expireReentrantThrowStore.acquire(
    'wu-expire-reentrant-throw','worker-expire-reentrant-throw',0);
  const expireReentrantThrowStart=expireReentrantThrowStore.start(
    'wu-expire-reentrant-throw',expireReentrantThrowLease.token);
  const expireReentrantThrowBefore=expireReentrantThrowStore.inspect('wu-expire-reentrant-throw');
  expireReentrantThrowOnce=true;
  let expireReentrantThrowObserved=false;
  try { expireReentrantThrowStore.expire('wu-expire-reentrant-throw'); }
  catch (error) { expireReentrantThrowObserved=error.message==='clock failed after reentrant cancellation'; }
  const expireReentrantThrowAfter=expireReentrantThrowStore.inspect('wu-expire-reentrant-throw');
  tests.push(['reentrant cancellation remains authoritative when expiry clock subsequently throws',
    expireReentrantThrowStart.ok===true && expireReentrantThrowCancel?.ok===true &&
    expireReentrantThrowObserved &&
    expireReentrantThrowAfter.state==='cancelled' &&
    expireReentrantThrowAfter.stateRevision===expireReentrantThrowBefore.stateRevision+1 &&
    expireReentrantThrowAfter.receipts.length===0]);

  let expireReentrantCompleteNow=1750;
  let expireReentrantCompleteStore;
  let expireReentrantCompleteToken=null;
  let expireReentrantCompleteResult=null;
  let expireReentrantCompleteOnce=false;
  expireReentrantCompleteStore=createTaskLeaseStore({
    clock:()=>{
      if (expireReentrantCompleteOnce) {
        expireReentrantCompleteOnce=false;
        expireReentrantCompleteResult=expireReentrantCompleteStore.complete(
          'wu-expire-reentrant-complete-throw',expireReentrantCompleteToken);
        throw new Error('clock failed after reentrant completion');
      }
      return expireReentrantCompleteNow;
    },
    leaseMs:10
  });
  expireReentrantCompleteStore.enqueue({...base,workUnitId:'wu-expire-reentrant-complete-throw',deadline:2000});
  const expireReentrantCompleteLease=expireReentrantCompleteStore.acquire(
    'wu-expire-reentrant-complete-throw','worker-expire-reentrant-complete',0);
  const expireReentrantCompleteStart=expireReentrantCompleteStore.start(
    'wu-expire-reentrant-complete-throw',expireReentrantCompleteLease.token);
  expireReentrantCompleteToken=expireReentrantCompleteStart.token;
  const expireReentrantCompleteBefore=expireReentrantCompleteStore.inspect(
    'wu-expire-reentrant-complete-throw');
  expireReentrantCompleteOnce=true;
  let expireReentrantCompleteObserved=false;
  try { expireReentrantCompleteStore.expire('wu-expire-reentrant-complete-throw'); }
  catch (error) {
    expireReentrantCompleteObserved=error.message==='clock failed after reentrant completion';
  }
  const expireReentrantCompleteAfter=expireReentrantCompleteStore.inspect(
    'wu-expire-reentrant-complete-throw');
  tests.push(['reentrant completion remains authoritative when expiry clock subsequently throws',
    expireReentrantCompleteStart.ok===true && expireReentrantCompleteResult?.ok===true &&
    expireReentrantCompleteObserved &&
    expireReentrantCompleteAfter.state==='succeeded' &&
    expireReentrantCompleteAfter.stateRevision===expireReentrantCompleteBefore.stateRevision+1 &&
    expireReentrantCompleteAfter.receipts.length===0]);

  let expireReentrantRenewNow=1750;
  let expireReentrantRenewStore;
  let expireReentrantRenewToken=null;
  let expireReentrantRenewResult=null;
  let expireReentrantRenewOnce=false;
  expireReentrantRenewStore=createTaskLeaseStore({
    clock:()=>{
      if (expireReentrantRenewOnce) {
        expireReentrantRenewOnce=false;
        expireReentrantRenewNow++;
        expireReentrantRenewResult=expireReentrantRenewStore.renew(
          'wu-expire-reentrant-renew-throw',expireReentrantRenewToken,1760);
        throw new Error('clock failed after reentrant renewal');
      }
      return expireReentrantRenewNow;
    },
    leaseMs:10
  });
  expireReentrantRenewStore.enqueue({...base,workUnitId:'wu-expire-reentrant-renew-throw',deadline:2000});
  const expireReentrantRenewLease=expireReentrantRenewStore.acquire(
    'wu-expire-reentrant-renew-throw','worker-expire-reentrant-renew',0);
  const expireReentrantRenewStart=expireReentrantRenewStore.start(
    'wu-expire-reentrant-renew-throw',expireReentrantRenewLease.token);
  expireReentrantRenewToken=expireReentrantRenewStart.token;
  const expireReentrantRenewBefore=expireReentrantRenewStore.inspect(
    'wu-expire-reentrant-renew-throw');
  expireReentrantRenewOnce=true;
  let expireReentrantRenewObserved=false;
  try { expireReentrantRenewStore.expire('wu-expire-reentrant-renew-throw'); }
  catch (error) {
    expireReentrantRenewObserved=error.message==='clock failed after reentrant renewal';
  }
  const expireReentrantRenewAfter=expireReentrantRenewStore.inspect(
    'wu-expire-reentrant-renew-throw');
  tests.push(['reentrant renewal remains authoritative when expiry clock subsequently throws',
    expireReentrantRenewStart.ok===true && expireReentrantRenewResult?.ok===true &&
    expireReentrantRenewObserved && expireReentrantRenewAfter.state==='running' &&
    expireReentrantRenewAfter.expiresAt===1761 &&
    expireReentrantRenewAfter.stateRevision===expireReentrantRenewBefore.stateRevision+1 &&
    expireReentrantRenewAfter.receipts.length===0]);

  let expireReentrantRenewFenceNow=1800;
  let expireReentrantRenewFenceStore;
  let expireReentrantRenewFenceToken=null;
  let expireReentrantRenewFenceResult=null;
  let expireReentrantRenewFenceOnce=false;
  expireReentrantRenewFenceStore=createTaskLeaseStore({
    clock:()=>{
      if (expireReentrantRenewFenceOnce) {
        expireReentrantRenewFenceOnce=false;
        expireReentrantRenewFenceNow++;
        expireReentrantRenewFenceResult=expireReentrantRenewFenceStore.renew(
          'wu-expire-reentrant-renew-fence',expireReentrantRenewFenceToken,1810);
      }
      return expireReentrantRenewFenceNow;
    },
    leaseMs:10
  });
  expireReentrantRenewFenceStore.enqueue({...base,workUnitId:'wu-expire-reentrant-renew-fence',deadline:2000});
  const expireReentrantRenewFenceLease=expireReentrantRenewFenceStore.acquire(
    'wu-expire-reentrant-renew-fence','worker-expire-reentrant-renew-fence',0);
  const expireReentrantRenewFenceStart=expireReentrantRenewFenceStore.start(
    'wu-expire-reentrant-renew-fence',expireReentrantRenewFenceLease.token);
  expireReentrantRenewFenceToken=expireReentrantRenewFenceStart.token;
  const expireReentrantRenewFenceBefore=expireReentrantRenewFenceStore.inspect(
    'wu-expire-reentrant-renew-fence');
  expireReentrantRenewFenceOnce=true;
  const expireReentrantRenewFenceExpire=expireReentrantRenewFenceStore.expire(
    'wu-expire-reentrant-renew-fence');
  const expireReentrantRenewFenceAfter=expireReentrantRenewFenceStore.inspect(
    'wu-expire-reentrant-renew-fence');
  tests.push(['reentrant renewal fences expiry and preserves the renewed lease',
    expireReentrantRenewFenceStart.ok===true &&
    expireReentrantRenewFenceResult?.ok===true &&
    expireReentrantRenewFenceExpire.ok===false &&
    expireReentrantRenewFenceExpire.reason==='stale_revision' &&
    expireReentrantRenewFenceAfter.state==='running' &&
    expireReentrantRenewFenceAfter.expiresAt===1811 &&
    expireReentrantRenewFenceAfter.stateRevision===expireReentrantRenewFenceBefore.stateRevision+1 &&
    expireReentrantRenewFenceAfter.receipts.length===0]);


  let reentrantReconcileNow=2200;
  let reentrantReconcileStore;
  let reentrantReconcileNested=null;
  let reentrantReconcileOnce=false;
  reentrantReconcileStore=createTaskLeaseStore({
    clock:()=>reentrantReconcileNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile' && reentrantReconcileOnce) {
        reentrantReconcileOnce=false;
        reentrantReconcileNested=reentrantReconcileStore.reconcileRetry(
          'wu-reconcile-reentrant',3,'no_effect',false);
      }
      return true;
    }
  });
  reentrantReconcileStore.enqueue({...base,workUnitId:'wu-reconcile-reentrant',deadline:2500});
  const reentrantReconcileLease=reentrantReconcileStore.acquire(
    'wu-reconcile-reentrant','worker-reconcile-reentrant',0);
  const reentrantReconcileStart=reentrantReconcileStore.start(
    'wu-reconcile-reentrant',reentrantReconcileLease.token);
  reentrantReconcileNow= reentrantReconcileStart.lease.expiresAt;
  const reentrantReconcileExpire=reentrantReconcileStore.expire('wu-reconcile-reentrant');
  const reentrantReconcileBefore=reentrantReconcileStore.inspect('wu-reconcile-reentrant');
  reentrantReconcileOnce=true;
  const reentrantReconcileOuter=reentrantReconcileStore.reconcileRetry(
    'wu-reconcile-reentrant',reentrantReconcileBefore.stateRevision,'no_effect',true);
  const reentrantReconcileAfter=reentrantReconcileStore.inspect('wu-reconcile-reentrant');
  tests.push(['reentrant reconciliation fences the outer policy decision',
    reentrantReconcileStart.ok===true && reentrantReconcileExpire.ok===true &&
    reentrantReconcileNested?.ok===false &&
    reentrantReconcileNested.reason==='retry_not_permitted' &&
    reentrantReconcileOuter.ok===false &&
    reentrantReconcileOuter.reason==='stale_or_not_expired' &&
    reentrantReconcileAfter.state==='failed' &&
    reentrantReconcileAfter.stateRevision===reentrantReconcileBefore.stateRevision+1 &&
    reentrantReconcileAfter.receipts.length===0]);

  let effectReconcileNow=2600;
  let effectReconcileStore;
  let effectReconcileOnce=false;
  let effectReconcileRevision=0;
  let effectReconcileNested=null;
  const effectReconcileReceipt={capabilityRequestId:'cap-reconcile-effect',receiptId:'receipt-reconcile-effect'};
  effectReconcileStore=createTaskLeaseStore({
    clock:()=>effectReconcileNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile' && effectReconcileOnce) {
        effectReconcileOnce=false;
        effectReconcileNested=effectReconcileStore.reconcileRetry(
          'wu-reconcile-effect-reentrant',effectReconcileRevision,'effect_confirmed',false,effectReconcileReceipt);
      }
      return true;
    }
  });
  effectReconcileStore.enqueue({...base,workUnitId:'wu-reconcile-effect-reentrant',deadline:2900});
  const effectReconcileLease=effectReconcileStore.acquire(
    'wu-reconcile-effect-reentrant','worker-reconcile-effect-reentrant',0);
  const effectReconcileStart=effectReconcileStore.start(
    'wu-reconcile-effect-reentrant',effectReconcileLease.token);
  effectReconcileNow=effectReconcileStart.lease.expiresAt;
  const effectReconcileExpire=effectReconcileStore.expire('wu-reconcile-effect-reentrant');
  const effectReconcileBefore=effectReconcileStore.inspect('wu-reconcile-effect-reentrant');
  effectReconcileRevision=effectReconcileBefore.stateRevision;
  effectReconcileOnce=true;
  const effectReconcileOuter=effectReconcileStore.reconcileRetry(
    'wu-reconcile-effect-reentrant',effectReconcileBefore.stateRevision,
    'effect_confirmed',false,effectReconcileReceipt);
  const effectReconcileAfter=effectReconcileStore.inspect('wu-reconcile-effect-reentrant');
  tests.push(['reentrant confirmed-effect reconciliation commits exactly one receipt',
    effectReconcileStart.ok===true && effectReconcileExpire.ok===true &&
    effectReconcileNested?.ok===true &&
    effectReconcileNested.lease.state==='succeeded' &&
    effectReconcileOuter.ok===false &&
    effectReconcileOuter.reason==='stale_or_not_expired' &&
    effectReconcileAfter.state==='succeeded' &&
    effectReconcileAfter.stateRevision===effectReconcileBefore.stateRevision+1 &&
    effectReconcileAfter.receipts.length===1 &&
    effectReconcileAfter.receipts[0].receiptId==='receipt-reconcile-effect']);


  let reconcileNestedThrowNow=6100;
  let reconcileNestedThrowStore;
  let reconcileNestedThrowOnce=false;
  let reconcileNestedThrowNested=null;
  let reconcileNestedThrowCalls=0;
  reconcileNestedThrowStore=createTaskLeaseStore({
    clock:()=>reconcileNestedThrowNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile' && reconcileNestedThrowOnce) {
        reconcileNestedThrowOnce=false;
        reconcileNestedThrowCalls++;
        reconcileNestedThrowNested=reconcileNestedThrowStore.reconcileRetry(
          'wu-reconcile-nested-throw',3,'no_effect',false);
        throw new Error('policy failed after nested transition');
      }
      return true;
    }
  });
  reconcileNestedThrowStore.enqueue({...base,workUnitId:'wu-reconcile-nested-throw',deadline:6500});
  const reconcileNestedThrowLease=reconcileNestedThrowStore.acquire(
    'wu-reconcile-nested-throw','worker-reconcile-nested-throw',0);
  const reconcileNestedThrowStart=reconcileNestedThrowStore.start(
    'wu-reconcile-nested-throw',reconcileNestedThrowLease.token);
  reconcileNestedThrowNow=reconcileNestedThrowStart.lease.expiresAt;
  const reconcileNestedThrowExpired=reconcileNestedThrowStore.expire('wu-reconcile-nested-throw');
  const reconcileNestedThrowBefore=reconcileNestedThrowStore.inspect('wu-reconcile-nested-throw');
  reconcileNestedThrowOnce=true;
  const reconcileNestedThrowOuter=reconcileNestedThrowStore.reconcileRetry(
    'wu-reconcile-nested-throw',reconcileNestedThrowBefore.stateRevision,'no_effect',true);
  const reconcileNestedThrowAfter=reconcileNestedThrowStore.inspect('wu-reconcile-nested-throw');
  tests.push(['reentrant reconciliation fences nested transition even when policy then throws',
    reconcileNestedThrowLease.ok===true && reconcileNestedThrowStart.ok===true &&
    reconcileNestedThrowExpired.ok===true && reconcileNestedThrowCalls===1 &&
    reconcileNestedThrowNested?.ok===false &&
    reconcileNestedThrowNested.reason==='retry_not_permitted' &&
    reconcileNestedThrowOuter.ok===false &&
    reconcileNestedThrowOuter.reason==='stale_or_not_expired' &&
    reconcileNestedThrowAfter.state==='failed' &&
    reconcileNestedThrowAfter.stateRevision===reconcileNestedThrowBefore.stateRevision+1 &&
    reconcileNestedThrowAfter.receipts.length===0]);


  let reconcileEffectThrowNow=6200;
  let reconcileEffectThrowStore;
  let reconcileEffectThrowOnce=false;
  let reconcileEffectThrowNested=null;
  let reconcileEffectThrowCalls=0;
  let reconcileEffectThrowRevision=0;
  const reconcileEffectThrowReceipt={
    capabilityRequestId:'cap-reconcile-effect-throw',
    receiptId:'receipt-reconcile-effect-throw'
  };
  reconcileEffectThrowStore=createTaskLeaseStore({
    clock:()=>reconcileEffectThrowNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile' && reconcileEffectThrowOnce) {
        reconcileEffectThrowOnce=false;
        reconcileEffectThrowCalls++;
        reconcileEffectThrowNested=reconcileEffectThrowStore.reconcileRetry(
          'wu-reconcile-effect-throw',reconcileEffectThrowRevision,'effect_confirmed',false,
          reconcileEffectThrowReceipt);
        throw new Error('policy failed after confirmed nested effect');
      }
      return true;
    }
  });
  reconcileEffectThrowStore.enqueue({...base,workUnitId:'wu-reconcile-effect-throw',deadline:6600});
  const reconcileEffectThrowLease=reconcileEffectThrowStore.acquire(
    'wu-reconcile-effect-throw','worker-reconcile-effect-throw',0);
  const reconcileEffectThrowStart=reconcileEffectThrowStore.start(
    'wu-reconcile-effect-throw',reconcileEffectThrowLease.token);
  reconcileEffectThrowNow=reconcileEffectThrowStart.lease.expiresAt;
  const reconcileEffectThrowExpired=reconcileEffectThrowStore.expire('wu-reconcile-effect-throw');
  const reconcileEffectThrowBefore=reconcileEffectThrowStore.inspect('wu-reconcile-effect-throw');
  reconcileEffectThrowRevision=reconcileEffectThrowBefore.stateRevision;
  reconcileEffectThrowOnce=true;
  const reconcileEffectThrowOuter=reconcileEffectThrowStore.reconcileRetry(
    'wu-reconcile-effect-throw',reconcileEffectThrowBefore.stateRevision,
    'effect_confirmed',false,reconcileEffectThrowReceipt);
  const reconcileEffectThrowAfter=reconcileEffectThrowStore.inspect('wu-reconcile-effect-throw');
  tests.push(['confirmed nested reconciliation remains authoritative when outer policy throws',
    reconcileEffectThrowLease.ok===true && reconcileEffectThrowStart.ok===true &&
    reconcileEffectThrowExpired.ok===true && reconcileEffectThrowCalls===1 &&
    reconcileEffectThrowNested?.ok===true &&
    reconcileEffectThrowNested.lease.state==='succeeded' &&
    reconcileEffectThrowOuter.ok===false &&
    reconcileEffectThrowOuter.reason==='stale_or_not_expired' &&
    reconcileEffectThrowAfter.state==='succeeded' &&
    reconcileEffectThrowAfter.stateRevision===reconcileEffectThrowBefore.stateRevision+1 &&
    reconcileEffectThrowAfter.receipts.length===1 &&
    reconcileEffectThrowAfter.receipts[0].receiptId==='receipt-reconcile-effect-throw']);


  let malformedReceiptGetterCalled=false;
  let malformedReceiptAuthorizationCalls=0;
  let malformedReceiptNow=6300;
  const malformedReceiptStore=createTaskLeaseStore({
    clock:()=>malformedReceiptNow,
    leaseMs:10,
    authorize:()=>{malformedReceiptAuthorizationCalls++;return true;}
  });
  malformedReceiptStore.enqueue({...base,workUnitId:'wu-malformed-reconcile-receipt',deadline:6700});
  const malformedReceiptLease=malformedReceiptStore.acquire(
    'wu-malformed-reconcile-receipt','worker-malformed-reconcile-receipt',0);
  const malformedReceiptStart=malformedReceiptStore.start(
    'wu-malformed-reconcile-receipt',malformedReceiptLease.token);
  malformedReceiptNow=malformedReceiptStart.lease.expiresAt;
  const malformedReceiptExpired=malformedReceiptStore.expire(
    'wu-malformed-reconcile-receipt');
  const malformedReceiptBefore=malformedReceiptStore.inspect(
    'wu-malformed-reconcile-receipt');
  const malformedReceiptInput={capabilityRequestId:'cap-malformed-receipt'};
  Object.defineProperty(malformedReceiptInput,'receiptId',{
    enumerable:true,
    get(){malformedReceiptGetterCalled=true;throw new Error('receipt getter executed');}
  });
  const malformedReceiptCallsBefore=malformedReceiptAuthorizationCalls;
  const malformedReceiptResult=malformedReceiptStore.reconcileRetry(
    'wu-malformed-reconcile-receipt',malformedReceiptBefore.stateRevision,
    'effect_confirmed',false,malformedReceiptInput);
  const malformedReceiptAfter=malformedReceiptStore.inspect(
    'wu-malformed-reconcile-receipt');
  tests.push(['reconciliation rejects accessor receipt before authorization without mutation',
    malformedReceiptLease.ok===true && malformedReceiptStart.ok===true &&
    malformedReceiptExpired.ok===true &&
    malformedReceiptResult.ok===false &&
    malformedReceiptResult.reason==='verified_receipt_required' &&
    malformedReceiptGetterCalled===false &&
    malformedReceiptAuthorizationCalls===malformedReceiptCallsBefore &&
    malformedReceiptAfter.state==='expired' &&
    malformedReceiptAfter.stateRevision===malformedReceiptBefore.stateRevision &&
    malformedReceiptAfter.receipts.length===0]);

  let reentrantReceiptNow=7000;
  let reentrantReceiptStore;
  let reentrantReceiptCalls=0;
  let reentrantReceiptNested=null;
  const reentrantReceiptNestedInput={
    capabilityRequestId:'cap-reentrant-receipt-nested',
    receiptId:'receipt-reentrant-receipt-nested'
  };
  reentrantReceiptStore=createTaskLeaseStore({
    clock:()=>reentrantReceiptNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='reconcile') reentrantReceiptCalls++;
      return true;
    }
  });
  reentrantReceiptStore.enqueue({...base,workUnitId:'wu-reentrant-receipt-trap',deadline:7400});
  const reentrantReceiptLease=reentrantReceiptStore.acquire(
    'wu-reentrant-receipt-trap','worker-reentrant-receipt-trap',0);
  const reentrantReceiptStart=reentrantReceiptStore.start(
    'wu-reentrant-receipt-trap',reentrantReceiptLease.token);
  reentrantReceiptNow=reentrantReceiptStart.lease.expiresAt;
  const reentrantReceiptExpired=reentrantReceiptStore.expire('wu-reentrant-receipt-trap');
  const reentrantReceiptBefore=reentrantReceiptStore.inspect('wu-reentrant-receipt-trap');
  const reentrantReceiptOuterInput=new Proxy({
    capabilityRequestId:'cap-reentrant-receipt-outer',
    receiptId:'receipt-reentrant-receipt-outer'
  },{
    getPrototypeOf(){
      reentrantReceiptNested=reentrantReceiptStore.reconcileRetry(
        'wu-reentrant-receipt-trap',reentrantReceiptBefore.stateRevision,
        'effect_confirmed',false,reentrantReceiptNestedInput);
      return Object.prototype;
    }
  });
  const reentrantReceiptOuter=reentrantReceiptStore.reconcileRetry(
    'wu-reentrant-receipt-trap',reentrantReceiptBefore.stateRevision,
    'effect_confirmed',false,reentrantReceiptOuterInput);
  const reentrantReceiptAfter=reentrantReceiptStore.inspect('wu-reentrant-receipt-trap');
  tests.push(['receipt Proxy re-entry fences outer reconciliation before authorization',
    reentrantReceiptLease.ok===true && reentrantReceiptStart.ok===true &&
    reentrantReceiptExpired.ok===true &&
    reentrantReceiptNested?.ok===true &&
    reentrantReceiptNested.lease.state==='succeeded' &&
    reentrantReceiptOuter.ok===false &&
    reentrantReceiptOuter.reason==='stale_or_not_expired' &&
    reentrantReceiptCalls===1 &&
    reentrantReceiptAfter.state==='succeeded' &&
    reentrantReceiptAfter.stateRevision===reentrantReceiptBefore.stateRevision+1 &&
    reentrantReceiptAfter.receipts.length===1 &&
    reentrantReceiptAfter.receipts[0].receiptId==='receipt-reentrant-receipt-nested']);

  const revokedMalformedReceiptPair=Proxy.revocable({capabilityRequestId:'cap-revoked-malformed',receiptId:'receipt-revoked-malformed'},{});
  revokedMalformedReceiptPair.revoke();
  const revokedMalformedCallsBefore=malformedReceiptAuthorizationCalls;
  const revokedMalformedResult=malformedReceiptStore.reconcileRetry(
    'wu-malformed-reconcile-receipt',malformedReceiptBefore.stateRevision,
    'effect_confirmed',false,revokedMalformedReceiptPair.proxy);
  const revokedMalformedAfter=malformedReceiptStore.inspect('wu-malformed-reconcile-receipt');
  tests.push(['reconciliation rejects revoked receipt Proxy after expiry without authorization or mutation',
    revokedMalformedResult.ok===false &&
    revokedMalformedResult.reason==='verified_receipt_required' &&
    malformedReceiptAuthorizationCalls===revokedMalformedCallsBefore &&
    revokedMalformedAfter.state==='expired' &&
    revokedMalformedAfter.stateRevision===malformedReceiptBefore.stateRevision &&
    revokedMalformedAfter.receipts.length===0]);


  const hostileOwnKeysReceipt=new Proxy(
    {capabilityRequestId:'cap-hostile-own-keys',receiptId:'receipt-hostile-own-keys'},
    {ownKeys(){throw new Error('receipt ownKeys trap executed');}}
  );
  const hostileOwnKeysCallsBefore=malformedReceiptAuthorizationCalls;
  let hostileOwnKeysThrew=false;
  let hostileOwnKeysResult;
  try {
    hostileOwnKeysResult=malformedReceiptStore.reconcileRetry(
      'wu-malformed-reconcile-receipt',malformedReceiptBefore.stateRevision,
      'effect_confirmed',false,hostileOwnKeysReceipt);
  } catch {
    hostileOwnKeysThrew=true;
  }
  const hostileOwnKeysAfter=malformedReceiptStore.inspect('wu-malformed-reconcile-receipt');
  tests.push(['reconciliation rejects receipt ownKeys trap without authorization or mutation',
    !hostileOwnKeysThrew &&
    hostileOwnKeysResult?.ok===false &&
    hostileOwnKeysResult.reason==='verified_receipt_required' &&
    malformedReceiptAuthorizationCalls===hostileOwnKeysCallsBefore &&
    hostileOwnKeysAfter.state==='expired' &&
    hostileOwnKeysAfter.stateRevision===malformedReceiptBefore.stateRevision &&
    hostileOwnKeysAfter.receipts.length===0]);

  let completeProxyNow=8000;
  let completeProxyStore;
  let completeProxyNested=null;
  let completeProxyAuthorizationCalls=0;
  completeProxyStore=createTaskLeaseStore({
    clock:()=>completeProxyNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='complete') completeProxyAuthorizationCalls++;
      return true;
    }
  });
  completeProxyStore.enqueue({...base,workUnitId:'wu-complete-proxy-reentry',deadline:8400});
  const completeProxyLease=completeProxyStore.acquire(
    'wu-complete-proxy-reentry','worker-complete-proxy-reentry',0);
  const completeProxyStart=completeProxyStore.start(
    'wu-complete-proxy-reentry',completeProxyLease.token);
  const completeProxyBefore=completeProxyStore.inspect('wu-complete-proxy-reentry');
  const completeProxyRequired=new Proxy([],{
    getPrototypeOf(){
      completeProxyNested=completeProxyStore.cancel(
        'wu-complete-proxy-reentry',completeProxyBefore.stateRevision);
      return Array.prototype;
    }
  });
  const completeProxyOuter=completeProxyStore.complete(
    'wu-complete-proxy-reentry',completeProxyStart.token,completeProxyRequired);
  const completeProxyAfter=completeProxyStore.inspect('wu-complete-proxy-reentry');
  tests.push(['complete fences reentrant required-effects Proxy before authorization',
    completeProxyLease.ok===true && completeProxyStart.ok===true &&
    completeProxyNested?.ok===true && completeProxyNested.lease.state==='cancelled' &&
    completeProxyOuter.ok===false && completeProxyOuter.reason==='stale_fence' &&
    completeProxyAuthorizationCalls===0 && completeProxyAfter.state==='cancelled' &&
    completeProxyAfter.stateRevision===completeProxyBefore.stateRevision+1 &&
    completeProxyAfter.receipts.length===0]);

  let tokenProxyNow=10000;
  let tokenProxyStore;
  let tokenProxyNested=null;
  let tokenProxyAuthorizationCalls=0;
  tokenProxyStore=createTaskLeaseStore({
    clock:()=>tokenProxyNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='complete') tokenProxyAuthorizationCalls++;
      return true;
    }
  });
  tokenProxyStore.enqueue({...base,workUnitId:'wu-token-proxy-reentry',deadline:10400});
  const tokenProxyLease=tokenProxyStore.acquire(
    'wu-token-proxy-reentry','worker-token-proxy-reentry',0);
  const tokenProxyStart=tokenProxyStore.start(
    'wu-token-proxy-reentry',tokenProxyLease.token);
  const tokenProxyBefore=tokenProxyStore.inspect('wu-token-proxy-reentry');
  const tokenProxyKeys=['workUnitId','digest','leaseId','fencingToken','stateRevision'];
  const tokenProxySupplied=new Proxy({}, {
    getPrototypeOf(){
      tokenProxyNested=tokenProxyStore.cancel(
        'wu-token-proxy-reentry',tokenProxyBefore.stateRevision);
      return Object.prototype;
    },
    ownKeys(){return tokenProxyKeys;},
    getOwnPropertyDescriptor(_target,key){
      const current=tokenProxyStore.inspect('wu-token-proxy-reentry');
      const values={...tokenProxyStart.token,stateRevision:current.stateRevision};
      return arrayHas(tokenProxyKeys, key)
        ? {configurable:true,enumerable:true,value:values[key]}
        : undefined;
    }
  });
  const tokenProxyOuter=tokenProxyStore.complete(
    'wu-token-proxy-reentry',tokenProxySupplied,[]);
  const tokenProxyAfter=tokenProxyStore.inspect('wu-token-proxy-reentry');
  tests.push(['complete fences reentrant token Proxy even when it reflects the new revision',
    tokenProxyLease.ok===true && tokenProxyStart.ok===true &&
    tokenProxyNested?.ok===true && tokenProxyNested.lease.state==='cancelled' &&
    tokenProxyOuter.ok===false && tokenProxyOuter.reason==='stale_fence' &&
    tokenProxyAuthorizationCalls===0 && tokenProxyAfter.state==='cancelled' &&
    tokenProxyAfter.stateRevision===tokenProxyBefore.stateRevision+1 &&
    tokenProxyAfter.receipts.length===0]);


  let renewTokenProxyNow=11000;
  let renewTokenProxyStore;
  let renewTokenProxyNested=null;
  let renewTokenProxyAuthorizationCalls=0;
  renewTokenProxyStore=createTaskLeaseStore({
    clock:()=>renewTokenProxyNow,
    leaseMs:10,
    authorize:(_record,phase)=>{
      if (phase==='renew') renewTokenProxyAuthorizationCalls++;
      return true;
    }
  });
  renewTokenProxyStore.enqueue({...base,workUnitId:'wu-renew-token-proxy-reentry',deadline:11400});
  const renewTokenProxyLease=renewTokenProxyStore.acquire(
    'wu-renew-token-proxy-reentry','worker-renew-token-proxy-reentry',0);
  const renewTokenProxyStart=renewTokenProxyStore.start(
    'wu-renew-token-proxy-reentry',renewTokenProxyLease.token);
  const renewTokenProxyBefore=renewTokenProxyStore.inspect('wu-renew-token-proxy-reentry');
  const renewTokenProxyKeys=['workUnitId','digest','leaseId','fencingToken','stateRevision'];
  const renewTokenProxySupplied=new Proxy({}, {
    getPrototypeOf(){
      const savedSome=Array.prototype.some;
      const savedIncludes=Array.prototype.includes;
      try {
        Array.prototype.some=function(){throw new Error('mutable some must not be used');};
        Array.prototype.includes=function(){throw new Error('mutable includes must not be used');};
        renewTokenProxyNested=renewTokenProxyStore.cancel(
          'wu-renew-token-proxy-reentry',renewTokenProxyBefore.stateRevision);
      } finally {
        Array.prototype.some=savedSome;
        Array.prototype.includes=savedIncludes;
      }
      return Object.prototype;
    },
    ownKeys(){return renewTokenProxyKeys;},
    getOwnPropertyDescriptor(_target,key){
      const current=renewTokenProxyStore.inspect('wu-renew-token-proxy-reentry');
      const values={...renewTokenProxyStart.token,stateRevision:current.stateRevision};
      return arrayHas(renewTokenProxyKeys, key)
        ? {configurable:true,enumerable:true,value:values[key]}
        : undefined;
    }
  });
  const renewTokenProxyOuter=renewTokenProxyStore.renew(
    'wu-renew-token-proxy-reentry',renewTokenProxySupplied,
    renewTokenProxyStart.lease.expiresAt);
  const renewTokenProxyAfter=renewTokenProxyStore.inspect('wu-renew-token-proxy-reentry');
  tests.push(['renew fences reentrant token Proxy before authorization even when it reflects the new revision',
    renewTokenProxyLease.ok===true && renewTokenProxyStart.ok===true &&
    renewTokenProxyNested?.ok===true && renewTokenProxyNested.lease.state==='cancelled' &&
    renewTokenProxyOuter.ok===false && renewTokenProxyOuter.reason==='stale_fence' &&
    renewTokenProxyAuthorizationCalls===0 && renewTokenProxyAfter.state==='cancelled' &&
    renewTokenProxyAfter.stateRevision===renewTokenProxyBefore.stateRevision+1 &&
    renewTokenProxyAfter.receipts.length===0]);

  let iteratorTokenNow=12000;
  let iteratorTokenStore;
  let iteratorOriginal=null;
  let iteratorDescriptorReads=0;
  iteratorTokenStore=createTaskLeaseStore({clock:()=>iteratorTokenNow,leaseMs:10});
  iteratorTokenStore.enqueue({...base,workUnitId:'wu-iterator-token',deadline:12400});
  const iteratorTokenLease=iteratorTokenStore.acquire('wu-iterator-token','worker-iterator-token',0);
  const iteratorTokenStart=iteratorTokenStore.start('wu-iterator-token',iteratorTokenLease.token);
  const iteratorTokenKeys=['workUnitId','digest','leaseId','fencingToken','stateRevision'];
  const iteratorTokenProxy=new Proxy({}, {
    getPrototypeOf(){ return Object.prototype; },
    ownKeys(){
      iteratorOriginal=Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator]=function(){throw new Error('mutable array iterator must not be used');};
      return iteratorTokenKeys;
    },
    getOwnPropertyDescriptor(_target,key){
      const descriptor={configurable:true,enumerable:true,value:iteratorTokenStart.token[key]};
      iteratorDescriptorReads++;
      if(iteratorDescriptorReads===iteratorTokenKeys.length)
        Array.prototype[Symbol.iterator]=iteratorOriginal;
      return descriptor;
    }
  });
  let iteratorRenewResult;
  try {
    iteratorRenewResult=iteratorTokenStore.renew(
      'wu-iterator-token',iteratorTokenProxy,iteratorTokenStart.lease.expiresAt);
  } finally {
    if(iteratorOriginal) Array.prototype[Symbol.iterator]=iteratorOriginal;
  }
  const iteratorTokenAfter=iteratorTokenStore.inspect('wu-iterator-token');
  tests.push(['renew token key validation does not depend on mutable array iteration',
    iteratorTokenLease.ok===true && iteratorTokenStart.ok===true &&
    iteratorRenewResult?.ok===true && iteratorTokenAfter.state==='running' &&
    iteratorTokenAfter.stateRevision===iteratorTokenStart.lease.stateRevision+1]);
 
  return tests.map(([name,ok])=>{if(!ok)throw new Error('TaskLease test failed: '+name);return name;});
}
