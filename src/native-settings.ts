import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AlertSettings } from './alerts-contract';
import { DEFAULT_TIME_ZONE, isValidTimeZone, normalizeTimeZoneInput } from './timezone';

export const NATIVE_SETTING_IDS = {
  enabled: 'alerts-enabled',
  threshold: 'alert-threshold',
  globalReset: 'alert-global-reset',
  bankedGrant: 'alert-banked-grant',
  timeZone: 'time-zone',
} as const;

export const NATIVE_THRESHOLD_OPTIONS = ['60', '70', '80', '90'] as const;
type NativeThresholdOption = (typeof NATIVE_THRESHOLD_OPTIONS)[number];

export type NativeQuickSettings = {
  enabled: boolean;
  threshold: number;
  notifyGlobalReset: boolean;
  notifyBankedGrant: boolean;
  timeZone: string;
};

export const DEFAULT_NATIVE_QUICK_SETTINGS: Readonly<NativeQuickSettings> = Object.freeze({
  enabled: true,
  threshold: 80,
  notifyGlobalReset: true,
  notifyBankedGrant: true,
  timeZone: DEFAULT_TIME_ZONE,
});

const MAX_BASELINE_BYTES = 2_048;
const BASELINE_FILE = 'native-settings-baseline.json';
const VALID_THRESHOLDS: ReadonlySet<string> = new Set<string>(NATIVE_THRESHOLD_OPTIONS);

function parseWireBoolean(value: unknown): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function parseWireThreshold(value: unknown): number | null {
  if (typeof value !== 'string' || !VALID_THRESHOLDS.has(value)) return null;
  return Number(value as NativeThresholdOption);
}

export function parseNativeQuickSettings(raw: Record<string, string>): Partial<NativeQuickSettings> {
  const parsed: Partial<NativeQuickSettings> = {};
  const enabled = parseWireBoolean(raw[NATIVE_SETTING_IDS.enabled]);
  if (enabled !== null) parsed.enabled = enabled;

  const threshold = parseWireThreshold(raw[NATIVE_SETTING_IDS.threshold]);
  if (threshold !== null) parsed.threshold = threshold;

  const globalReset = parseWireBoolean(raw[NATIVE_SETTING_IDS.globalReset]);
  if (globalReset !== null) parsed.notifyGlobalReset = globalReset;

  const bankedGrant = parseWireBoolean(raw[NATIVE_SETTING_IDS.bankedGrant]);
  if (bankedGrant !== null) parsed.notifyBankedGrant = bankedGrant;

  const timeZone = normalizeTimeZoneInput(raw[NATIVE_SETTING_IDS.timeZone]);
  if (timeZone !== null) parsed.timeZone = timeZone;

  return parsed;
}

function sameBaseline(a: NativeQuickSettings | null, b: NativeQuickSettings): boolean {
  return (
    a !== null
    && a.enabled === b.enabled
    && a.threshold === b.threshold
    && a.notifyGlobalReset === b.notifyGlobalReset
    && a.notifyBankedGrant === b.notifyBankedGrant
    && a.timeZone === b.timeZone
  );
}

export function reconcileNativeSettings(
  current: AlertSettings,
  previousBaseline: NativeQuickSettings | null,
  rawNative: Record<string, string>,
): { nextSettings: AlertSettings; nextBaseline: NativeQuickSettings; changed: boolean } {
  const parsed = parseNativeQuickSettings(rawNative);
  const reference: NativeQuickSettings = previousBaseline ?? { ...DEFAULT_NATIVE_QUICK_SETTINGS };

  const nextBaseline: NativeQuickSettings = {
    enabled: parsed.enabled ?? reference.enabled,
    threshold: parsed.threshold ?? reference.threshold,
    notifyGlobalReset: parsed.notifyGlobalReset ?? reference.notifyGlobalReset,
    notifyBankedGrant: parsed.notifyBankedGrant ?? reference.notifyBankedGrant,
    timeZone: parsed.timeZone ?? reference.timeZone,
  };

  const nextSettings: AlertSettings = { ...current };
  let changed = false;

  if (parsed.enabled !== undefined && parsed.enabled !== reference.enabled && nextSettings.enabled !== parsed.enabled) {
    nextSettings.enabled = parsed.enabled;
    changed = true;
  }
  if (
    parsed.threshold !== undefined
    && parsed.threshold !== reference.threshold
    && nextSettings.threshold !== parsed.threshold
  ) {
    nextSettings.threshold = parsed.threshold;
    changed = true;
  }
  if (
    parsed.notifyGlobalReset !== undefined
    && parsed.notifyGlobalReset !== reference.notifyGlobalReset
    && nextSettings.notifyGlobalReset !== parsed.notifyGlobalReset
  ) {
    nextSettings.notifyGlobalReset = parsed.notifyGlobalReset;
    changed = true;
  }
  if (
    parsed.notifyBankedGrant !== undefined
    && parsed.notifyBankedGrant !== reference.notifyBankedGrant
    && nextSettings.notifyBankedGrant !== parsed.notifyBankedGrant
  ) {
    nextSettings.notifyBankedGrant = parsed.notifyBankedGrant;
    changed = true;
  }
  if (
    parsed.timeZone !== undefined
    && parsed.timeZone !== reference.timeZone
    && nextSettings.timeZone !== parsed.timeZone
  ) {
    nextSettings.timeZone = parsed.timeZone;
    changed = true;
  }

  return { nextSettings, nextBaseline, changed };
}

function parseBaselineJson(raw: unknown): NativeQuickSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.enabled !== 'boolean'
    || typeof obj.threshold !== 'number'
    || !VALID_THRESHOLDS.has(String(obj.threshold))
    || typeof obj.notifyGlobalReset !== 'boolean'
    || typeof obj.notifyBankedGrant !== 'boolean'
  ) {
    return null;
  }
  const timeZone = Object.hasOwn(obj, 'timeZone')
    ? (isValidTimeZone(obj.timeZone) ? obj.timeZone : null)
    : DEFAULT_TIME_ZONE;
  if (timeZone === null) return null;
  return {
    enabled: obj.enabled,
    threshold: obj.threshold,
    notifyGlobalReset: obj.notifyGlobalReset,
    notifyBankedGrant: obj.notifyBankedGrant,
    timeZone,
  };
}

export function createNativeSettingsBaselineStore(dataDir: string) {
  const file = join(dataDir, BASELINE_FILE);
  let baseline: NativeQuickSettings | null = null;
  let storageHealthy = true;
  let loadError = false;

  try {
    if (statSync(file).size <= MAX_BASELINE_BYTES) {
      const parsed = parseBaselineJson(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed === null) {
        storageHealthy = false;
        loadError = true;
      } else {
        baseline = parsed;
      }
    } else {
      storageHealthy = false;
      loadError = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      storageHealthy = false;
      loadError = true;
    }
  }

  const save = (next: NativeQuickSettings): boolean => {
    if (sameBaseline(baseline, next) && storageHealthy && !loadError) return true;
    const temporary = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      created = true;
      renameSync(temporary, file);
      baseline = { ...next };
      storageHealthy = true;
      loadError = false;
      return true;
    } catch {
      storageHealthy = false;
      return false;
    } finally {
      if (created) {
        try { unlinkSync(temporary); } catch { /* Already renamed. */ }
      }
    }
  };

  return {
    get: (): NativeQuickSettings | null => (baseline ? { ...baseline } : null),
    isStorageHealthy: (): boolean => storageHealthy,
    hasLoadError: (): boolean => loadError,
    save,
  };
}
