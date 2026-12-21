import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QuotaProviderUsageData } from '@openchamber/sdk';
import type { ForecastStateView } from './alerts-contract';
import {
  forecastObservation,
  isValidSnapshot,
  renderSnapshot,
  type ForecastObservation,
  type ForecastSnapshot,
  type RenderFormatOptions,
} from './forecast';
import { createTracker } from './tracker';

const MAX_AGE = 24 * 60 * 60_000;
const MAX_STALE = 15 * 60_000;
const MAX_FUTURE = 5 * 60_000;

export type ForecastControllerOptions = {
  dataDir: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  fetchTimeoutMs?: number;
  onFreshForecast?: (observation: ForecastObservation, atMs: number) => void | Promise<void>;
  getFormatOptions?: () => RenderFormatOptions | undefined;
};

export function createForecastController({
  dataDir,
  fetch,
  now = Date.now,
  fetchTimeoutMs,
  onFreshForecast,
  getFormatOptions,
}: ForecastControllerOptions) {
  const file = join(dataDir, 'forecast-cache.json');
  let snapshot: ForecastSnapshot | null = null;
  let dirty = false;
  let lastReason: 'retry-unknown' | 'storage' | null = null;
  let lastFetchStale = false;
  let lastMappedAt = 0;
  let lastObservedResetAtMs: number | null = null;
  let pendingFresh: { observation: ForecastObservation; atMs: number } | null = null;
  let pendingEval: Promise<void> = Promise.resolve();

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
      dataDir, fetch, now, fetchTimeoutMs,
      map: (payload, at, freshFetch) => {
        const obs = forecastObservation(payload, at);
        if (!obs) return { ok: false, configured: true, usage: null, error: 'Invalid forecast data' };
        const value = obs.snapshot;
        const previous = current();
        if (previous && value.updatedAtMs < previous.updatedAtMs) {
          return { ok: false, configured: true, usage: null, error: 'Invalid forecast data' };
        }
        if (!previous || JSON.stringify(value) !== JSON.stringify(previous)) {
          snapshot = value;
          dirty = true;
        }
        flush();
        if (obs.lastResetAtMs !== null) {
          lastObservedResetAtMs = obs.lastResetAtMs;
        }
        if (freshFetch) {
          pendingFresh = { observation: obs, atMs: at };
        }
        lastFetchStale = false;
        lastMappedAt = at;
        lastReason = dirty ? 'storage' : null;
        return renderSnapshot(snapshot, at, false, dirty ? 'storage' : undefined, getFormatOptions?.());
      },
    });
    try {
      if (readFileSync(join(dataDir, 'forecast-cooldown'), 'utf8') === 'pending') {
        lastFetchStale = true;
        lastReason = 'retry-unknown';
      }
    } catch { /* Missing or already validated by createTracker. */ }
  } catch {
    lastFetchStale = true;
    lastReason = 'storage';
  }

  const readUsage = async (formatOptions?: RenderFormatOptions): Promise<QuotaProviderUsageData> => {
    const activeFormat = formatOptions ?? getFormatOptions?.();
    try {
      current();
      flush();
      if (!tracker) {
        lastFetchStale = true;
        lastReason = 'storage';
        return { ...renderSnapshot(current(), now(), true, 'storage', activeFormat), error: 'Forecast storage unavailable' };
      }
      const result = await tracker();
      const fresh = pendingFresh;
      pendingFresh = null;
      if (fresh && onFreshForecast) {
        // Decouple serialized notification delivery from forecast responses so a slow
        // host callback never stalls /quota, /schedule (10s deadline), or /refresh.
        pendingEval = pendingEval
          .catch(() => undefined)
          .then(() => Promise.resolve(onFreshForecast(fresh.observation, fresh.atMs)).catch(() => undefined));
      }
      if (result.ok) {
        if (formatOptions) {
          return renderSnapshot(snapshot, lastMappedAt || now(), false, dirty ? 'storage' : undefined, formatOptions);
        }
        return result;
      }
      lastFetchStale = true;
      if (result.error === 'Forecast storage unavailable' || result.error === 'Forecast retry time unknown') {
        const reason = result.error === 'Forecast retry time unknown' ? 'retry-unknown' : 'storage';
        lastReason = reason;
        return { ...renderSnapshot(current(), now(), true, reason, activeFormat), error: result.error };
      }
      lastReason = dirty ? 'storage' : null;
      return renderSnapshot(current(), now(), true, dirty ? 'storage' : undefined, activeFormat);
    } catch {
      lastFetchStale = true;
      lastReason = 'storage';
      return { ...renderSnapshot(snapshot, now(), true, 'storage', activeFormat), error: 'Forecast storage unavailable' };
    }
  };

  const getForecastView = (atMs: number = now()): ForecastStateView => {
    let snap: ForecastSnapshot | null = null;
    try {
      snap = current();
    } catch {
      snap = snapshot;
    }
    if (!snap || !isValidSnapshot(snap) || snap.updatedAtMs > atMs + MAX_FUTURE) {
      return {
        snapshot: null,
        stale: true,
        expired: true,
        ageMs: null,
        reason: lastReason,
        nowMs: atMs,
      };
    }
    const ageMs = Math.max(0, atMs - snap.updatedAtMs);
    if (ageMs >= MAX_AGE) {
      return {
        snapshot: null,
        stale: true,
        expired: true,
        ageMs,
        reason: lastReason,
        nowMs: atMs,
      };
    }
    const stale = lastFetchStale || ageMs > MAX_STALE;
    return {
      snapshot: snap,
      stale,
      expired: false,
      ageMs,
      reason: dirty ? 'storage' : lastReason,
      nowMs: atMs,
    };
  };

  return {
    readUsage,
    flushAlerts: (): Promise<void> => pendingEval,
    getForecastView,
    getLastResetAtMs: (): number | null => lastObservedResetAtMs,
    getCurrentSnapshot: (): ForecastSnapshot | null => {
      try { return current(); }
      catch { return snapshot; }
    },
  };
}

export function createForecastReader(options: ForecastControllerOptions): () => Promise<QuotaProviderUsageData> {
  return createForecastController(options).readUsage;
}
