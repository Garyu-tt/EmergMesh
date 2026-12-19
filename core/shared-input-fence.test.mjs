import test from 'node:test';
import assert from 'node:assert/strict';
import {createSharedInputFence,INPUT_SOURCES} from './shared-input-fence.mjs';

const state = (generation = 1,kind = 'remote') => ({sessionId:'desk',targetId:'existing-desktop',tenant:'red',
  incarnationId:'incarnation-a',authorityRevision:generation,controller:kind === 'local' ? {kind} :
    {kind,participantId:'bob',connectionId:'connection-b',leaseUntil:1000}});
const principal = {id:'bob',tenant:'red',connectionId:'connection-b',expiresAt:1000,permissions:['observe','control']};
const packet = (generation = 1,sequence = 1,source = 'keyboard') => ({incarnationId:'incarnation-a',authorityRevision:generation,sequence,source});
const bytes = Buffer.from([1]);

test('fence cannot grant authority and rejects local, foreign, expired or stale input',() => {
  let delivered = 0;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,deliverInput:() => {delivered++; return true;}});
  assert.equal(fence.blocked('desk'),true);
  assert.equal(fence.dispatch(state(1,'local'),principal,packet(),bytes,10),false);
  const s = state(2);
  assert.equal(fence.synchronize(s),true);
  for (const p of [{...principal,id:'other'},{...principal,tenant:'blue'},{...principal,connectionId:'other'},
    {...principal,expiresAt:10},{...principal,permissions:['observe']},{...principal,permissions:['control']}])
    assert.equal(fence.dispatch(s,p,packet(2),bytes,10),false);
  assert.equal(fence.dispatch(s,principal,packet(1),bytes,10),false);
  assert.equal(fence.dispatch(s,principal,packet(3),bytes,10),false);
  assert.equal(fence.dispatch(s,principal,packet(2),bytes,1000),false);
  assert.equal(delivered,0);
});

test('all sources share one strictly increasing sequence and heartbeat does not reset it',() => {
  let delivered = 0,released = 0;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => {released++; return true;},deliverInput:() => {delivered++; return true;}});
  const s = state();
  for (const [index,source] of INPUT_SOURCES.entries()) {
    assert.equal(fence.dispatch(s,principal,packet(1,index+1,source),bytes,10),true);
    assert.equal(fence.dispatch(s,principal,packet(1,index+1,source),bytes,10),false);
  }
  s.controller.leaseUntil = 2000;
  assert.equal(fence.synchronize(s),true);
  assert.equal(fence.dispatch(s,principal,packet(1,4),bytes,10),false);
  assert.equal(fence.dispatch(s,principal,packet(1,5),bytes,10),true);
  assert.equal(delivered,5); assert.equal(released,1);
});

test('authority ABA, same-generation owner mutation and target mutation latch off until newer trusted recovery',() => {
  for (const mutation of [s => s.authorityRevision--,s => s.controller.connectionId = 'new-connection',s => s.targetId = 'other-target']) {
    const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,deliverInput:() => true});
    const current = state(3);
    assert.equal(fence.synchronize(current),true);
    const bad = structuredClone(current); mutation(bad);
    assert.equal(fence.synchronize(bad),false);
    assert.equal(fence.blocked('desk'),true);
    assert.equal(fence.synchronize(current,{recover:true}),false);
    assert.equal(fence.synchronize(state(4,'local'),{recover:true}),true);
  }
});

test('failure latching survives newer generations unless the trusted host explicitly recovers',() => {
  let release = false;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => release,deliverInput:() => true});
  assert.equal(fence.synchronize(state()),false);
  release = true;
  assert.equal(fence.synchronize(state(2)),false);
  assert.equal(fence.synchronize(state(2),{recover:true}),false);
  assert.equal(fence.synchronize(state(3,'local'),{recover:true}),true);
  assert.equal(fence.dispatch(state(3,'local'),principal,packet(3),bytes,10),false);
  assert.equal(fence.dispatch(state(4),principal,packet(4),bytes,10),true);
});

test('a new incarnation can reset numeric history only through explicit local recovery and rejects all old packets',() => {
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,deliverInput:() => true});
  assert.equal(fence.dispatch(state(99),principal,packet(99,2),bytes,10),true);
  const newLocal = {...state(1,'local'),incarnationId:'incarnation-b'};
  assert.equal(fence.synchronize(newLocal),false);
  assert.equal(fence.synchronize({...newLocal,controller:state().controller},{recover:true}),false);
  assert.equal(fence.synchronize(newLocal,{recover:true}),true);
  const newRemote = {...state(99),incarnationId:'incarnation-b'};
  assert.equal(fence.dispatch(newRemote,principal,packet(99,2),bytes,10),false);
  assert.equal(fence.dispatch(newRemote,principal,{...packet(99,2),incarnationId:'incarnation-b'},bytes,10),true);
});

