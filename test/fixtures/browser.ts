// A headless Chromium driven over the DevTools protocol with Node's own WebSocket, so browser tests need no package.
// It uses the first browser it finds (CHROME, Playwright's cached headless shell, Google Chrome); none: null, and the
// test skips. close() asks the browser to quit, so it never leaves a killed Chrome's copy of itself behind.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

function findChrome(): string | null {
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const shells = existsSync(cache) ? readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse()
    .map(d => join(cache, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell')) : [];
  return [process.env.CHROME, ...shells, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p)) ?? null;
}

export type Browser = {
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  evaluate: <T>(expr: string) => Promise<T>;
  until: <T>(expr: string, what: string, ms?: number) => Promise<T>;
  reload: () => Promise<void>;
  close: () => Promise<void>;
};

export async function openBrowser(url: string, size = { width: 1200, height: 900 }): Promise<Browser | null> {
  const bin = findChrome();
  if (!bin) return null;
  const profile = mkdtempSync(join(tmpdir(), 'orch-chrome-'));
  const proc = spawn(bin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    `--window-size=${size.width},${size.height}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ws: WebSocket | undefined, n = 0;
  // Every step below may fail or stall; close() then still quits the browser and removes its profile.
  const close = async () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
    if (proc.exitCode === null && proc.signalCode === null) await new Promise(r => { const t = setTimeout(() => { proc.kill('SIGTERM'); r(null); }, 5000); proc.on('exit', () => { clearTimeout(t); r(null); }); });
    ws?.close();
    rmSync(profile, { recursive: true, force: true });
  };
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const within = <T>(p: Promise<T>, what: string, ms = 15000) =>
    Promise.race([p, wait(ms).then(() => { throw new Error(`browser: no ${what} in ${ms / 1000} s`); })]);
  try {
    const port = await within(new Promise<string>((res, rej) => {
      let err = '';
      proc.stderr!.on('data', d => { err += d; const m = err.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//); if (m) res(m[1]); });
      proc.on('exit', c => rej(new Error(`chrome exited ${c}: ${err}`)));
    }), 'DevTools line');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
    const target = pages.find(p => p.type === 'page');
    if (!target) throw new Error('browser: no page target');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await within(new Promise((res, rej) => { ws!.onopen = res; ws!.onerror = rej; }), 'DevTools connection');
    return await drive(ws);
  } catch (e) { await close(); throw e; }

  async function drive(ws: WebSocket): Promise<Browser> {
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const loads: (() => void)[] = [];
  ws.onmessage = e => {
    const m = JSON.parse(String(e.data));
    if (m.method === 'Page.loadEventFired') loads.splice(0).forEach(f => f());
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    m.error ? w.rej(new Error(m.error.message)) : w.res(m.result);
  };
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((res, rej) => {
    const id = ++n; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async <T>(expr: string): Promise<T> => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  };
  const until = async <T>(expr: string, what: string, ms = 8000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await evaluate<T>(expr).catch(() => undefined);
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
  const go = async (method: string, params = {}) => { const loaded = new Promise<void>(r => loads.push(r)); await send(method, params); await within(loaded, 'page load'); };
  await go('Page.navigate', { url });
  const reload = () => go('Page.reload');
  return { send, evaluate, until, reload, close };
  }
}
