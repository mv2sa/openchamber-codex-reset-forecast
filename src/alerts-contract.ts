import { isOpenChamberLocale } from '@openchamber/sdk';
import { isValidSnapshot, type ForecastSnapshot } from './forecast';
import {
  DEFAULT_TIME_ZONE,
  isValidTimeZone,
  isWellFormedHostTimeZone,
  isWellFormedTimeZone,
} from './timezone';

export const DEFAULT_THRESHOLD = 80;
export const MIN_THRESHOLD = 1;
export const MAX_THRESHOLD = 100;
export const HYSTERESIS_POINTS = 10;
export const FORECAST_UPDATED_TOPIC = 'forecast-updated';

const MAX_EPOCH_MS = 8_640_000_000_000_000;

export type AlertSettings = {
  enabled: boolean;
  threshold: number;
  notify48h: boolean;
  notify24h: boolean;
  notifyGlobalReset: boolean;
  notifyBankedGrant: boolean;
  timeZone: string;
};

export const DEFAULT_ALERT_SETTINGS: Readonly<AlertSettings> = Object.freeze({
  enabled: true,
  threshold: DEFAULT_THRESHOLD,
  notify48h: true,
  notify24h: true,
  notifyGlobalReset: true,
  notifyBankedGrant: true,
  timeZone: DEFAULT_TIME_ZONE,
});

export type AlertDeliveryStatus = 'delivered' | 'muted' | 'error' | null;

export type AlertStateSummary = {
  latched48h: boolean;
  latched24h: boolean;
  lastNotifiedAtMs: number | null;
  lastDeliveryStatus: AlertDeliveryStatus;
};

export type ForecastStateView = {
  snapshot: ForecastSnapshot | null;
  stale: boolean;
  expired: boolean;
  ageMs: number | null;
  reason: 'retry-unknown' | 'storage' | null;
  nowMs: number;
};

export type ServiceStateResponse = {
  forecast: ForecastStateView;
  settings: AlertSettings;
  alertState: AlertStateSummary;
  locale?: string;
  hostTimeZone?: string;
  revision?: number;
  generation?: string;
};

export type TestNotifyResponse = {
  delivered: boolean;
  reason?: 'extension-disabled';
  error?: string;
  alertState: AlertStateSummary;
  revision?: number;
  generation?: string;
};

const REQUIRED_SETTINGS_KEYS = [
  'enabled',
  'threshold',
  'notify48h',
  'notify24h',
  'notifyGlobalReset',
  'notifyBankedGrant',
] as const;

const ALLOWED_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  ...REQUIRED_SETTINGS_KEYS,
  'timeZone',
]);

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEpochMs = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;
const isRevision = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isGeneration = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 64;
const isNonNegFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isDeliveryStatus = (v: unknown): v is AlertDeliveryStatus =>
  v === null || v === 'delivered' || v === 'muted' || v === 'error';
const isReason = (v: unknown): v is ForecastStateView['reason'] =>
  v === null || v === 'retry-unknown' || v === 'storage';

function parseAlertStateSummary(raw: unknown): AlertStateSummary | null {
  if (!isObj(raw)) return null;
  if (
    typeof raw.latched48h !== 'boolean'
    || typeof raw.latched24h !== 'boolean'
    || (raw.lastNotifiedAtMs !== null && !isEpochMs(raw.lastNotifiedAtMs))
    || !isDeliveryStatus(raw.lastDeliveryStatus)
  ) {
    return null;
  }
  return {
    latched48h: raw.latched48h,
    latched24h: raw.latched24h,
    lastNotifiedAtMs: raw.lastNotifiedAtMs,
    lastDeliveryStatus: raw.lastDeliveryStatus,
  };
}

export function isValidThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD;
}

type ParseSettingsMode = 'strict' | 'persisted' | 'wire';

function parseAlertSettingsWithMode(raw: unknown, mode: ParseSettingsMode): AlertSettings | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.some((key) => !ALLOWED_SETTINGS_KEYS.has(key))) return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key)) return null;
  }
  if (
    typeof raw.enabled !== 'boolean'
    || !isValidThreshold(raw.threshold)
    || typeof raw.notify48h !== 'boolean'
    || typeof raw.notify24h !== 'boolean'
    || typeof raw.notifyGlobalReset !== 'boolean'
    || typeof raw.notifyBankedGrant !== 'boolean'
  ) {
    return null;
  }
  const hasTimeZone = Object.hasOwn(raw, 'timeZone');
  let timeZone: string = DEFAULT_TIME_ZONE;
  if (hasTimeZone) {
    if (mode === 'strict') {
      if (!isValidTimeZone(raw.timeZone)) return null;
      timeZone = raw.timeZone;
    } else if (mode === 'wire') {
      if (!isWellFormedTimeZone(raw.timeZone)) return null;
      timeZone = raw.timeZone;
    } else {
      // Persisted recovery: preserve opt-out and alert toggles if a previously saved
      // well-formed IANA zone is not supported by the current runtime's ICU tzdata.
      if (!isWellFormedTimeZone(raw.timeZone)) return null;
      timeZone = isValidTimeZone(raw.timeZone) ? raw.timeZone : DEFAULT_TIME_ZONE;
    }
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant,
    timeZone,
  };
}

export type AlertSettingsUpdate = Omit<AlertSettings, 'timeZone'> & {
  timeZone?: string;
};

export type PersistedCoreAlertSettings = Omit<AlertSettings, 'timeZone'>;

