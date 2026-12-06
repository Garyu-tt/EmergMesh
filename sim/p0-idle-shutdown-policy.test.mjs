import assert from 'node:assert/strict';
import test from 'node:test';
import {idleShutdownIntent as intent} from './p0-idle-shutdown-policy.mjs';

const hour = 3600000, minute = 60000;
const p = {enabled:true, revision:7, idleMs:4*hour, warningMs:10*minute, freshMs:minute};
const idle = p.idleMs, due = idle+p.warningMs;
const o = {sampleAtMs:due, lastHumanInputAtMs:0, activityRevision:2, keepAwakeUntilMs:0, protection:'clear'};
const w = {activityRevision:2, policyRevision:7, lastHumanInputAtMs:0, deliveredAtMs:idle, cancelled:false};
const run = (now=due, policy=p, observation=o, warning=w) => intent(now,policy,observation,warning);
const cases = [
  ['disabled', () => run(due,{...p,enabled:false}), 'hold','disabled-or-unknown-policy'],
  ['invalid clock', () => run(NaN), 'hold','invalid-policy-or-clock'],
  ['invalid duration', () => run(due,{...p,warningMs:0}), 'hold','invalid-policy-or-clock'],
  ['stale sample', () => run(due,p,{...o,sampleAtMs:due-minute-1}), 'hold','missing-stale-or-invalid-telemetry'],
  ['missing input time', () => run(due,p,{...o,lastHumanInputAtMs:undefined}), 'hold','missing-stale-or-invalid-telemetry'],
  ['future observation', () => run(due,p,{...o,sampleAtMs:due+1}), 'hold','missing-stale-or-invalid-telemetry'],
  ['future input', () => run(due,p,{...o,lastHumanInputAtMs:due+1}), 'hold','missing-stale-or-invalid-telemetry'],
  ['protected job or call', () => run(due,p,{...o,protection:'protected'}), 'hold','protected-or-unknown'],
  ['unknown safety state', () => run(due,p,{...o,protection:'unknown'}), 'hold','protected-or-unknown'],
  ['keep-awake lease', () => run(due,p,{...o,keepAwakeUntilMs:due+1}), 'hold','keep-awake'],
  ['before threshold', () => run(idle-1,p,{...o,sampleAtMs:idle-1},null), 'hold','recent-human-input'],
  ['threshold warning', () => run(idle,p,{...o,sampleAtMs:idle},null), 'warn'],
  ['before warning period', () => run(due-1,p,{...o,sampleAtMs:due-1}), 'hold','warning-period'],
  ['requires post-warning sample', () => run(due,p,{...o,sampleAtMs:due-1}), 'hold','await-fresh-recheck'],
  ['cancelled warning', () => run(due,p,o,{...w,cancelled:true}), 'hold','warning-cancelled'],
  ['invalid delivery time', () => run(due,p,o,{...w,deliveredAtMs:due+1}), 'hold','invalid-warning'],
  ['premature warning', () => run(due,p,o,{...w,deliveredAtMs:idle-1}), 'hold','warning-before-threshold'],
  ['changed policy revision', () => run(due,{...p,revision:8}), 'warn'],
  ['changed activity revision', () => run(due,p,{...o,activityRevision:3}), 'warn'],
  ['new actual input', () => run(due,p,{...o,lastHumanInputAtMs:due}), 'hold','recent-human-input'],
  ['eligible with fresh recheck', () => run(), 'eligible-for-graceful-request'],
  ['custom idle threshold', () => run(due,{...p,idleMs:5*hour}), 'hold','recent-human-input'],
];
for (const [name, fn, expected, reason] of cases) test(name, () => {
  const result=fn(); assert.equal(result.intent,expected);
  if (reason) assert.equal(result.reason,reason);
});
test('same immutable snapshots produce same advisory intent, not a dispatch', () => {
  assert.deepEqual(run(),run());
  assert.deepEqual(run(),{intent:'eligible-for-graceful-request',activityRevision:2,
    policyRevision:7,lastHumanInputAtMs:0,warningDeliveredAtMs:idle});
});
