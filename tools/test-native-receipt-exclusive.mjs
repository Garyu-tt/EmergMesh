// Run with the pinned Node: node --test tools/test-native-receipt-exclusive.mjs
// Exercise the documented capture itself against a disposable synthetic child.
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

const doc = readFileSync(new URL('../docs/offline-lab-acceptance-record.md', import.meta.url), 'utf8');
const match = doc.replace(/\r\n/g, '\n').match(/\$capture = @'\n([\s\S]*?)\n'@/);
assert.ok(match, 'documented PowerShell capture must be present');
const capture = match[1];

for (const existing of [null, 'gates.json', 'gates.stderr', 'exit-code.txt']) {
  test('native receipt: ' + (existing ?? 'fresh destination'), () => {
    const root = mkdtempSync(join(tmpdir(), 'receipt-exclusive-'));
    try {
      mkdirSync(join(root, 'tools'));
      const evidence = join(root, 'evidence');
      mkdirSync(evidence);
      writeFileSync(join(root, 'tools/run-lab-checks.mjs'),
        'process.stdout.write(Buffer.from([0,255])); process.stderr.write(Buffer.from([255,0])); process.exitCode=7;');
      if (existing) writeFileSync(join(evidence, existing), 'prior receipt');
      const run = spawnSync(process.execPath,
        ['--input-type=commonjs', '-e', capture, '--', evidence], {cwd:root});
      assert.ifError(run.error);
      assert.equal(run.signal, null);
      if (!existing) {
        assert.equal(run.status, 7);
        assert.equal(readFileSync(join(evidence, 'exit-code.txt'), 'utf8'), '7\n');
        assert.deepEqual(readFileSync(join(evidence, 'gates.json')), Buffer.from([0,255]));
        assert.deepEqual(readFileSync(join(evidence, 'gates.stderr')), Buffer.from([255,0]));
      } else {
        assert.notEqual(run.status, 0);
        assert.equal(readFileSync(join(evidence, existing), 'utf8'), 'prior receipt');
        if (existing !== 'exit-code.txt') assert.equal(existsSync(join(evidence, 'exit-code.txt')), false);
      }
    } finally {
      rmSync(root, {recursive:true, force:true});
    }
  });
}
