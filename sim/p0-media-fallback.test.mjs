import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMedia } from './p0-media-fallback.mjs';

const policy = { profileRevision: 7, requested: 'processed', rawAllowed: true, nowMs: 1000, maxAgeMs: 100 };
const observed = { profileRevision: 7, observedAtMs: 900, processed: 'available', raw: 'available' };
const classify = (p = {}, o = {}) => classifyMedia({ ...policy, ...p, observation: { ...observed, ...o } });
for (const requested of ['raw', 'processed']) {
  for (const rawAllowed of [true, false]) {
    for (const processed of ['available', 'unavailable', 'unknown']) {
      for (const raw of ['available', 'unavailable', 'unknown']) {
        test(`${requested}/${rawAllowed}/${processed}/${raw}`, () => {
          const actual = classify({ requested, rawAllowed }, { processed, raw });
          let expected = 'blocked';
          if (requested === 'processed' && processed === 'available') expected = 'processed';
          else if (rawAllowed && raw === 'available') {
            if (requested === 'raw') expected = 'raw';
            else if (processed === 'unavailable') expected = 'degraded-raw';
          }
          assert.equal(actual.state, expected);
          assert.equal(actual.authorized, false);
        });
      }
    }
  }
}
for (const [name, p, o] of [
  ['stale', {}, { observedAtMs: 899 }], ['future', {}, { observedAtMs: 1001 }],
  ['wrong revision', {}, { profileRevision: 6 }], ['missing time', {}, { observedAtMs: undefined }],
  ['coerced authorization', { rawAllowed: 'true' }, {}], ['infinite freshness', { maxAgeMs: Infinity }, {}],
  ['wrong availability type', {}, { raw: true }], ['invalid requested mode', { requested: 'auto' }, {}],
]) test(name, () => assert.equal(classify(p, o).state, 'blocked'));
test('missing observation', () => assert.equal(classifyMedia(policy).state, 'blocked'));
