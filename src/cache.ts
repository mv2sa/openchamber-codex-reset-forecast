import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QuotaProviderUsageData } from '@openchamber/sdk';
import { forecastSnapshot, isValidSnapshot, renderSnapshot, type ForecastSnapshot } from './forecast';
import { createTracker } from './tracker';

const MAX_AGE = 24 * 60 * 60_000;
const MAX_FUTURE = 5 * 60_000;

export function createForecastReader({ dataDir, fetch, now = Date.now }: {
  dataDir: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}): () => Promise<QuotaProviderUsageData> {
  const file = join(dataDir, 'forecast-cache.json');
  let snapshot: ForecastSnapshot | null = null;
  let dirty = false;
  try {
    if (statSync(file).size > 1024) throw new Error();
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isValidSnapshot(value) || value.updatedAtMs > now() + MAX_FUTURE) throw new Error();
    snapshot = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      try { unlinkSync(file); } catch { /* A later read will report storage failures. */ }
    }
  }

  const save = (value: ForecastSnapshot) => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      created = true;
      renameSync(temporary, file);
    } finally {
      if (created) {
        try { unlinkSync(temporary); } catch { /* Already renamed. */ }
      }
    }
  };
  const current = (): ForecastSnapshot | null => {
    if (snapshot && (now() - snapshot.updatedAtMs >= MAX_AGE || snapshot.updatedAtMs > now() + MAX_FUTURE)) {
      snapshot = null;
      dirty = false;
      try { unlinkSync(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return snapshot;
  };
  const flush = () => {
    if (!dirty || !snapshot) return;
    try { save(snapshot); dirty = false; }
    catch {
      try { unlinkSync(file); } catch { /* The path may be unavailable. */ }
    }
  };
  let tracker: (() => Promise<QuotaProviderUsageData>) | undefined;
  try {
    tracker = createTracker({
      dataDir, fetch, now,
      map: (payload, at) => {
        const value = forecastSnapshot(payload, at);
        if (!value) return { ok: false, configured: true, usage: null, error: 'Invalid forecast data' };
        const previous = current();
        if (previous && value.updatedAtMs < previous.updatedAtMs) {
          return { ok: false, configured: true, usage: null, error: 'Invalid forecast data' };
        }
        if (!previous || JSON.stringify(value) !== JSON.stringify(previous)) {
          snapshot = value;
          dirty = true;
        }
        flush();
        return renderSnapshot(snapshot, at, false, dirty ? 'storage' : undefined);
      },
    });
  } catch { /* No reliable cooldown: serve the snapshot without starting a GET. */ }

  return async () => {
    try {
      current();
      flush();
      if (!tracker) return { ...renderSnapshot(current(), now(), true, 'storage'), error: 'Forecast storage unavailable' };
      const result = await tracker();
      if (result.ok) return result;
      if (result.error === 'Forecast storage unavailable' || result.error === 'Forecast retry time unknown') {
        return { ...renderSnapshot(current(), now(), true, result.error === 'Forecast retry time unknown' ? 'retry-unknown' : 'storage'), error: result.error };
      }
      return renderSnapshot(current(), now(), true, dirty ? 'storage' : undefined);
    } catch {
      return { ...renderSnapshot(snapshot, now(), true, 'storage'), error: 'Forecast storage unavailable' };
    }
  };
}
