import type { ForecastSnapshot } from './forecast';

export const DEFAULT_THRESHOLD = 80;
export const MIN_THRESHOLD = 1;
export const MAX_THRESHOLD = 100;
export const HYSTERESIS_POINTS = 10;

export type AlertSettings = {
  enabled: boolean;
  threshold: number;
  notify48h: boolean;
  notify24h: boolean;
  notifyGlobalReset: boolean;
  notifyBankedGrant: boolean;
};

export const DEFAULT_ALERT_SETTINGS: Readonly<AlertSettings> = Object.freeze({
  enabled: true,
  threshold: DEFAULT_THRESHOLD,
  notify48h: true,
  notify24h: true,
  notifyGlobalReset: true,
  notifyBankedGrant: true,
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
};

export type TestNotifyResponse = {
  delivered: boolean;
  reason?: 'extension-disabled';
  error?: string;
  alertState: AlertStateSummary;
};

const SETTINGS_KEYS = [
  'enabled',
  'threshold',
  'notify48h',
  'notify24h',
  'notifyGlobalReset',
  'notifyBankedGrant',
] as const;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isValidThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD;
}

export function parseAlertSettings(raw: unknown): AlertSettings | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== SETTINGS_KEYS.length) return null;
  for (const key of SETTINGS_KEYS) {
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

export function sameAlertSettings(a: AlertSettings, b: AlertSettings): boolean {
  return (
    a.enabled === b.enabled
    && a.threshold === b.threshold
    && a.notify48h === b.notify48h
    && a.notify24h === b.notify24h
    && a.notifyGlobalReset === b.notifyGlobalReset
    && a.notifyBankedGrant === b.notifyBankedGrant
  );
}
