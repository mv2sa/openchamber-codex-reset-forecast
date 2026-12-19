import type { QuotaProviderUsageData } from '@openchamber/sdk';
import { formatTimestamp, formatUtcTime } from './timezone';

const SOURCE_HOST = 'codex-reset.com';
const MAX_STALE_MS = 15 * 60_000;
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_ID_LENGTH = 128;

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const COMMITMENT_TYPES: ReadonlySet<string> = new Set(['dated_commitment', 'commitment']);

type Obj = Record<string, unknown>;
type WindowMap = NonNullable<QuotaProviderUsageData['usage']>['windows'];
type ResetKind = 'global' | 'banked';
type Announcement = { kind: ResetKind; deadlineMs: number | null; replacesOdds: boolean };
type SnapshotReason = 'retry-unknown' | 'storage';

export type ForecastSnapshot = {
  updatedAtMs: number;
  p24: number;
  p48: number;
  announcement: Announcement | null;
};

export type ForecastObservation = {
  snapshot: ForecastSnapshot;
  lastResetAtMs: number | null;
  announcementKey: string | null;
};

type ParseResult = { ok: true; observation: ForecastObservation } | { ok: false; error: string };

const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEpochMs = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;
const row = (valueLabel: string) => ({ usedPercent: null, valueLabel });
const fail = (error: string): QuotaProviderUsageData => ({ ok: false, configured: true, error, usage: null });
const isFresh = (ms: number, nowMs: number): boolean => nowMs - ms <= MAX_STALE_MS && ms - nowMs <= MAX_FUTURE_MS;

const addReasonRow = (windows: WindowMap, reason?: SnapshotReason): void => {
  if (reason === 'retry-unknown') windows.Retry = row('Time unknown');
  else if (reason === 'storage') windows.Storage = row('Unavailable');
};

const unavailable = (reason?: SnapshotReason): QuotaProviderUsageData => {
  const windows: WindowMap = { Status: row('Forecast unavailable') };
  addReasonRow(windows, reason);
  windows.Source = row(SOURCE_HOST);
  return { ok: true, configured: true, usage: { windows } };
};

const readId = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > 0 && s.length <= MAX_ID_LENGTH ? s : null;
};

const readPct = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null;

const readResetKind = (v: unknown): ResetKind | 'absent' | 'invalid' =>
  v === undefined || v === null ? 'absent' : v === 'global' || v === 'banked' ? v : 'invalid';

const parseIsoMs = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const m = ISO_RE.exec(v);
  if (!m) return null;
  const ms = Date.parse(v);
  if (!isEpochMs(ms)) return null;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return day.getUTCFullYear() === Number(m[1]) && day.getUTCMonth() + 1 === Number(m[2]) && day.getUTCDate() === Number(m[3]) ? ms : null;
};

export const formatUtc = formatUtcTime;

