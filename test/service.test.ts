import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, createTracker, startService } from '../src/tracker';
import { DEFAULT_ALERT_SETTINGS } from '../src/alerts-contract';

const map = (_payload: unknown, now: number) => ({
  ok: true as const, configured: true, usage: { windows: {} }, planLabel: String(now),
});
const valid = JSON.stringify({ v: 1, requestId: '1', method: 'usage.read', provider: 'ext-codex-reset-forecast', input: { credentials: {} } });
let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe('service', () => {
  test('fails closed on configuration and validates authenticated requests', async () => {
    for (const port of [undefined, '', '0', '65536', '2.5', 'abc']) {
      expect(() => startService(port, 'secret', { map })).toThrow();
    }
    expect(() => startService('1234', '', { map })).toThrow();
    let calls = 0;
    server = createService('secret', { map, fetch: async () => { calls++; return Response.json({}); } });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const url = `http://127.0.0.1:${address.port}`;
    const post = (body: string, token = 'secret') => fetch(`${url}/quota`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body,
    });
    expect((await post(valid, 'wrong')).status).toBe(401);
    expect((await fetch(`${url}/health`, { headers: { authorization: 'Bearer secret' } })).status).toBe(200);
    expect((await fetch(`${url}/quota`, { headers: { authorization: 'Bearer secret' } })).status).toBe(404);
    expect((await post('{')).status).toBe(400);
    expect((await post(valid.replace('"requestId":"1"', '"requestId":{"toString":null}'))).status).toBe(400);
    expect((await post(valid.replace('ext-codex-reset-forecast', 'ext-other'))).status).toBe(400);
    expect((await post(valid.replace('"credentials":{}', '"credentials":{"openai":{"type":"api","key":"private"}}'))).status).toBe(400);
    expect((await post('x'.repeat(16_385))).status).toBe(413);
    expect(calls).toBe(0);
    const response = await post(valid);
    expect(response.status).toBe(200);
    expect((await response.json()).data.ok).toBe(true);
    expect(calls).toBe(1);
  });

  test('coalesces requests, caches payload and maps with current time', async () => {
    let time = 1000;
    let calls = 0;
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const tracker = createTracker({ map, now: () => time, fetch: async (url, options) => {
      calls++;
      expect(url).toBe('https://codex-reset.com/api/forecast');
      expect(options?.method).toBe('GET');
      expect(options?.redirect).toBe('error');
      expect(options?.headers).toEqual({ accept: 'application/json', 'user-agent': 'openchamber-codex-reset-forecast/0.4.1 (+https://github.com/mv2sa)' });
      expect(options?.signal).toBeDefined();
      return pending;
    } });
    const first = tracker();
    const second = tracker();
    expect(calls).toBe(1);
    release(Response.json({ sample: 1 }));
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    time += 5000;
    expect((await tracker()).planLabel).toBe(String(time));
    expect(calls).toBe(1);
  });

  test('limits failed attempts and honors Retry-After', async () => {
    let time = 1000;
    let calls = 0;
    const tracker = createTracker({ map, now: () => time, fetch: async () => {
      calls++;
      return new Response('private error', { status: 429, headers: { 'retry-after': '120' } });
    } });
    expect(await tracker()).toEqual({ ok: false, configured: true, usage: null, error: 'Forecast rate limited' });
    time += 119_999;
    await tracker();
    expect(calls).toBe(1);
    time++;
    await tracker();
    expect(calls).toBe(2);
  });

  test('handles network, bad JSON and oversized upstream responses without leaking errors', async () => {
    for (const fetcher of [
      async () => { throw new Error('private token'); },
      async () => new Response('invalid'),
      async () => new Response('x'.repeat(1_000_001)),
      async () => new Response('private error', { status: 500 }),
    ]) {
      let calls = 0;
      const tracker = createTracker({ map, fetch: async () => { calls++; return fetcher(); } });
      const result = await tracker();
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private');
      await tracker();
      expect(calls).toBe(1);
    }
  });

  test('persists ordinary and Retry-After cooldowns across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-test-'));
    try {
      let time = 1_700_000_000_000;
      let calls = 0;
      let response = () => Response.json({ sample: 1 });
      const make = () => createTracker({ dataDir: dir, map, now: () => time, fetch: async () => {
        calls++;
        return response();
      } });
      expect((await make()()).ok).toBe(true);
      expect(readFileSync(join(dir, 'forecast-cooldown'), 'utf8')).toBe(String(time + 60_000));
      expect((await make()()).error).toBe('Forecast retry pending');
      expect(calls).toBe(1);
      time += 60_000;
      response = () => new Response(null, { status: 503, headers: { 'retry-after': new Date(time + 120_000).toUTCString() } });
      expect((await make()()).ok).toBe(false);
      time += 119_999;
      await make()();
      expect(calls).toBe(2);
      time++;
      response = () => new Response(null, { status: 429, headers: { 'retry-after': '180' } });
      await make()();
      time += 179_999;
      await make()();
      expect(calls).toBe(3);
      time++;
      response = () => { throw new Error('network'); };
      await make()();
      await make()();
      expect(calls).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ignores overflowing Retry-After and rejects invalid stored state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-test-'));
    try {
      let time = 1_700_000_000_000;
      let calls = 0;
      const make = () => createTracker({ dataDir: dir, map, now: () => time, fetch: async () => {
        calls++;
        return new Response(null, { status: 503, headers: { 'retry-after': '9'.repeat(400) } });
      } });
      await make()();
      time += 60_000 - 1;
      await make()();
      expect(calls).toBe(1);
      time++;
      await make()();
      expect(calls).toBe(2);
      writeFileSync(join(dir, 'forecast-cooldown'), 'not a timestamp');
      expect(make).toThrow();
      expect(() => createTracker({ dataDir: join(dir, 'missing'), map })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('retains long Retry-After values after restart', async () => {
    for (const kind of ['seconds', 'date']) {
      const dir = mkdtempSync(join(tmpdir(), 'forecast-test-'));
      try {
        let time = 1_700_000_000_000;
        let calls = 0;
        const delay = 48 * 60 * 60_000;
        const make = () => createTracker({ dataDir: dir, map, now: () => time, fetch: async () => {
          calls++;
          return new Response(null, { status: 503, headers: { 'retry-after': kind === 'seconds' ? String(delay / 1000) : new Date(time + delay).toUTCString() } });
        } });
        await make()();
        expect(readFileSync(join(dir, 'forecast-cooldown'), 'utf8')).toBe(String(time + delay));
        time += delay - 1;
        await make()();
        expect(calls).toBe(1);
        time++;
        await make()();
        expect(calls).toBe(2);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test('unfinalized requests fail closed after restart and can recover in the original process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forecast-test-'));
    const dir = join(root, 'data');
    const moved = join(root, 'moved');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(dir);
      let time = 1_700_000_000_000;
      let calls = 0;
      const make = () => createTracker({ dataDir: dir, map, now: () => time, fetch: async () => {
        calls++;
        expect(readFileSync(join(dir, 'forecast-cooldown'), 'utf8')).toBe('pending');
        renameSync(dir, moved);
        return new Response(null, { status: 503, headers: { 'retry-after': '300' } });
      } });
      const original = make();
      expect((await original()).error).toBe('Forecast storage unavailable');
      renameSync(moved, dir);
      time += 61_000;
      expect((await make()()).error).toBe('Forecast retry time unknown');
      expect(calls).toBe(1);
      expect((await original()).error).toBe('Forecast unavailable');
      expect(readFileSync(join(dir, 'forecast-cooldown'), 'utf8')).toBe(String(time - 61_000 + 300_000));
      expect((await make()()).error).toBe('Forecast retry pending');
      expect(calls).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('invalid Retry-After keeps the ordinary cooldown', async () => {
    let time = 1_700_000_000_000;
    let calls = 0;
    const tracker = createTracker({ map, now: () => time, fetch: async () => {
      calls++;
      return new Response(null, { status: 503, headers: { 'retry-after': 'invalid' } });
    } });
    await tracker();
    time += 59_999;
    await tracker();
    expect(calls).toBe(1);
    time++;
    await tracker();
    expect(calls).toBe(2);
  });

  test('serves authenticated /schedule, /state, /settings, /refresh, /test-notify and rejects Origin headers', async () => {
    let settings = { ...DEFAULT_ALERT_SETTINGS };
    let scheduledRuns = 0;
    let refreshed = 0;
    const makeState = () => ({
      forecast: { snapshot: null, stale: true, expired: true, ageMs: null, reason: null, nowMs: 1_700_000_000_000 },
      settings: { ...settings },
      alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: null },
    });
    server = createService('secret', {
      map,
      fetch: async () => Response.json({}),
      runSchedule: async () => { scheduledRuns += 1; return { ok: true }; },
      readState: async () => makeState(),
      saveSettings: async (next) => { settings = { ...next }; return makeState(); },
      refreshState: async () => { refreshed += 1; return makeState(); },
      testNotify: async () => ({ delivered: true, alertState: makeState().alertState }),
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const url = `http://127.0.0.1:${address.port}`;
    const auth = { authorization: 'Bearer secret' };

    // Rejects Origin-bearing requests.
    expect((await fetch(`${url}/health`, { headers: { ...auth, origin: 'https://evil.example' } })).status).toBe(403);

    // Schedule validation & execution.
    expect((await fetch(`${url}/schedule`, {
      method: 'POST', headers: auth, body: JSON.stringify({ v: 1, requestId: 'r1', id: 'wrong-id', at: 1_700_000_000_000 }),
    })).status).toBe(400);
    expect((await fetch(`${url}/schedule`, {
      method: 'POST', headers: auth, body: JSON.stringify({ v: 1, requestId: 'r2', id: 'forecast-check', at: 1_700_000_000_000 }),
    })).status).toBe(200);
    expect(scheduledRuns).toBe(1);

    // State read & settings validation.
    const stateResp = await fetch(`${url}/state`, { headers: auth });
    expect(stateResp.status).toBe(200);
    expect((await stateResp.json()).settings.threshold).toBe(80);

    expect((await fetch(`${url}/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ ...DEFAULT_ALERT_SETTINGS, threshold: 0 }),
    })).status).toBe(400);
    const saveResp = await fetch(`${url}/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ ...DEFAULT_ALERT_SETTINGS, threshold: 75 }),
    });
    expect(saveResp.status).toBe(200);
    expect((await saveResp.json()).settings.threshold).toBe(75);

    // Refresh & test notification.
    expect((await fetch(`${url}/refresh`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(200);
    expect(refreshed).toBe(1);
    const testResp = await fetch(`${url}/test-notify`, { method: 'POST', headers: auth, body: '{}' });
    expect(testResp.status).toBe(200);
    expect((await testResp.json()).delivered).toBe(true);
  });

  test('fails closed with 500 on /state, /refresh, and /settings when storage is unavailable', async () => {
    const failStorage = async () => { throw new Error('Service storage unavailable'); };
    server = createService('secret', {
      map,
      fetch: async () => Response.json({}),
      readState: failStorage,
      refreshState: failStorage,
      saveSettings: failStorage,
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const url = `http://127.0.0.1:${address.port}`;
    const auth = { authorization: 'Bearer secret' };

    expect((await fetch(`${url}/state`, { headers: auth })).status).toBe(500);
    expect((await fetch(`${url}/refresh`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(500);
    expect((await fetch(`${url}/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify(DEFAULT_ALERT_SETTINGS),
    })).status).toBe(500);
  });
});
