const LEASE_INPUT_KEYS = Object.freeze([
  'workUnitId', 'digest', 'tenantId', 'agentPassportId', 'passportRevision',
  'grantId', 'policyRevision', 'deadline', 'maxAttempts'
]);

function snapshotLeaseInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const actualKeys = Reflect.ownKeys(descriptors);
    if (actualKeys.length !== LEASE_INPUT_KEYS.length ||
        LEASE_INPUT_KEYS.some(key => !actualKeys.includes(key))) return null;
    const snapshot = Object.create(null);
    for (const key of LEASE_INPUT_KEYS) {
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.enumerable !== true ||
          !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function readClock(clock) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0)
    throw new TypeError('clock must return a non-negative safe integer');
  return now;
}

function stableIdempotencyKey(workUnitId, capabilityRequestId) {
  if (typeof workUnitId !== 'string' || !workUnitId.trim() ||
      typeof capabilityRequestId !== 'string' || !capabilityRequestId.trim())
    throw new TypeError('invalid effect identity');
  return workUnitId + ':' + capabilityRequestId;
}

function sameTuple(record, token) {
  if (!record || !token || typeof token !== 'object' || Array.isArray(token)) return false;
  try {
    const prototype = Object.getPrototypeOf(token);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const descriptors = Object.getOwnPropertyDescriptors(token);
    const keys = ['workUnitId', 'digest', 'leaseId', 'fencingToken', 'stateRevision'];
    const actualKeys = Reflect.ownKeys(descriptors);
    if (actualKeys.length !== keys.length || keys.some(key => !actualKeys.includes(key))) return false;
    for (const key of keys) {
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

export function createTaskLeaseStore({clock, authorize = () => true, leaseMs = 1000} = {}) {
  if (typeof clock !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0)
    throw new TypeError('clock and positive leaseMs are required');
  const records = new Map();
  let leaseSequence = 0;

  function snapshot(record) {
    return Object.freeze({...record, receipts:Object.freeze(record.receipts.map(x=>Object.freeze({...x})))});
  }

  function enqueue(input) {
    input = snapshotLeaseInput(input);
    if (!input ||
        !['workUnitId','digest','tenantId','agentPassportId','grantId'].every(k =>
          typeof input[k] === 'string' && input[k].trim()) ||
        !Number.isSafeInteger(input.passportRevision) || input.passportRevision < 0 ||
        !Number.isSafeInteger(input.policyRevision) || input.policyRevision < 0 ||
        !Number.isSafeInteger(input.deadline) || input.deadline <= readClock(clock) ||
        !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1)
      throw new TypeError('invalid WorkUnit lease descriptor');
    if (records.has(input.workUnitId)) throw new Error('work_unit_exists');
    const record = {
      workUnitId: input.workUnitId, digest: input.digest, tenantId: input.tenantId,
      agentPassportId: input.agentPassportId, passportRevision: input.passportRevision,
      grantId: input.grantId, policyRevision: input.policyRevision,
      deadline: input.deadline, maxAttempts: input.maxAttempts,
      attempt: 0, fencingToken: 0, leaseId: null, holderId: null,
      expiresAt: null, state: 'queued', stateRevision: 0, receipts: []
    };
    records.set(input.workUnitId, record);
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
    const now = readClock(clock);
    if (r.stateRevision !== expectedRevision) return {ok:false, reason:'stale_revision'};
    if (!['queued','retry_wait'].includes(r.state)) return {ok:false, reason:'not_queued'};
    if (now >= r.deadline) return {ok:false, reason:'deadline_expired'};
    if (r.attempt >= r.maxAttempts) return {ok:false, reason:'attempts_exhausted'};
    if (!authorized(r, 'acquire')) { r.state='denied'; r.stateRevision++; return {ok:false,reason:'denied'}; }
    if (typeof holderId !== 'string' || !holderId.trim()) return {ok:false,reason:'invalid_holder'};
    r.attempt++;
    r.fencingToken++;
    r.leaseId = 'lease-' + (++leaseSequence);
    r.holderId = holderId;
    r.expiresAt = Math.min(now + leaseMs, r.deadline);
    r.state = 'leased';
    r.stateRevision++;
    return {ok:true, lease:snapshot(r), token:token(r)};
  }

  function transition(id, supplied, from, to, phase) {
    const r = current(id);
    if (!sameTuple(r, supplied)) return {ok:false,reason:'stale_fence'};
    const now = readClock(clock);
    if (now >= r.expiresAt || now >= r.deadline) return {ok:false,reason:'lease_expired'};
    if (r.state !== from) return {ok:false,reason:'invalid_state'};
    if (!authorized(r, phase)) { r.state='denied'; r.stateRevision++; return {ok:false,reason:'denied'}; }
    r.state=to;
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r)};
  }

  function start(id, supplied) { return transition(id,supplied,'leased','running','start'); }

  function renew(id, supplied, expectedExpiry) {
    const r=current(id);
    if (!sameTuple(r,supplied)) return {ok:false,reason:'stale_fence'};
    const now=readClock(clock);
    if (r.state!=='leased' && r.state!=='running') return {ok:false,reason:'invalid_state'};
    if (now>=r.expiresAt || now>=r.deadline || r.expiresAt!==expectedExpiry)
      return {ok:false,reason:'lease_expired_or_stale'};
    if (!authorized(r,'renew')) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    r.expiresAt=Math.min(now+leaseMs,r.deadline);
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r)};
  }

  function commitReceipt(id, supplied, capabilityRequestId, receiptId) {
    const r=current(id);
    if (!sameTuple(r,supplied)) return {ok:false,reason:'stale_fence'};
    const now = readClock(clock);
    if (r.state!=='running' || now>=r.expiresAt || now>=r.deadline)
      return {ok:false,reason:'lease_expired_or_not_running'};
    if (!authorized(r,'effect')) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    const key=stableIdempotencyKey(r.workUnitId,capabilityRequestId);
    if (r.receipts.some(x=>x.key===key)) return {ok:false,reason:'duplicate_effect'};
    if (typeof receiptId!=='string' || !receiptId.trim()) return {ok:false,reason:'invalid_receipt'};
    r.receipts.push(Object.freeze({key,receiptId}));
    r.stateRevision++;
    return {ok:true,lease:snapshot(r),token:token(r),idempotencyKey:key};
  }

  function complete(id, supplied, requiredCapabilityRequestIds = []) {
    const r=current(id);
    if (!sameTuple(r,supplied)) return {ok:false,reason:'stale_fence'};
    const now = readClock(clock);
    if (r.state!=='running' || now>=r.expiresAt || now>=r.deadline)
      return {ok:false,reason:'lease_expired_or_not_running'};
    if (!Array.isArray(requiredCapabilityRequestIds) ||
        requiredCapabilityRequestIds.some(x=>typeof x!=='string' || !x.trim()))
      return {ok:false,reason:'invalid_required_effects'};
    if (!authorized(r,'complete')) {r.state='denied';r.stateRevision++;return {ok:false,reason:'denied'};}
    const committed=new Set(r.receipts.map(x=>x.key));
    if (requiredCapabilityRequestIds.some(x=>!committed.has(stableIdempotencyKey(r.workUnitId,x))))
      return {ok:false,reason:'missing_verified_receipt'};
    r.state='succeeded'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function cancel(id, expectedRevision, actorAuthorized) {
    const r=current(id);
    if (actorAuthorized!==true) return {ok:false,reason:'denied'};
    if (r.stateRevision!==expectedRevision) return {ok:false,reason:'stale_revision'};
    if (['succeeded','failed','cancelled','denied'].includes(r.state))
      return {ok:false,reason:'terminal'};
    r.state='cancelled'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function expire(id) {
    const r=current(id);
    if (!['leased','running'].includes(r.state) || readClock(clock)<r.expiresAt)
      return {ok:false,reason:'not_expired'};
    r.state='expired'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function reconcileRetry(id, expectedRevision, outcome, retryAllowed, reconciliation = null) {
    const r=current(id);
    if (r.state!=='expired' || r.stateRevision!==expectedRevision)
      return {ok:false,reason:'stale_or_not_expired'};
    if (outcome!=='no_effect' && outcome!=='effect_confirmed')
      return {ok:false,reason:'uncertain_outcome'};
    if (outcome==='effect_confirmed') {
      if (!reconciliation || typeof reconciliation.capabilityRequestId!=='string' ||
          !reconciliation.capabilityRequestId.trim() || typeof reconciliation.receiptId!=='string' ||
          !reconciliation.receiptId.trim())
        return {ok:false,reason:'verified_receipt_required'};
      const key=stableIdempotencyKey(r.workUnitId,reconciliation.capabilityRequestId);
      if (r.receipts.some(x=>x.key===key)) return {ok:false,reason:'duplicate_effect'};
      r.receipts.push(Object.freeze({key,receiptId:reconciliation.receiptId}));
      r.state='succeeded'; r.stateRevision++;
      return {ok:true,lease:snapshot(r)};
    }
    if (retryAllowed!==true || r.attempt>=r.maxAttempts || readClock(clock)>=r.deadline) {
      r.state='failed'; r.stateRevision++;
      return {ok:false,reason:'retry_not_permitted',lease:snapshot(r)};
    }
    r.state='retry_wait'; r.stateRevision++;
    return {ok:true,lease:snapshot(r)};
  }

  function inspect(id) { return snapshot(current(id)); }
  return Object.freeze({enqueue,acquire,start,renew,commitReceipt,complete,cancel,expire,reconcileRetry,inspect});
}

export function runTaskLeaseTests() {
  const tests=[];
  let now=100;
  let allowed=true;
  const store=createTaskLeaseStore({clock:()=>now,leaseMs:10,authorize:()=>allowed});
  const base={workUnitId:'wu-1',digest:'sha256:abc',tenantId:'tenant-a',agentPassportId:'agent-a',
    passportRevision:1,grantId:'grant-a',policyRevision:4,deadline:100,maxAttempts:3};
  // Use a deadline beyond the injected current time.
  base.deadline=1000;
  let enqueueGetterCalled=false;
  const accessorInput={...base,workUnitId:'wu-accessor'};
  Object.defineProperty(accessorInput,'tenantId',{enumerable:true,get(){enqueueGetterCalled=true;throw new Error('tenant getter executed');}});
  const hostileInputStore=createTaskLeaseStore({clock:()=>now,leaseMs:10});
  let accessorRejected=false;
  try { hostileInputStore.enqueue(accessorInput); } catch (error) { accessorRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects accessor descriptors without invoking getters',accessorRejected&&!enqueueGetterCalled]);
  let enqueueGetTrapCalled=false;
  const proxyInput=new Proxy({...base,workUnitId:'wu-proxy'}, {get(){enqueueGetTrapCalled=true;throw new Error('get trap executed');}});
  const proxyInputStore=createTaskLeaseStore({clock:()=>now,leaseMs:10});
  let proxyAccepted=true;
  try { proxyInputStore.enqueue(proxyInput); } catch { proxyAccepted=false; }
  tests.push(['enqueue snapshots proxy own data descriptors without get traps',proxyAccepted&&!enqueueGetTrapCalled]);
  let extraKeyRejected=false;
  try { hostileInputStore.enqueue({...base,workUnitId:'wu-extra',unexpected:true}); } catch (error) { extraKeyRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects undeclared descriptor fields',extraKeyRejected]);
  for (const invalidNow of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER + 1]) {
    const invalidClockStore = createTaskLeaseStore({clock:()=>invalidNow,leaseMs:10});
    let enqueueRejected = false;
    try { invalidClockStore.enqueue({...base,workUnitId:'wu-invalid-clock-'+String(invalidNow)}); }
    catch (error) { enqueueRejected = error instanceof TypeError; }
    tests.push(['invalid clock sample rejects enqueue without storing a lease',
      enqueueRejected && (()=>{try{invalidClockStore.inspect('wu-invalid-clock-'+String(invalidNow));return false;}catch{return true;}})()]);
  }
  let acquireClockRejected = false;
  const brokenAcquireStore = createTaskLeaseStore({clock:(()=>{let n=0;return ()=>++n===1?100:NaN;})(),leaseMs:10});
  brokenAcquireStore.enqueue({...base,workUnitId:'wu-broken-acquire-clock'});
  try { brokenAcquireStore.acquire('wu-broken-acquire-clock','worker',0); }
  catch (error) { acquireClockRejected = error instanceof TypeError; }
  tests.push(['invalid acquire clock sample cannot grant a lease',
    acquireClockRejected && brokenAcquireStore.inspect('wu-broken-acquire-clock').state==='queued']);
  let failureClockValue = 100;
  const failureClockStore = createTaskLeaseStore({clock:()=>failureClockValue,leaseMs:10});
  failureClockStore.enqueue({...base,workUnitId:'wu-clock-failure-atomicity',deadline:1000});
  const failureLease = failureClockStore.acquire('wu-clock-failure-atomicity','worker-failure',0);
  const failureBeforeStart = failureClockStore.inspect('wu-clock-failure-atomicity');
  failureClockValue = NaN;
  let startClockRejected = false;
  try { failureClockStore.start('wu-clock-failure-atomicity',failureLease.token); }
  catch (error) { startClockRejected = error instanceof TypeError; }
  const afterFailedStart = failureClockStore.inspect('wu-clock-failure-atomicity');
  tests.push(['invalid transition clock preserves lease state and revision',
    startClockRejected && afterFailedStart.state === failureBeforeStart.state &&
    afterFailedStart.stateRevision === failureBeforeStart.stateRevision &&
    afterFailedStart.expiresAt === failureBeforeStart.expiresAt]);
  failureClockValue = 100;
  const failureStarted = failureClockStore.start('wu-clock-failure-atomicity',failureLease.token);
  const beforeFailedRenew = failureClockStore.inspect('wu-clock-failure-atomicity');
  failureClockValue = NaN;
  let renewClockRejected = false;
  try { failureClockStore.renew('wu-clock-failure-atomicity',failureStarted.token,beforeFailedRenew.expiresAt); }
  catch (error) { renewClockRejected = error instanceof TypeError; }
  const afterFailedRenew = failureClockStore.inspect('wu-clock-failure-atomicity');
  tests.push(['invalid renew clock preserves expiry and revision',
    renewClockRejected && afterFailedRenew.expiresAt === beforeFailedRenew.expiresAt &&
    afterFailedRenew.stateRevision === beforeFailedRenew.stateRevision]);
  failureClockValue = 100;
  const failureRenewed = failureClockStore.renew('wu-clock-failure-atomicity',failureStarted.token,beforeFailedRenew.expiresAt);
  const beforeFailedReceipt = failureClockStore.inspect('wu-clock-failure-atomicity');
  failureClockValue = NaN;
  let receiptClockRejected = false;
  try { failureClockStore.commitReceipt('wu-clock-failure-atomicity',failureRenewed.token,'cap-failure','receipt-failure'); }
  catch (error) { receiptClockRejected = error instanceof TypeError; }
  const afterFailedReceipt = failureClockStore.inspect('wu-clock-failure-atomicity');
  tests.push(['invalid receipt clock commits no receipt or revision',
    receiptClockRejected && afterFailedReceipt.receipts.length === beforeFailedReceipt.receipts.length &&
    afterFailedReceipt.stateRevision === beforeFailedReceipt.stateRevision]);
  failureClockValue = 100;
  const failureReceipt = failureClockStore.commitReceipt('wu-clock-failure-atomicity',failureRenewed.token,'cap-failure','receipt-failure');
  const beforeFailedComplete = failureClockStore.inspect('wu-clock-failure-atomicity');
  failureClockValue = NaN;
  let completeClockRejected = false;
  try { failureClockStore.complete('wu-clock-failure-atomicity',failureReceipt.token,['cap-failure']); }
  catch (error) { completeClockRejected = error instanceof TypeError; }
  const afterFailedComplete = failureClockStore.inspect('wu-clock-failure-atomicity');
  tests.push(['invalid completion clock preserves running state and revision',
    completeClockRejected && afterFailedComplete.state === 'running' &&
    afterFailedComplete.stateRevision === beforeFailedComplete.stateRevision]);
  failureClockValue = 100;
  const failureCompleted = failureClockStore.complete('wu-clock-failure-atomicity',failureReceipt.token,['cap-failure']);
  tests.push(['valid clock permits completion after rejected clock sample',failureCompleted.ok]);

  let expiryClockValue = 100;
  const expiryClockStore = createTaskLeaseStore({clock:()=>expiryClockValue,leaseMs:10});
  expiryClockStore.enqueue({...base,workUnitId:'wu-expire-clock-failure',deadline:1000});
  expiryClockStore.acquire('wu-expire-clock-failure','worker-expire',0);
  const beforeFailedExpire = expiryClockStore.inspect('wu-expire-clock-failure');
  expiryClockValue = NaN;
  let expireClockRejected = false;
  try { expiryClockStore.expire('wu-expire-clock-failure'); }
  catch (error) { expireClockRejected = error instanceof TypeError; }
  const afterFailedExpire = expiryClockStore.inspect('wu-expire-clock-failure');
  tests.push(['invalid expiry clock leaves lease active and revision unchanged',
    expireClockRejected && afterFailedExpire.state === beforeFailedExpire.state &&
    afterFailedExpire.stateRevision === beforeFailedExpire.stateRevision]);
  expiryClockValue = 110;
  const expiryClockResult = expiryClockStore.expire('wu-expire-clock-failure');
  const beforeFailedRetry = expiryClockStore.inspect('wu-expire-clock-failure');
  expiryClockValue = NaN;
  let retryClockRejected = false;
  try { expiryClockStore.reconcileRetry('wu-expire-clock-failure',beforeFailedRetry.stateRevision,'no_effect',true); }
  catch (error) { retryClockRejected = error instanceof TypeError; }
  const afterFailedRetry = expiryClockStore.inspect('wu-expire-clock-failure');
  tests.push(['invalid retry clock preserves expired state and revision',
    expiryClockResult.ok && retryClockRejected && afterFailedRetry.state === 'expired' &&
    afterFailedRetry.stateRevision === beforeFailedRetry.stateRevision]);
  expiryClockValue = 120;
  const recoveredRetry = expiryClockStore.reconcileRetry('wu-expire-clock-failure',afterFailedRetry.stateRevision,'no_effect',true);
  tests.push(['valid clock permits retry after rejected retry clock sample',recoveredRetry.ok && recoveredRetry.lease.state === 'retry_wait']);
  store.enqueue(base);
  const first=store.acquire('wu-1','worker-a',0);
  tests.push(['first acquire wins',first.ok&&first.lease.fencingToken===1&&first.lease.attempt===1]);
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
  let sampledNow=200;
  let clockReads=0;
  const clockStore=createTaskLeaseStore({clock:()=>{clockReads++;return sampledNow;},leaseMs:10});
  clockStore.enqueue({...base,workUnitId:'wu-clock',deadline:500});
  const clockLease=clockStore.acquire('wu-clock','worker-clock',0);
  const readsBeforeStart=clockReads;
  const clockStart=clockStore.start('wu-clock',clockLease.token);
  tests.push(['transition samples injected clock exactly once',clockStart.ok&&clockReads-readsBeforeStart===1]);
  const readsBeforeReceipt=clockReads;
  const clockEffect=clockStore.commitReceipt('wu-clock',clockStart.token,'cap-clock','receipt-clock');
  tests.push(['receipt commit samples injected clock exactly once',clockEffect.ok&&clockReads-readsBeforeReceipt===1]);
  const readsBeforeComplete=clockReads;
  const clockComplete=clockStore.complete('wu-clock',clockEffect.token,['cap-clock']);
  tests.push(['completion samples injected clock exactly once',clockComplete.ok&&clockReads-readsBeforeComplete===1]);

  const oldToken=first.token;
  now=110;
  const expired=store.expire('wu-1');
  tests.push(['lease expires at exact boundary',expired.ok&&expired.lease.state==='expired']);
  const retried=store.reconcileRetry('wu-1',expired.lease.stateRevision,'no_effect',true);
  tests.push(['known no-effect permits retry',retried.ok&&retried.lease.state==='retry_wait']);
  const second=store.acquire('wu-1','worker-b',retried.lease.stateRevision);
  tests.push(['retry allocates greater fence',second.ok&&second.lease.fencingToken===2&&second.lease.attempt===2]);
  tests.push(['stale worker cannot start',!store.start('wu-1',oldToken).ok]);
  const secondStart=store.start('wu-1',second.token);
  tests.push(['new worker starts',secondStart.ok]);
  const effect=store.commitReceipt('wu-1',secondStart.token,'cap-1','receipt-1');
  tests.push(['effect receipt commits with stable key',effect.ok&&effect.idempotencyKey==='wu-1:cap-1']);
  let receiptMutationRejected=false;
  try { effect.lease.receipts.push({key:'forged',receiptId:'forged'}); } catch { receiptMutationRejected=true; }
  tests.push(['lease snapshot receipts cannot mutate authority state',receiptMutationRejected&&store.inspect('wu-1').receipts.length===1]);
  tests.push(['duplicate effect receipt rejected',!store.commitReceipt('wu-1',effect.token,'cap-1','receipt-2').ok]);
  tests.push(['same capability key independent of attempt',stableIdempotencyKey('wu-1','cap-1')==='wu-1:cap-1']);
  const cancel=store.cancel('wu-1',effect.lease.stateRevision,true);
  tests.push(['authorized cancellation is terminal',cancel.ok&&cancel.lease.state==='cancelled']);
  tests.push(['terminal state cannot be reopened',!store.acquire('wu-1','worker-c',cancel.lease.stateRevision).ok]);
  store.enqueue({...base,workUnitId:'wu-2',tenantId:'tenant-b'});
  allowed=false;
  const denied=store.acquire('wu-2','worker-x',0);
  tests.push(['revoked authorization denies acquisition',!denied.ok&&store.inspect('wu-2').state==='denied']);
  allowed=true;
  store.enqueue({...base,workUnitId:'wu-3'});
  const third=store.acquire('wu-3','worker-c',0);
  tests.push(['deadline caps lease expiry',third.ok&&third.lease.expiresAt===120]);
  now=120;
  const uncertain = store.expire('wu-3');
  tests.push(['exact lease deadline expires',uncertain.ok&&uncertain.lease.state==='expired']);
  const unknown = store.reconcileRetry('wu-3',uncertain.lease.stateRevision,'ambiguous',true);
  tests.push(['ambiguous outcome is not retried',!unknown.ok&&unknown.reason==='uncertain_outcome'&&store.inspect('wu-3').state==='expired']);
  const missingReceipt = store.reconcileRetry('wu-3',uncertain.lease.stateRevision,'effect_confirmed',false);
  tests.push(['effect confirmation requires a receipt',!missingReceipt.ok&&missingReceipt.reason==='verified_receipt_required']);
  const wrongDigest={...third.token,digest:'sha256:forged'};
  tests.push(['digest substitution rejected',!store.start('wu-3',wrongDigest).ok]);
  tests.push(['stale revision cancellation rejected',!store.cancel('wu-3',0,true).ok]);
  tests.push(['unauthorized cancellation rejected',!store.cancel('wu-3',third.lease.stateRevision,false).ok]);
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
  const fifthEffect=store.commitReceipt('wu-5',fifthStart.token,'cap-5','receipt-5');
  const fifthDone=store.complete('wu-5',fifthEffect.token,['cap-5']);
  tests.push(['running task succeeds after verified receipts',fifthDone.ok&&fifthDone.lease.state==='succeeded']);
  return tests.map(([name,ok])=>{if(!ok)throw new Error('TaskLease test failed: '+name);return name;});
}