export type PersistedDisplaySettings = {
  timeZone: string;
};

export function parseCoreAlertSettings(raw: unknown): PersistedCoreAlertSettings | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== REQUIRED_SETTINGS_KEYS.length) return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key)) return null;
  }
  if (
    typeof raw.enabled !== 'boolean'
    || !isValidThreshold(raw.threshold)
    || typeof raw.notify48h !== 'boolean'
    || typeof raw.notify24h !== 'boolean'
    || typeof raw.notifyGlobalReset !== 'boolean'
    || typeof raw.notifyBankedGrant !== 'boolean'
  ) {
    return null;
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant,
  };
}

export function parsePersistedDisplaySettings(raw: unknown): PersistedDisplaySettings | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !Object.hasOwn(raw, 'timeZone')) return null;
  if (!isWellFormedTimeZone(raw.timeZone)) return null;
  // Recover gracefully to auto if a previously saved IANA zone is unsupported by the current runtime.
  return { timeZone: isValidTimeZone(raw.timeZone) ? raw.timeZone : DEFAULT_TIME_ZONE };
}

export function parseSettingsUpdate(raw: unknown): AlertSettingsUpdate | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.some((key) => !ALLOWED_SETTINGS_KEYS.has(key))) return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key)) return null;
  }
  if (
    typeof raw.enabled !== 'boolean'
    || !isValidThreshold(raw.threshold)
    || typeof raw.notify48h !== 'boolean'
    || typeof raw.notify24h !== 'boolean'
    || typeof raw.notifyGlobalReset !== 'boolean'
    || typeof raw.notifyBankedGrant !== 'boolean'
  ) {
    return null;
  }
  if (Object.hasOwn(raw, 'timeZone')) {
    if (!isValidTimeZone(raw.timeZone)) return null;
    return {
      enabled: raw.enabled,
      threshold: raw.threshold,
      notify48h: raw.notify48h,
      notify24h: raw.notify24h,
      notifyGlobalReset: raw.notifyGlobalReset,
      notifyBankedGrant: raw.notifyBankedGrant,
      timeZone: raw.timeZone,
    };
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant,
  };
}

export function parseAlertSettings(raw: unknown): AlertSettings | null {
  return parseAlertSettingsWithMode(raw, 'strict');
}

export function parsePersistedAlertSettings(raw: unknown): AlertSettings | null {
  return parseAlertSettingsWithMode(raw, 'persisted');
}

export function parseWireAlertSettings(raw: unknown): AlertSettings | null {
  return parseAlertSettingsWithMode(raw, 'wire');
}

export function parseServiceStateResponse(raw: unknown): ServiceStateResponse | null {
  if (!isObj(raw)) return null;
  const settings = parseWireAlertSettings(raw.settings);
  if (!settings) return null;

  if (!isObj(raw.forecast)) return null;
  const f = raw.forecast;
  const snapshot = f.snapshot === null ? null : isValidSnapshot(f.snapshot) ? f.snapshot : undefined;
  if (
    snapshot === undefined
    || typeof f.stale !== 'boolean'
    || typeof f.expired !== 'boolean'
    || (f.ageMs !== null && !isNonNegFinite(f.ageMs))
    || !isReason(f.reason)
    || !isEpochMs(f.nowMs)
  ) {
    return null;
  }

  const alertState = parseAlertStateSummary(raw.alertState);
  if (!alertState) return null;

  if (raw.revision !== undefined && !isRevision(raw.revision)) return null;
  if (raw.generation !== undefined && !isGeneration(raw.generation)) return null;
  const locale = typeof raw.locale === 'string' && isOpenChamberLocale(raw.locale) ? raw.locale : undefined;
  const hostTimeZone = isWellFormedHostTimeZone(raw.hostTimeZone) ? raw.hostTimeZone : undefined;

  return {
    forecast: {
      snapshot,
      stale: f.stale,
      expired: f.expired,
      ageMs: f.ageMs,
      reason: f.reason,
      nowMs: f.nowMs,
    },
    settings,
    alertState,
    ...(locale ? { locale } : {}),
    ...(hostTimeZone ? { hostTimeZone } : {}),
    ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
    ...(raw.generation !== undefined ? { generation: raw.generation } : {}),
  };
}

export function parseTestNotifyResponse(raw: unknown): TestNotifyResponse | null {
  if (!isObj(raw)) return null;
  if (typeof raw.delivered !== 'boolean') return null;
  const alertState = parseAlertStateSummary(raw.alertState);
  if (!alertState) return null;
  if (raw.reason !== undefined && raw.reason !== 'extension-disabled') return null;
  if (raw.error !== undefined && typeof raw.error !== 'string') return null;
  if (raw.revision !== undefined && !isRevision(raw.revision)) return null;
  if (raw.generation !== undefined && !isGeneration(raw.generation)) return null;
  return {
    delivered: raw.delivered,
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    ...(raw.error !== undefined ? { error: raw.error } : {}),
    alertState,
    ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
    ...(raw.generation !== undefined ? { generation: raw.generation } : {}),
  };
}

export function sameAlertSettings(a: AlertSettings, b: AlertSettings): boolean {
  return (
    a.enabled === b.enabled
    && a.threshold === b.threshold
    && a.notify48h === b.notify48h
    && a.notify24h === b.notify24h
    && a.notifyGlobalReset === b.notifyGlobalReset
    && a.notifyBankedGrant === b.notifyBankedGrant
    && a.timeZone === b.timeZone
  );
}