test('failed native delivery consumes the ambiguous packet and requires a fresh recovered generation',() => {
  let delivery = false,delivered = 0;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,deliverInput:() => {delivered++; return delivery;}});
  assert.equal(fence.dispatch(state(),principal,packet(),bytes,10),false);
  delivery = true;
  assert.equal(fence.dispatch(state(),principal,packet(),bytes,10),false);
  assert.equal(fence.dispatch(state(),principal,packet(1,2),bytes,10),false);
  assert.equal(delivered,1);
  assert.equal(fence.synchronize(state(2,'local'),{recover:true}),true);
  assert.equal(fence.dispatch(state(3),principal,packet(3),bytes,10),true);
  assert.equal(delivered,2);
});

test('an emergency stop re-entered during release cannot be overwritten by successful synchronization',() => {
  let interrupt = true;
  const current = state();
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => {
    if (interrupt) assert.equal(fence.stop(current,'local_stop'),false);
    return true;
  },deliverInput:() => true});
  assert.equal(fence.synchronize(current),false);
  assert.equal(fence.blocked('desk'),true);
  interrupt = false;
  assert.equal(fence.synchronize(current,{recover:true}),false);
  assert.equal(fence.synchronize(state(2,'local'),{recover:true}),true);
});

test('reentrant dispatch while releasing or injecting fails closed without running a second native delivery',() => {
  for (const during of ['release','delivery']) {
    let delivered = 0,interrupt = true;
    const current = state();
    const reenter = () => {if (interrupt) assert.equal(fence.dispatch(current,principal,packet(1,2),bytes,10),false);};
    const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => {if (during === 'release') reenter(); return true;},
      deliverInput:() => {delivered++; if (during === 'delivery') reenter(); return true;}});
    assert.equal(fence.dispatch(current,principal,packet(),bytes,10),false);
    assert.equal(fence.blocked('desk'),true);
    assert.equal(delivered,during === 'release' ? 0 : 1);
    interrupt = false;
    assert.equal(fence.synchronize(state(2,'local'),{recover:true}),true);
  }
});

test('promise/thenable/error host callbacks never imply native success or run client supplied then',() => {
  let thenCalls = 0;
  for (const invalid of [undefined,false,1,{then:() => {thenCalls++;}},Promise.reject(Error('unsupported async'))]) {
    const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => invalid,deliverInput:() => true});
    assert.equal(fence.synchronize(state()),false);
    assert.equal(fence.blocked('desk'),true);
  }
  assert.equal(thenCalls,0);
});

test('native release delay cannot carry admission past the lease or authorization deadline',() => {
  for (const expired of ['lease','authorization']) {
    let time = 10,delivered = 0;
    const s = state(), p = {...principal,expiresAt:expired === 'authorization' ? 20 : 2000};
    const fence = createSharedInputFence({clock:() => time,releaseHeld:() => {time = expired === 'lease' ? 1000 : 20; return true;},
      deliverInput:() => {delivered++; return true;}});
    assert.equal(fence.dispatch(s,p,packet(),bytes,10),false);
    assert.equal(delivered,0); assert.equal(fence.blocked('desk'),true);
  }
});

test('native delivery receives its deadline and a late or clock-regressing completion is never acknowledged',() => {
  for (const completedAt of [1000,9]) {
    let time = 10;
    const released = [];
    const fence = createSharedInputFence({clock:() => time,releaseHeld:meta => {released.push(meta.reason); return true;},
      deliverInput:meta => {
        assert.equal(meta.admittedAt,10); assert.equal(meta.validUntil,1000);
        assert.equal(meta.leaseUntil,1000); assert.equal(meta.authorizationExpiresAt,1000);
        time = completedAt;
        return true;
      }});
    assert.equal(fence.dispatch(state(),principal,packet(),bytes,10),false);
    assert.equal(fence.blocked('desk'),true);
    assert.equal(released.at(-1),'input_host_failure');
  }
});

