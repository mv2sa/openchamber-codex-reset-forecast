import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createForecastReader } from '../src/cache';
import { createService } from '../src/tracker';

const fixture = (at: number, p24 = 31) => ({
  updated_at: new Date(at).toISOString(),
  probabilities: { rounded_24h: p24, rounded_48h: 60 },
});
const signal = {
  tweet_id: '123', at: '2026-12-11T17:00:00.000Z', kind: 'signal',
  signal_type: 'dated_commitment', delivery_destination: 'alerts',
  window: { target_kind: 'deadline', target_at: '2026-12-12T04:00:00.000Z' },
};

describe('forecast cache', () => {
  test('remaps a cached payload when its banked outlook expires', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      let time = Date.parse('2026-12-11T18:14:25.000Z');
      let calls = 0;
      const payload = {
        ...fixture(Date.parse('2026-12-11T18:00:00.000Z')),
        mode: 'announced', official_signal: signal,
        reset_outlook: {
          mode: 'announced', updated_at: '2026-12-11T17:59:30.000Z',
          display_signal: { ...signal, reset_type: 'banked' },
        },
      };
      const read = createForecastReader({ dataDir: dir, now: () => time, fetch: async () => {
        calls++;
        return Response.json(payload);
      } });
      expect(JSON.stringify(await read())).toContain('Banked grant');
      time = Date.parse('2026-12-11T18:14:40.000Z');
      const result = JSON.stringify(await read());
      expect(result).toContain('Next 24h');
      expect(result).not.toContain('Banked grant');
      expect(result).not.toContain('Global reset');
      expect(calls).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('stores corrections at the same source time without renewing expiry or rewriting unchanged data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      let time = Date.parse('2026-12-11T18:00:00.000Z');
      const source = time;
      let corrected = false;
      const read = createForecastReader({ dataDir: dir, now: () => time, fetch: async () => Response.json({
        ...fixture(source), mode: 'announced', official_signal: signal,
        latest_alert: { id: '123', kind: 'watch', state: 'active', corrected },
      }) });
      expect(JSON.stringify(await read())).toContain('Global reset');
      time += 60_000;
      corrected = true;
      expect(JSON.stringify(await read())).not.toContain('Global reset');
      const file = join(dir, 'forecast-cache.json');
      expect(JSON.parse(readFileSync(file, 'utf8')).announcement).toBeNull();
      expect(JSON.parse(readFileSync(file, 'utf8')).updatedAtMs).toBe(source);
      const inode = statSync(file).ino;
      await read();
      expect(statSync(file).ino).toBe(inode);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('keeps newer live data when cache writes fail and retries persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      let time = 1_700_000_000_000;
      let mode = 'success';
      const read = createForecastReader({ dataDir: dir, now: () => time, fetch: async () =>
        mode === 'outage' ? new Response(null, { status: 503 }) : Response.json(fixture(time, mode === 'new' ? 42 : 31)),
      });
      await read();
      const file = join(dir, 'forecast-cache.json');
      rmSync(file);
      mkdirSync(file);
      time += 60_000;
      mode = 'new';
      const fresh = await read();
      expect(JSON.stringify(fresh)).toContain('42%');
      expect(fresh.usage?.windows.Storage?.valueLabel).toBe('Unavailable');
      time += 60_000;
      mode = 'outage';
      const stale = await read();
      expect(JSON.stringify(stale)).toContain('42%');
      expect(JSON.stringify(stale).toLowerCase()).toContain('stale');
      expect(stale.usage?.windows.Storage?.valueLabel).toBe('Unavailable');
      rmSync(file, { recursive: true });
      const recovered = await read();
      expect(JSON.stringify(recovered)).toContain('42%');
      expect(recovered.usage?.windows.Storage).toBeUndefined();
      expect(JSON.parse(readFileSync(file, 'utf8')).p24).toBe(42);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('reports unresolved cooldown with the saved stale reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      const time = 1_700_000_000_000;
      const options = { dataDir: dir, now: () => time, fetch: async () => Response.json(fixture(time)) };
      await createForecastReader(options)();
      writeFileSync(join(dir, 'forecast-cooldown'), 'pending');
      const result = await createForecastReader(options)();
      expect(JSON.stringify(result)).toContain('31%');
      expect(JSON.stringify(result).toLowerCase()).toContain('stale');
      expect(result.error).toBe('Forecast retry time unknown');
      expect(JSON.stringify(result.usage).toLowerCase()).toContain('unknown');
      writeFileSync(join(dir, 'forecast-cooldown'), 'invalid');
      const storage = await createForecastReader(options)();
      expect(JSON.stringify(storage)).toContain('31%');
      expect(JSON.stringify(storage.usage)).toContain('Storage');
      expect(storage.error).toBe('Forecast storage unavailable');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('the quota handler returns unavailable during a cold outage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    const server = createService('secret', { readUsage: createForecastReader({
      dataDir: dir, fetch: async () => { throw new Error('offline'); },
    }) });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing address');
      const response = await fetch(`http://127.0.0.1:${address.port}/quota`, {
        method: 'POST', headers: { authorization: 'Bearer secret' },
        body: JSON.stringify({ v: 1, requestId: '1', method: 'usage.read', provider: 'ext-codex-reset-forecast', input: { credentials: {} } }),
      });
      const result = await response.json();
      expect(result.ok).toBe(true);
      expect(result.data.ok).toBe(true);
      expect(JSON.stringify(result.data)).toContain('Forecast unavailable');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cold outage returns an explicit unavailable result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      const read = createForecastReader({ dataDir: dir, fetch: async () => { throw new Error('private'); } });
      const result = await read();
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).toContain('Forecast unavailable');
      expect(JSON.stringify(result)).not.toContain('private');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('persists fresh forecasts, shows stale data through restart, expires and recovers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      const start = 1_700_000_000_000;
      let time = start;
      let calls = 0;
      let response = () => Response.json(fixture(time));
      const make = () => createForecastReader({ dataDir: dir, now: () => time, fetch: async () => {
        calls++;
        return response();
      } });
      let read = make();
      const fresh = await read();
      expect(fresh.ok).toBe(true);
      expect(JSON.stringify(fresh)).toContain('31%');
      expect(JSON.stringify(fresh).toLowerCase()).not.toContain('stale');
      const file = join(dir, 'forecast-cache.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ updatedAtMs: start, p24: 31, p48: 60, announcement: null });
      time += 1000;
      expect(JSON.stringify(await read()).toLowerCase()).not.toContain('stale');
      expect(calls).toBe(1);
      time = start + 60_000;
      response = () => new Response(null, { status: 503, headers: { 'retry-after': '86400' } });
      expect(JSON.stringify(await read()).toLowerCase()).toContain('stale');
      read = make();
      expect(JSON.stringify(await read()).toLowerCase()).toContain('stale');
      expect(calls).toBe(2);
      time = start + 24 * 60 * 60_000 - 1000;
      expect(JSON.stringify(await read())).toContain('31%');
      time += 1000;
      const expired = JSON.stringify(await read());
      expect(expired).toContain('Forecast unavailable');
      expect(expired).not.toContain('31%');
      expect(existsSync(file)).toBe(false);
      expect(calls).toBe(2);
      time = start + 24 * 60 * 60_000 + 60_000;
      response = () => Response.json(fixture(time, 42));
      const recovered = JSON.stringify(await read());
      expect(recovered).toContain('42%');
      expect(recovered.toLowerCase()).not.toContain('stale');
      expect(calls).toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('invalid, old and future responses cannot replace the last success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      let time = 1_700_000_000_000;
      let body: unknown = fixture(time);
      const read = createForecastReader({ dataDir: dir, now: () => time, fetch: async () => Response.json(body) });
      await read();
      const file = join(dir, 'forecast-cache.json');
      const saved = readFileSync(file, 'utf8');
      for (const value of [null, fixture(time - 60_000), fixture(time + 86_400_000), { updated_at: 'invalid' }]) {
        time += 60_000;
        body = value;
        const result = JSON.stringify(await read());
        expect(result.toLowerCase()).toContain('stale');
        expect(result).toContain('31%');
        expect(readFileSync(file, 'utf8')).toBe(saved);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('discards corrupt cache and handles 429 cooldown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-cache-'));
    try {
      const file = join(dir, 'forecast-cache.json');
      writeFileSync(file, JSON.stringify({ updatedAtMs: 1, p24: 10, p48: 20, announcement: null, secret: 'discard' }));
      let time = 1_700_000_000_000;
      let calls = 0;
      const read = createForecastReader({ dataDir: dir, now: () => time, fetch: async () => {
        calls++;
        return new Response(null, { status: 429, headers: { 'retry-after': '300' } });
      } });
      expect(existsSync(file)).toBe(false);
      expect(JSON.stringify(await read())).toContain('Forecast unavailable');
      time += 60_000;
      expect(JSON.stringify(await read())).toContain('Forecast unavailable');
      expect(calls).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
