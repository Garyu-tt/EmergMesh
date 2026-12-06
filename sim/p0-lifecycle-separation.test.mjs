import assert from 'node:assert/strict';
import test from 'node:test';
import {archiveDisposition} from './p0-archive-policy.mjs';
import {idleShutdownIntent} from './p0-idle-shutdown-policy.mjs';

const HOUR = 3600000, MINUTE = 60000, DAY = 24 * HOUR;
const now = 15 * DAY;
const policy = {enabled: true, revision: 1, idleMs: 4 * HOUR, warningMs: 10 * MINUTE, freshMs: MINUTE};
const activity = {sampleAtMs: now, lastHumanInputAtMs: 0, activityRevision: 3, keepAwakeUntilMs: 0, protection: 'clear'};
const warning = {activityRevision: 3, policyRevision: 1, lastHumanInputAtMs: 0, deliveredAtMs: now - 11 * MINUTE, cancelled: false};
const archive = {nowMs: now, observedMs: now, lastActivityMs: 0, maxAgeMs: MINUTE,
  workspaceRevision: 3, backupRevision: 3, alwaysOn: false, protectedWorkload: false,
  activeSession: false, offboarding: false, lifecycle: 'stopped',
  restoreVerified: true, backupEvidence: 'synthetic local receipt'};

test('eligible shutdown intent is not stopped state or archive authority', () => {
  assert.equal(idleShutdownIntent(now, policy, activity, warning).intent, 'eligible-for-graceful-request');
  assert.deepEqual(archiveDisposition({...archive, lifecycle: 'running'}), {
    disposition: 'HOLD', reason: 'protected-or-unknown', authorized: false
  });
});

test('recorded stop does not waive inactivity or backup checks', () => {
  for (const [changes, reason] of [
    [{lastActivityMs: now - 4 * HOUR}, 'not-inactive-long-enough'],
    [{backupRevision: 2}, 'backup-unverified'],
    [{restoreVerified: false}, 'backup-unverified']
  ]) assert.deepEqual(archiveDisposition({...archive, ...changes}), {disposition: 'HOLD', reason, authorized: false});
});

test('passing both lab policies still requires explicit archive review', () => {
  assert.equal(idleShutdownIntent(now, policy, activity, warning).intent, 'eligible-for-graceful-request');
  assert.deepEqual(archiveDisposition(archive), {
    disposition: 'REVIEW_REQUIRED', reason: 'archive-candidate', authorized: false
  });
});