// The trusted clock is also a callback boundary. It must not change authority
// or recursively inject between the checked snapshot and the native call.
test('clock callback reentry cannot inject stale authority or acknowledge an interrupted packet',() => {
  for (const phase of ['before','after']) {
    for (const operation of ['dispatch','synchronize']) {
      let reads = 0, delivered = 0, nested;
      const current = state(), newer = state(2,'local');
      const fence = createSharedInputFence({releaseHeld:() => true,deliverInput:() => {delivered++; return true;},clock:() => {
        if (++reads === (phase === 'before' ? 1 : 2)) {
          nested = operation === 'dispatch' ? fence.dispatch(current,principal,packet(1,2),bytes,10)
            : fence.synchronize(newer,{recover:true});
        }
        return 10;
      }});
      assert.equal(fence.dispatch(current,principal,packet(),bytes,10),false);
      assert.equal(nested,false);
      assert.equal(delivered,phase === 'before' ? 0 : 1);
      assert.equal(fence.blocked('desk'),true);
      assert.equal(fence.dispatch(current,principal,packet(1,3),bytes,10),false);
      assert.equal(fence.synchronize(state(3,'local'),{recover:true}),true);
      assert.equal(fence.dispatch(state(4),principal,packet(4),bytes,10),true);
    }
  }
});

test('a faulted fence cannot recover directly into remote authority at a newer generation',() => {
  let delivered = 0;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,
    deliverInput:() => {delivered++; return true;}});
  assert.equal(fence.dispatch(state(),principal,packet(),bytes,10),true);
  assert.equal(fence.stop(state(),'local_stop'),true);
  assert.equal(fence.synchronize(state(2),{recover:true}),false);
  assert.equal(fence.blocked('desk'),true);
  assert.equal(fence.dispatch(state(2),principal,packet(2),bytes,10),false);
  assert.equal(delivered,1);
  assert.equal(fence.synchronize(state(3,'local'),{recover:true}),true);
  assert.equal(fence.dispatch(state(4),principal,packet(4),bytes,10),true);
  assert.equal(delivered,2);
});

test('sequence exhaustion is fail-closed without rollover and a newer authority restarts the sequence',() => {
  const delivered = [];
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,
    deliverInput:meta => {delivered.push(meta.sequence); return true;}});
  const max = Number.MAX_SAFE_INTEGER;
  const current = state(1);
  assert.equal(fence.dispatch(current,principal,packet(1,max-1),bytes,10),true);
  assert.equal(fence.dispatch(current,principal,packet(1,max,'pointer'),bytes,10),true);
  for (const sequence of [max,max+1,0,-1,1,NaN,Infinity,1.5])
    assert.equal(fence.dispatch(current,principal,packet(1,sequence,'gamepad'),bytes,10),false);
  assert.deepEqual(delivered,[max-1,max]);
  assert.equal(fence.synchronize(state(2,'local')),true);
  assert.equal(fence.dispatch(state(3),principal,packet(1,max),bytes,10),false);
  assert.equal(fence.dispatch(state(3),principal,packet(3,1),bytes,10),true);
  assert.equal(fence.dispatch(state(3),principal,packet(3,1,'touch'),bytes,10),false);
  assert.deepEqual(delivered,[max-1,max,1]);
});
test('a newer remote generation cannot clear a latched fault even with the recovery flag',() => {
  let deliver = false, calls = 0;
  const fence = createSharedInputFence({clock:() => 10,releaseHeld:() => true,
    deliverInput:() => {calls++; return deliver;}});
  assert.equal(fence.dispatch(state(),principal,packet(),bytes,10),false);
  deliver = true;
  assert.equal(fence.synchronize(state(2),{recover:true}),false);
  assert.equal(fence.blocked('desk'),true);
  assert.equal(fence.dispatch(state(2),principal,packet(2),bytes,10),false);
  assert.equal(calls,1);
  assert.equal(fence.synchronize(state(3,'local'),{recover:true}),true);
  assert.equal(fence.dispatch(state(4),principal,packet(4),bytes,10),true);
  assert.equal(calls,2);
});

test('clock reentry against another session cannot acknowledge the interrupted input',() => {
  for (const phase of ['before','after']) {
    let reads = 0, nested, deliveries = 0;
    const current = state(), other = {...state(),sessionId:'desk-other',targetId:'other-desktop'};
    const fence = createSharedInputFence({clock:() => {
      if (++reads === (phase === 'before' ? 1 : 2))
        nested = fence.dispatch(other,principal,packet(),bytes,10);
      return 10;
    },releaseHeld:() => true,deliverInput:() => {deliveries++; return true;}});
    assert.equal(fence.dispatch(current,principal,packet(),bytes,10),false);
    assert.equal(nested,false);
    assert.equal(deliveries,phase === 'before' ? 0 : 1);
    assert.equal(fence.blocked('desk'),true);
    assert.equal(fence.blocked('desk-other'),true);
    assert.equal(fence.synchronize(state(2,'local'),{recover:true}),true);
    assert.equal(fence.dispatch(state(3),principal,packet(3),bytes,10),true);
    assert.equal(fence.blocked('desk-other'),true);
  }
});
