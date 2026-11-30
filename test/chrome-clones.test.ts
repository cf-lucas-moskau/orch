import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLONE_GRACE_MS, cloneLine, logLine, parseCloneNames, staleClones } from '../src/disk.ts';

const X = '/var/folders/x/X/com.google.Chrome.code_sign_clone';
const now = 1_000_000_000_000;
const c = (name: string, age: number) => ({ path: `${X}/${name}`, name, mtime: now - age });

test('parseCloneNames reads clone names from lsof -Fn output', () => {
  const lsof = `p123\nn${X}/code_sign_clone.v3skz9/Google Chrome.app/Contents/MacOS/Google Chrome\nn/usr/lib/dyld\nn${X}/code_sign_clone.v3skz9/x\n`;
  assert.deepEqual([...parseCloneNames(lsof)], ['code_sign_clone.v3skz9']);
  assert.equal(parseCloneNames('').size, 0);
});

test('staleClones keeps clones in use and young ones, returns the rest', () => {
  const clones = [c('code_sign_clone.live', 30 * 86400_000), c('code_sign_clone.old', 86400_000), c('code_sign_clone.new', CLONE_GRACE_MS - 1)];
  assert.deepEqual(staleClones(clones, new Set(['code_sign_clone.live']), now), [`${X}/code_sign_clone.old`]);
  assert.deepEqual(staleClones([c('code_sign_clone.edge', CLONE_GRACE_MS)], new Set(), now), [`${X}/code_sign_clone.edge`]);
});

test('cloneLine says nothing when nothing went', () => {
  assert.equal(cloneLine(0, 0), '');
  assert.match(cloneLine(1, 2 * 1048576), /removed 1 leftover Chrome copy \(2\.0 GB/);
  assert.match(cloneLine(60, 128 * 1048576), /removed 60 leftover Chrome copies/);
});

test('capLogs empties a log past the cap and leaves smaller ones', async () => {
  const { mkdtempSync, writeFileSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { capLogs } = await import('../src/disk-io.ts');
  const d = mkdtempSync(join(tmpdir(), 'caplogs-'));
  const big = join(d, 'big.log'), small = join(d, 'small.log');
  writeFileSync(big, 'x'.repeat(3 * 1024));
  writeFileSync(small, 'x'.repeat(1024));
  assert.deepEqual(capLogs([big, small, join(d, 'missing.log')], 2), [{ path: big, kb: 3 }]);
  assert.equal(statSync(big).size, 0);
  assert.equal(statSync(small).size, 1024);
  assert.match(logLine(big, 3 * 1048576), /^DISK log: emptied .*big\.log at 3\.0 GB$/);
});
