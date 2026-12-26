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

function ownDataInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = ['workUnitId','digest','tenantId','agentPassportId','passportRevision','grantId','policyRevision','deadline','maxAttempts'];
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const actualKeys = Reflect.ownKeys(descriptors);
    if (actualKeys.length !== keys.length || keys.some(key => !actualKeys.includes(key))) return null;
    const result = Object.create(null);
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.enumerable !== true || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

export function createTaskLeaseStore({clock, authorize = () => true, leaseMs = 1000} = {}) {
  if (typeof clock !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0)
    throw new TypeError('clock and positive leaseMs are required');
  function readNow() {
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0)
      throw new RangeError('clock must return a non-negative safe integer');
    return now;
  }
  const records = new Map();
  let leaseSequence = 0;

  function snapshot(record) {
    return Object.freeze({...record, receipts:Object.freeze(record.receipts.map(x=>Object.freeze({...x})))});
  }

  function enqueue(input) {
    const data = ownDataInput(input);
    const now = readNow();
    if (!data ||
        !['workUnitId','digest','tenantId','agentPassportId','grantId'].every(k =>
          typeof data[k] === 'string' && data[k].trim()) ||
        !Number.isSafeInteger(data.deadline) || data.deadline <= now ||
        !Number.isSafeInteger(data.maxAttempts) || data.maxAttempts < 1 ||
        !Number.isSafeInteger(data.passportRevision) || data.passportRevision < 0 ||
        !Number.isSafeInteger(data.policyRevision) || data.policyRevision < 0)
      throw new TypeError('invalid WorkUnit lease descriptor');
    if (records.has(data.workUnitId)) throw new Error('work_unit_exists');
    const record = {
      workUnitId: data.workUnitId, digest: data.digest, tenantId: data.tenantId,
      agentPassportId: data.agentPassportId, passportRevision: data.passportRevision,
      grantId: data.grantId, policyRevision: data.policyRevision,
      deadline: data.deadline, maxAttempts: data.maxAttempts,
      attempt: 0, fencingToken: 0, leaseId: null, holderId: null,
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
    const now = readNow();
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
    const now = readNow();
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
    const now=readNow();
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
    const now = readNow();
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
    const now = readNow();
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
    if (!['leased','running'].includes(r.state) || readNow()<r.expiresAt)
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
    if (retryAllowed!==true || r.attempt>=r.maxAttempts || readNow()>=r.deadline) {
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
  // Every time-sensitive transition must use the validated clock adapter,
  // and a bad clock must not partially mutate the lease.
  function invalidClockLeavesStateUnchanged(label, prepare, operation, expectedState) {
    let clockValue = 100;
    const guardedStore = createTaskLeaseStore({clock:()=>clockValue, leaseMs:10});
    guardedStore.enqueue({...base,workUnitId:'wu-invalid-clock-'+label});
    const prepared = prepare(guardedStore, 'wu-invalid-clock-'+label);
    const before = guardedStore.inspect('wu-invalid-clock-'+label);
    clockValue = NaN;
    let rejected = false;
    try { operation(guardedStore, 'wu-invalid-clock-'+label, prepared); }
    catch (error) { rejected = error instanceof RangeError; }
    const after = guardedStore.inspect('wu-invalid-clock-'+label);
    tests.push(['invalid clock rejected by '+label+' without state mutation',
      rejected && after.state===expectedState &&
      after.stateRevision===before.stateRevision &&
      after.receipts.length===before.receipts.length]);
  }
  invalidClockLeavesStateUnchanged('acquire',()=>null,(s,id)=>s.acquire(id,'worker-invalid',0),'queued');
  invalidClockLeavesStateUnchanged('start',(s,id)=>s.acquire(id,'worker-invalid',0).token,
    (s,id,token)=>s.start(id,token),'leased');
  invalidClockLeavesStateUnchanged('renew',(s,id)=>s.acquire(id,'worker-invalid',0).token,
    (s,id,token)=>s.renew(id,token,110),'leased');
  invalidClockLeavesStateUnchanged('expire',(s,id)=>s.acquire(id,'worker-invalid',0).token,
    (s,id)=>s.expire(id),'leased');
  invalidClockLeavesStateUnchanged('commitReceipt',(s,id)=>{
    const lease=s.acquire(id,'worker-invalid',0); return s.start(id,lease.token).token;
  },(s,id,token)=>s.commitReceipt(id,token,'cap-invalid','receipt-invalid'),'running');
  invalidClockLeavesStateUnchanged('complete',(s,id)=>{
    const lease=s.acquire(id,'worker-invalid',0); return s.start(id,lease.token).token;
  },(s,id,token)=>s.complete(id,token,[]),'running');
  let retryClockValue=100;
  const retryClockStore=createTaskLeaseStore({clock:()=>retryClockValue,leaseMs:10});
  retryClockStore.enqueue({...base,workUnitId:'wu-invalid-retry-clock'});
  const retryLease=retryClockStore.acquire('wu-invalid-retry-clock','worker-retry-clock',0);
  retryClockValue=110;
  const retryExpired=retryClockStore.expire('wu-invalid-retry-clock');
  const retryBefore=retryClockStore.inspect('wu-invalid-retry-clock');
  retryClockValue=NaN;
  let retryClockRejected=false;
  try { retryClockStore.reconcileRetry('wu-invalid-retry-clock',retryExpired.lease.stateRevision,'no_effect',true); }
  catch (error) { retryClockRejected=error instanceof RangeError; }
  const retryAfter=retryClockStore.inspect('wu-invalid-retry-clock');
  tests.push(['invalid clock rejects retry reconciliation without mutation',
    retryClockRejected && JSON.stringify(retryAfter)===JSON.stringify(retryBefore) && retryLease.ok]);
  // A thrown clock must preserve the complete detached lease snapshot.
  function throwingClockLeavesStateUnchanged(label, prepare, operation) {
    let now = 100;
    let shouldThrow = false;
    const failure = new Error('injected clock failure');
    const guardedStore = createTaskLeaseStore({
      clock: () => { if (shouldThrow) throw failure; return now; },
      leaseMs: 10
    });
    const id = 'wu-throwing-clock-' + label;
    guardedStore.enqueue({...base, workUnitId:id});
    const prepared = prepare(guardedStore, id, value => { now = value; });
    const before = guardedStore.inspect(id);
    shouldThrow = true;
    let sameFailure = false;
    try { operation(guardedStore, id, prepared); }
    catch (error) { sameFailure = error === failure; }
    const after = guardedStore.inspect(id);
    tests.push(['throwing clock preserves complete lease snapshot during '+label,
      sameFailure && JSON.stringify(after) === JSON.stringify(before)]);
  }
  throwingClockLeavesStateUnchanged('acquire',()=>null,(s,id)=>s.acquire(id,'worker-throw',0));
  throwingClockLeavesStateUnchanged('start',(s,id)=>s.acquire(id,'worker-throw',0).token,
    (s,id,token)=>s.start(id,token));
  throwingClockLeavesStateUnchanged('renew',(s,id)=>s.acquire(id,'worker-throw',0).token,
    (s,id,token)=>s.renew(id,token,110));
  throwingClockLeavesStateUnchanged('expire',(s,id)=>s.acquire(id,'worker-throw',0).token,
    (s,id)=>s.expire(id));
  throwingClockLeavesStateUnchanged('commitReceipt',(s,id)=> {
    const lease=s.acquire(id,'worker-throw',0); return s.start(id,lease.token).token;
  },(s,id,token)=>s.commitReceipt(id,token,'cap-throw','receipt-throw'));
  throwingClockLeavesStateUnchanged('complete',(s,id)=> {
    const lease=s.acquire(id,'worker-throw',0); return s.start(id,lease.token).token;
  },(s,id,token)=>s.complete(id,token,[]));
  throwingClockLeavesStateUnchanged('reconcileRetry',(s,id,setNow)=> {
    s.acquire(id,'worker-throw',0); setNow(110); return s.expire(id).lease;
  },(s,id,lease)=>s.reconcileRetry(id,lease.stateRevision,'no_effect',true));
  let enqueueClockThrows = true;
  const enqueueFailure = new Error('enqueue clock failure');
  const enqueueThrowStore = createTaskLeaseStore({
    clock:()=>{ if (enqueueClockThrows) throw enqueueFailure; return 100; }
  });
  let enqueueSameFailure = false;
  try { enqueueThrowStore.enqueue({...base,workUnitId:'wu-enqueue-clock-throw'}); }
  catch (error) { enqueueSameFailure = error === enqueueFailure; }
  enqueueClockThrows = false;
  let enqueueRetrySucceeded = false;
  try { enqueueRetrySucceeded = enqueueThrowStore.enqueue({...base,workUnitId:'wu-enqueue-clock-throw'}).stateRevision === 0; }
  catch {}
  tests.push(['throwing enqueue clock leaves identifier available for clean retry',
    enqueueSameFailure && enqueueRetrySucceeded]);
  let clockCalls=0;
  const clockStore=createTaskLeaseStore({clock:()=>{clockCalls++;return 100;}});
  clockStore.enqueue({...base,workUnitId:'wu-clock'});
  tests.push(['enqueue samples clock exactly once',clockCalls===1]);
  const hostileInput=new Proxy({...base,workUnitId:'wu-hostile'},{ownKeys(){throw new Error('input ownKeys trap executed');}});
  let hostileInputRejected=false;
  try { store.enqueue(hostileInput); } catch (error) { hostileInputRejected=error instanceof TypeError; }
  tests.push(['enqueue rejects throwing Proxy descriptors without leaking exception',hostileInputRejected]);
  store.enqueue(base);
  const first=store.acquire('wu-1','worker-a',0);
  tests.push(['first acquire wins',first.ok&&first.lease.fencingToken===1&&first.lease.attempt===1]);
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