export const formatAge = (ageMs: number): string => {
  const mins = Math.floor(Math.max(0, ageMs) / 60_000);
  if (mins < 1) return '<1m old';
  if (mins < 60) return `${mins}m old`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h old` : `${h}h ${m}m old`;
};

const readDeadline = (win: unknown, atMs: number): number | null => {
  if (!isObj(win) || win.target_kind !== 'deadline') return null;
  const target = parseIsoMs(win.target_at);
  return target !== null && target >= atMs ? target : null;
};

const readFreshOutlook = (outlook: Obj | null, nowMs: number): Obj | null => {
  if (!outlook) return null;
  const ms = parseIsoMs(outlook.updated_at);
  return ms !== null && isFresh(ms, nowMs) ? outlook : null;
};

const parseCommitment = (sig: Obj, nowMs: number, allowMissingId: boolean): { id: string | null; atMs: number } | null => {
  const id = readId(sig.tweet_id);
  if (id === null && !(allowMissingId && (sig.tweet_id === undefined || sig.tweet_id === null))) return null;
  const atMs = parseIsoMs(sig.at);
  if (atMs === null || atMs - nowMs > MAX_FUTURE_MS) return null;
  if (sig.kind !== undefined && sig.kind !== 'signal') return null;
  if (sig.delivery_destination !== undefined && sig.delivery_destination !== 'alerts') return null;

  const sigType = typeof sig.signal_type === 'string' ? sig.signal_type : undefined;
  const band = isObj(sig.score) && typeof sig.score.band === 'string' ? sig.score.band : undefined;
  if (sigType !== undefined) {
    if (!COMMITMENT_TYPES.has(sigType) || (band !== undefined && !COMMITMENT_TYPES.has(band))) return null;
  } else if (band === undefined || !COMMITMENT_TYPES.has(band)) {
    return null;
  }
  return { id, atMs };
};

const inspectBoundAlert = (alert: unknown, id: string | null, atMs: number): { suppressed: boolean; deadlineMs: number | null } => {
  if (id === null || !isObj(alert) || readId(alert.id) !== id) return { suppressed: false, deadlineMs: null };
  if (alert.source_at !== undefined && parseIsoMs(alert.source_at) !== atMs) return { suppressed: false, deadlineMs: null };
  if (alert.corrected === true || (typeof alert.state === 'string' && alert.state !== 'active')) {
    return { suppressed: true, deadlineMs: null };
  }
  const activeWatch = alert.kind === 'watch' && alert.state === 'active';
  return { suppressed: false, deadlineMs: activeWatch ? readDeadline(alert.window, atMs) : null };
};

const isSupersededByOpportunity = (outlook: Obj | null, atMs: number, kind: ResetKind): boolean => {
  if (!outlook || !isObj(outlook.last_opportunity)) return false;
  const oppMs = parseIsoMs(outlook.last_opportunity.at);
  if (oppMs === null || oppMs < atMs) return false;
  const types = outlook.last_opportunity.types;
  return !Array.isArray(types) || types.length === 0 || types.includes(kind);
};

const resolveAnnouncement = (payload: Obj, lastResetAtMs: number | null, nowMs: number): { announcement: Announcement; key: string } | null => {
  const rawOutlook = isObj(payload.reset_outlook) ? payload.reset_outlook : null;
  const freshOutlook = readFreshOutlook(rawOutlook, nowMs);
  const outlookUsable = freshOutlook !== null && (freshOutlook.mode === undefined || freshOutlook.mode === 'announced');
  const rawDisplay = rawOutlook && isObj(rawOutlook.display_signal) ? rawOutlook.display_signal : null;
  const primary = isObj(payload.official_signal) ? payload.official_signal : null;

  let signal: Obj;
  let base: { id: string | null; atMs: number } | null;
  let kind: ResetKind;
  let extraWindow: unknown;
  let replacesOdds: boolean;

  if (primary) {
    if (typeof payload.mode === 'string' && payload.mode !== 'announced') return null;
    base = parseCommitment(primary, nowMs, true);
    if (!base) return null;

    const ownKind = readResetKind(primary.reset_type);
    if (ownKind === 'invalid') return null;

    let boundKind: ResetKind | 'absent' = 'absent';
    const displayMatches = base.id !== null
      && rawDisplay !== null
      && readId(rawDisplay.tweet_id) === base.id
      && (rawDisplay.at === undefined || parseIsoMs(rawDisplay.at) === base.atMs);
    if (displayMatches) {
      const displayKind = readResetKind(rawDisplay.reset_type);
      if (displayKind === 'invalid') return null;
      if (outlookUsable) {
        boundKind = displayKind;
        extraWindow = rawDisplay.window;
      } else if (displayKind === 'banked' && ownKind !== 'banked') {
        return null;
      }
    }

    if (ownKind !== 'absent' && boundKind !== 'absent' && ownKind !== boundKind) return null;
    signal = primary;
    kind = boundKind !== 'absent' ? boundKind : ownKind !== 'absent' ? ownKind : 'global';
    replacesOdds = true;
  } else {
    if (!freshOutlook || freshOutlook.mode !== 'announced' || !rawDisplay) return null;
    if (readResetKind(rawDisplay.reset_type) !== 'banked') return null;
    signal = rawDisplay;
    base = parseCommitment(signal, nowMs, false);
    if (!base) return null;
    kind = 'banked';
    replacesOdds = false;
  }

  if (replacesOdds && lastResetAtMs !== null && lastResetAtMs >= base.atMs) return null;
  if (isSupersededByOpportunity(freshOutlook, base.atMs, kind)) return null;

  const alert = inspectBoundAlert(payload.latest_alert, base.id, base.atMs);
  if (alert.suppressed) return null;

  const deadlineMs = readDeadline(signal.window, base.atMs) ?? alert.deadlineMs ?? readDeadline(extraWindow, base.atMs);
  return {
    announcement: { kind, deadlineMs, replacesOdds },
    key: `${kind}:${base.atMs}:${deadlineMs ?? 'none'}`,
  };
};

const parseForecast = (payload: unknown, nowMs: number): ParseResult => {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) return { ok: false, error: 'Forecast timestamp is invalid' };
  if (!isObj(payload)) return { ok: false, error: 'Forecast data is invalid' };

  const updatedAtMs = parseIsoMs(payload.updated_at);
  if (updatedAtMs === null) return { ok: false, error: 'Forecast data is invalid' };
  if (nowMs - updatedAtMs > MAX_STALE_MS) return { ok: false, error: 'Forecast data is stale' };
  if (updatedAtMs - nowMs > MAX_FUTURE_MS) return { ok: false, error: 'Forecast timestamp is invalid' };

  if (!isObj(payload.probabilities)) return { ok: false, error: 'Forecast data is invalid' };
  const p24 = readPct(payload.probabilities.rounded_24h);
  const p48 = readPct(payload.probabilities.rounded_48h);
  if (p24 === null || p48 === null || p48 < p24) return { ok: false, error: 'Forecast data is invalid' };

  let lastResetAtMs: number | null = null;
  if (payload.last_reset_at !== undefined && payload.last_reset_at !== null) {
    lastResetAtMs = parseIsoMs(payload.last_reset_at);
    if (lastResetAtMs === null || lastResetAtMs - nowMs > MAX_FUTURE_MS || lastResetAtMs - updatedAtMs > MAX_FUTURE_MS) {
      return { ok: false, error: 'Forecast data is invalid' };
    }
  }
  if (payload.official_signal !== undefined && payload.official_signal !== null && !isObj(payload.official_signal)) {
    return { ok: false, error: 'Forecast data is invalid' };
  }

  const resolved = resolveAnnouncement(payload, lastResetAtMs, nowMs);
  return {
    ok: true,
    observation: {
      snapshot: {
        updatedAtMs,
        p24,
        p48,
        announcement: resolved?.announcement ?? null,
      },
      lastResetAtMs,
      announcementKey: resolved?.key ?? null,
    },
  };
};

export function isValidSnapshot(value: unknown): value is ForecastSnapshot {
  if (!isObj(value)) return false;
  if (Object.keys(value).length !== 4) return false;
  if (!Object.hasOwn(value, 'updatedAtMs') || !Object.hasOwn(value, 'p24') || !Object.hasOwn(value, 'p48') || !Object.hasOwn(value, 'announcement')) {
    return false;
  }
  if (!isEpochMs(value.updatedAtMs)) return false;
  const p24 = readPct(value.p24);
  const p48 = readPct(value.p48);
  if (p24 === null || p48 === null || p48 < p24) return false;
  if (value.announcement === null) return true;
  if (!isObj(value.announcement) || Object.keys(value.announcement).length !== 3) return false;
  if (!Object.hasOwn(value.announcement, 'kind') || !Object.hasOwn(value.announcement, 'deadlineMs') || !Object.hasOwn(value.announcement, 'replacesOdds')) {
    return false;
  }
  const { kind, deadlineMs, replacesOdds } = value.announcement;
  if (kind !== 'global' && kind !== 'banked') return false;
  if (typeof replacesOdds !== 'boolean') return false;
  return deadlineMs === null || isEpochMs(deadlineMs);
}

export function forecastObservation(payload: unknown, nowMs: number): ForecastObservation | null {
  const parsed = parseForecast(payload, nowMs);
  return parsed.ok ? parsed.observation : null;
}

export function forecastSnapshot(payload: unknown, nowMs: number): ForecastSnapshot | null {
  const parsed = parseForecast(payload, nowMs);
  return parsed.ok ? parsed.observation.snapshot : null;
}

export type RenderFormatOptions = {
  timeZone?: string;
  locale?: string;
  hostTimeZone?: string;
};

export function renderSnapshot(
  snapshot: ForecastSnapshot | null,
  nowMs: number,
  stale: boolean,
  reason?: SnapshotReason,
  formatOptions?: RenderFormatOptions,
): QuotaProviderUsageData {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > MAX_EPOCH_MS) {
    return unavailable(reason);
  }
  if (snapshot === null || !isValidSnapshot(snapshot)) return unavailable(reason);
  if (snapshot.updatedAtMs - nowMs > MAX_FUTURE_MS) return unavailable(reason);
  const ageMs = nowMs - snapshot.updatedAtMs;
  if (ageMs >= MAX_CACHE_MS) return unavailable(reason);

  const isStale = stale || ageMs > MAX_STALE_MS;
  const windows: WindowMap = {};
  if (isStale) windows.Stale = row(formatAge(ageMs));

  const formatTime = (ms: number): string =>
    formatOptions?.timeZone
      ? formatTimestamp(ms, formatOptions)
      : formatUtc(ms);

  const { announcement, p24, p48, updatedAtMs } = snapshot;
  if (!announcement || !announcement.replacesOdds) {
    windows[isStale ? '24h forecast' : 'Next 24h'] = row(`${p24}% chance`);
    windows[isStale ? '48h forecast' : 'Next 48h'] = row(`${p48}% chance`);
  }
  if (announcement) {
    const label = announcement.kind === 'banked' ? 'Banked grant' : 'Global reset';
    if (announcement.deadlineMs !== null && nowMs > announcement.deadlineMs) {
      windows[label] = row('Awaiting confirmation');
    } else {
      windows[label] = row('Announced');
      if (announcement.deadlineMs !== null) windows['Expected by'] = row(formatTime(announcement.deadlineMs));
    }
  }
  windows['As of'] = row(formatTime(updatedAtMs));
  addReasonRow(windows, reason);
  windows['Source'] = row(SOURCE_HOST);

  return { ok: true, configured: true, usage: { windows } };
}

export function forecastUsage(payload: unknown, nowMs: number): QuotaProviderUsageData {
  const parsed = parseForecast(payload, nowMs);
  return parsed.ok ? renderSnapshot(parsed.observation.snapshot, nowMs, false) : fail(parsed.error);
}
