import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { iconPng, ICONS } from '../src/icons.ts';

// The pixels of an 8-bit RGB PNG, the only kind iconPng writes.
function decode(png: Buffer) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  let o = 8, w = 0, h = 0;
  const idat: Buffer[] = [];
  while (o < png.length) {
    const len = png.readUInt32BE(o), type = png.subarray(o + 4, o + 8).toString('latin1'), data = png.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); assert.deepEqual([data[8], data[9]], [8, 2], '8-bit RGB'); }
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), row = 1 + w * 3;
  return { w, h, at: (x: number, y: number) => [...raw.subarray(y * row + 1 + x * 3, y * row + 4 + x * 3)] };
}

test('the icons are PNGs of their declared sizes: dark ground, amber disc, faint orbit, all inside the maskable centre', () => {
  for (const [path, n] of Object.entries(ICONS)) {
    const p = decode(iconPng(n));
    assert.deepEqual([p.w, p.h], [n, n], path);
    assert.deepEqual(p.at(0, 0), [0x13, 0x12, 0x10], `${path}: the corner is the cockpit's dark`);
    assert.deepEqual(p.at(n >> 1, n >> 1), [0xf0, 0xa2, 0x4b], `${path}: the centre is amber`);
    const orbit = p.at(Math.round(n / 2 + 0.34 * n), n >> 1);
    assert.ok(orbit[0] > 0x13 && orbit[0] < 0xf0, `${path}: the orbit is a fainter amber (${orbit})`);
    // A maskable icon may be cropped to the centre circle of 80 %: nothing of the mark lies outside it.
    for (let y = 0; y < n; y += 3) for (let x = 0; x < n; x += 3)
      if (Math.hypot(x + 0.5 - n / 2, y + 0.5 - n / 2) > 0.4 * n) assert.deepEqual(p.at(x, y), [0x13, 0x12, 0x10], `${path}: (${x}, ${y}) outside the safe zone`);
  }
});

// src/sw.js run against stand-ins for the service worker globals: what it caches, and which fetches it answers.
function worker() {
  const handlers: Record<string, (e: any) => void> = {}, cached: string[][] = [], deleted: string[] = [];
  let network: (r: any) => Promise<any> = async () => 'from the network';
  const self = { addEventListener: (k: string, f: (e: any) => void) => { handlers[k] = f; }, skipWaiting: async () => {}, clients: { claim: async () => {} } };
  const caches = {
    open: async () => ({ addAll: async (urls: string[]) => { cached.push(urls); } }),
    keys: async () => ['orch-offline-v0', 'orch-offline-v1'],
    delete: async (k: string) => { deleted.push(k); return true; },
    match: async (u: string) => `cached ${u}`,
  };
  runInNewContext(readFileSync(join(import.meta.dirname, '../src/sw.js'), 'utf8'), { self, caches, fetch: (r: any) => network(r) });
  const run = async (kind: string, extra: object = {}) => {
    let waited: Promise<unknown> | undefined, answered: Promise<unknown> | undefined;
    handlers[kind]({ waitUntil: (p: Promise<unknown>) => { waited = p; }, respondWith: (p: Promise<unknown>) => { answered = p; }, ...extra });
    await waited;
    return answered;
  };
  return { run, cached, deleted, offline: () => { network = async () => { throw new TypeError('Load failed'); }; },
    answers: (status: number) => { network = async () => ({ status }); }, uncached: () => { caches.match = async () => undefined as never; } };
}

test('the service worker shows the offline page when serve answers for a cockpit that is down (502, 503, 504)', async () => {
  const w = worker();
  await w.run('install');
  const load = () => w.run('fetch', { request: { mode: 'navigate', url: '/' } });
  for (const status of [502, 503, 504]) { w.answers(status); assert.equal(await load(), 'cached /offline.html', String(status)); }
  for (const status of [200, 401, 404, 500]) { w.answers(status); assert.deepEqual(await load(), { status }, `${status} is the cockpit's own answer`); }
  w.answers(503);
  assert.equal(await w.run('fetch', { request: { mode: 'cors', url: '/api/cockpit' } }), undefined, 'an API call still goes past the worker');
  w.uncached();
  assert.deepEqual(await load(), { status: 503 }, 'before the offline page is cached, serve\'s own answer stands');
});

test('the service worker caches only the offline page and answers only page loads, from the network first', async () => {
  const w = worker();
  await w.run('install');
  // The worker's arrays come from its own realm: compare them as plain data.
  assert.deepEqual(JSON.parse(JSON.stringify(w.cached)), [['/offline.html']], 'one file cached, nothing else');
  await w.run('activate');
  assert.deepEqual(w.deleted, ['orch-offline-v0'], 'an older cache goes');

  assert.equal(await w.run('fetch', { request: { mode: 'cors', url: '/api/cockpit' } }), undefined, 'an API call is left to the browser');
  assert.equal(await w.run('fetch', { request: { mode: 'no-cors', url: '/media?p=x.png' } }), undefined, 'so is an image');
  assert.equal(await w.run('fetch', { request: { mode: 'navigate', url: '/' } }), 'from the network', 'a page load goes to the network');
  w.offline();
  assert.equal(await w.run('fetch', { request: { mode: 'navigate', url: '/' } }), 'cached /offline.html', 'the Mac unreachable: the offline page');
});
