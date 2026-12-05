import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveDisposition } from './p0-archive-policy.mjs';
const day = 86400000;
const base = { nowMs: 20*day, observedMs: 20*day, lastActivityMs: 6*day,
  maxAgeMs: 1000, workspaceRevision: 7, backupRevision: 7,
  alwaysOn: false, protectedWorkload: false, activeSession: false, offboarding: false,
  lifecycle: 'stopped', restoreVerified: true, backupEvidence: 'synthetic-receipt' };
test('exact inactivity boundary still requires review, never authorizes', () => {
  assert.deepEqual(archiveDisposition(base), { disposition: 'REVIEW_REQUIRED', reason: 'archive-candidate', authorized: false });
});
for (const [key, value, reason] of [
  ['lastActivityMs', 6*day+1, 'not-inactive-long-enough'],
  ['observedMs', 20*day-1001, 'stale-activity'],
  ['observedMs', 20*day+1, 'stale-activity'],
  ['lastActivityMs', 21*day, 'stale-activity'],
  ['maxAgeMs', -1, 'invalid-input'], ['nowMs', NaN, 'invalid-input'],
  ['workspaceRevision', 7.5, 'invalid-input'],
  ['alwaysOn', true, 'protected-or-unknown'], ['alwaysOn', undefined, 'protected-or-unknown'],
  ['protectedWorkload', true, 'protected-or-unknown'], ['activeSession', true, 'protected-or-unknown'],
  ['activeSession', undefined, 'protected-or-unknown'], ['offboarding', true, 'protected-or-unknown'],
  ['lifecycle', 'running', 'protected-or-unknown'], ['restoreVerified', false, 'backup-unverified'],
  ['backupRevision', 6, 'backup-unverified'], ['backupEvidence', ' ', 'backup-unverified'],
]) test(`${key}=${String(value)}`, () => {
  assert.deepEqual(archiveDisposition({...base, [key]:value}), {disposition:'HOLD', reason, authorized:false});
});
