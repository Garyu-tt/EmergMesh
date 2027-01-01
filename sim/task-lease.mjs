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

function createTaskLeaseStoreInternal({clock, authorize = () => true, leaseMs = 1000, initialFencingTokenForTests = 0} = {}) {
  if (typeof clock !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 ||
      !Number.isSafeInteger(initialFencingTokenForTests) || initialFencingTokenForTests < 0)
    throw new TypeError('clock, positive leaseMs and a non-negative safe fencing seed are required');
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
      expiresAt: null, state: 'queued', stateRevision: 0, receipts: []
    };
    records.set(data.workUnitId, record);
    return snapshot(record);
  }

  function current(id) {
    const record = records.get(id);
    if (!record) throw new Error('work_unit_not_found');
    return record;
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
    r.state='expired'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function reconcileRetry(id, expectedRevision, outcome, retryAllowed, reconciliation = null) {
    const r=current(id);
    if (r.state!=='expired' || r.stateRevision!==expectedRevision)
      return {ok:false,reason:'stale_or_not_expired'};
    if (outcome!=='no_effect' && outcome!=='effect_confirmed')
      return {ok:false,reason:'uncertain_outcome'};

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
  const publicSeedStore=createTaskLeaseStore({clock:()=>100,leaseMs:10,
    initialFencingTokenForTests:Number.MAX_SAFE_INTEGER});
  publicSeedStore.enqueue({workUnitId:'wu-public-seed',digest:'sha256:public-seed',
    tenantId:'tenant-a',agentPassportId:'agent-a',passportRevision:1,grantId:'grant-a',
    policyRevision:1,deadline:200,maxAttempts:1});
  tests.push(['public TaskLease factory cannot inject a fencing seed',
    publicSeedStore.inspect('wu-public-seed').fencingToken===0]);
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
  const reconcileDeniedStore=createTaskLeaseStore({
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

  let nearExhaustionNow=100;
  const nearExhaustionStore=createTaskLeaseStoreInternal({clock:()=>nearExhaustionNow,leaseMs:10,
    authorize:()=>true,initialFencingTokenForTests:Number.MAX_SAFE_INTEGER-1});
  nearExhaustionStore.enqueue({...base,workUnitId:'wu-last-safe-fence',deadline:200});
  const lastSafeLease=nearExhaustionStore.acquire('wu-last-safe-fence','worker-last-safe',0);
  nearExhaustionNow=110;
  const lastSafeExpiry=nearExhaustionStore.expire('wu-last-safe-fence',lastSafeLease.lease.stateRevision);
  const lastSafeRetry=nearExhaustionStore.reconcileRetry('wu-last-safe-fence',
    lastSafeExpiry.lease.stateRevision,'no_effect',true);
  const beyondLastSafe=nearExhaustionStore.acquire('wu-last-safe-fence','worker-after-limit',
    lastSafeRetry.lease.stateRevision);
  const nearExhaustionAfter=nearExhaustionStore.inspect('wu-last-safe-fence');
  tests.push(['last safe fencing epoch is issued once before terminal exhaustion',
    lastSafeLease.ok && lastSafeLease.lease.fencingToken===Number.MAX_SAFE_INTEGER &&
    lastSafeExpiry.ok && lastSafeExpiry.lease.state==='expired' &&
    lastSafeRetry.ok && lastSafeRetry.lease.state==='retry_wait' &&
    !beyondLastSafe.ok && beyondLastSafe.reason==='fencing_exhausted' &&
    nearExhaustionAfter.state==='fencing_exhausted' &&
    nearExhaustionAfter.fencingToken===Number.MAX_SAFE_INTEGER &&
    nearExhaustionAfter.attempt===1 && nearExhaustionAfter.leaseId===null]);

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