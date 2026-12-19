import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { GuestNotifyRequest, GuestNotifyResult } from '@openchamber/sdk';
import {
  DEFAULT_ALERT_SETTINGS,
  HYSTERESIS_POINTS,
  parseCoreAlertSettings,
  parsePersistedAlertSettings,
  parsePersistedDisplaySettings,
  parseSettingsUpdate,
  type AlertDeliveryStatus,
  type AlertSettings,
  type AlertSettingsUpdate,
  type AlertStateSummary,
  type PersistedCoreAlertSettings,
  type PersistedDisplaySettings,
  type TestNotifyResponse,
} from './alerts-contract';
import type { ForecastObservation, ForecastSnapshot } from './forecast';
import { DEFAULT_TIME_ZONE, formatTimestamp } from './timezone';

const MAX_STORE_BYTES = 4_096;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_KEY_LENGTH = 80;

export const TAG_RESET_IMMINENT = 'reset-imminent';
export const TAG_BANKED_GRANT = 'banked-grant';
export const TAG_TEST = 'test';

export type AlertState = {
  lastResetAtMs: number | null;
  latched48h: boolean;
  latched24h: boolean;
  notifiedGlobalKey: string | null;
  notifiedBankedKey: string | null;
  lastNotifiedAtMs: number | null;
  lastDeliveryStatus: AlertDeliveryStatus;
};

export const EMPTY_ALERT_STATE: Readonly<AlertState> = Object.freeze({
  lastResetAtMs: null,
  latched48h: false,
  latched24h: false,
  notifiedGlobalKey: null,
  notifiedBankedKey: null,
  lastNotifiedAtMs: null,
  lastDeliveryStatus: null,
});

export type PlannedNotification = {
  kind: 'global' | '24h' | '48h' | 'banked';
  request: GuestNotifyRequest;
  onDelivered: (state: AlertState) => AlertState;
};

export type NotificationPlan = {
  nextState: AlertState;
  notifications: PlannedNotification[];
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEpochMs = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;
const isNullableEpochMs = (v: unknown): v is number | null => v === null || isEpochMs(v);
const isNullableKey = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && v.length > 0 && v.length <= MAX_KEY_LENGTH);
const isDeliveryStatus = (v: unknown): v is AlertDeliveryStatus =>
  v === null || v === 'delivered' || v === 'muted' || v === 'error';

const STATE_KEYS = [
  'lastResetAtMs',
  'latched48h',
  'latched24h',
  'notifiedGlobalKey',
  'notifiedBankedKey',
  'lastNotifiedAtMs',
  'lastDeliveryStatus',
] as const;

export function parseAlertState(raw: unknown): AlertState | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== STATE_KEYS.length) return null;
  for (const key of STATE_KEYS) {
    if (!Object.hasOwn(raw, key)) return null;
  }
  if (
    !isNullableEpochMs(raw.lastResetAtMs)
    || typeof raw.latched48h !== 'boolean'
    || typeof raw.latched24h !== 'boolean'
    || !isNullableKey(raw.notifiedGlobalKey)
    || !isNullableKey(raw.notifiedBankedKey)
    || !isNullableEpochMs(raw.lastNotifiedAtMs)
    || !isDeliveryStatus(raw.lastDeliveryStatus)
  ) {
    return null;
  }
  return {
    lastResetAtMs: raw.lastResetAtMs,
    latched48h: raw.latched48h,
    latched24h: raw.latched24h,
    notifiedGlobalKey: raw.notifiedGlobalKey,
    notifiedBankedKey: raw.notifiedBankedKey,
    lastNotifiedAtMs: raw.lastNotifiedAtMs,
    lastDeliveryStatus: raw.lastDeliveryStatus,
  };
}

export function summarizeAlertState(state: AlertState): AlertStateSummary {
  return {
    latched48h: state.latched48h,
    latched24h: state.latched24h,
    lastNotifiedAtMs: state.lastNotifiedAtMs,
    lastDeliveryStatus: state.lastDeliveryStatus,
  };
}

export function reconcileStateForSettingsChange(
  state: AlertState,
  nextSettings: AlertSettings,
  snapshot: ForecastSnapshot | null,
): AlertState {
  const next = { ...state };
  if (!snapshot || snapshot.p48 < nextSettings.threshold) {
    next.latched48h = false;
  }
  if (!snapshot || snapshot.p24 < nextSettings.threshold) {
    next.latched24h = false;
  }
  return next;
}

export function planNotifications(
  observation: ForecastObservation,
  settings: AlertSettings,
  state: AlertState,
  nowMs: number,
  locale?: string,
): NotificationPlan {
  const { snapshot, lastResetAtMs, announcementKey } = observation;
  let next: AlertState = { ...state };

  // Reset-cycle unlock: a confirmed reset advances last_reset_at and starts a new cycle.
  if (lastResetAtMs !== null) {
    if (next.lastResetAtMs !== null && lastResetAtMs > next.lastResetAtMs) {
      next = {
        ...next,
        lastResetAtMs,
        latched48h: false,
        latched24h: false,
        notifiedGlobalKey: null,
      };
    } else if (next.lastResetAtMs === null) {
      next = { ...next, lastResetAtMs };
    }
  }

  // Hysteresis re-arm prevents flapping alerts when odds hover around the threshold.
  // Re-arms once odds drop at least HYSTERESIS_POINTS below threshold (clamped at 0%, so thresholds <= 10 re-arm at 0%).
  const rearmFloor = Math.max(0, settings.threshold - HYSTERESIS_POINTS);
  if (next.latched48h && snapshot.p48 <= rearmFloor) {
    next.latched48h = false;
  }
  if (next.latched24h && snapshot.p24 <= rearmFloor) {
    next.latched24h = false;
  }

  if (!settings.enabled) {
    return { nextState: next, notifications: [] };
  }

  const notifications: PlannedNotification[] = [];
  const formatTime = (ms: number): string => formatTimestamp(ms, { timeZone: settings.timeZone, locale });
  const asOf = formatTime(snapshot.updatedAtMs);
  const announcement = snapshot.announcement;
  const activeAnnouncement = announcement !== null && (announcement.deadlineMs === null || nowMs <= announcement.deadlineMs);

  // 1. Global reset announcement (replaces odds alerts on the shared reset-imminent tag).
  if (activeAnnouncement && announcement.kind === 'global') {
    const key = announcementKey ?? `global:${announcement.deadlineMs ?? 'none'}`;
    if (settings.notifyGlobalReset && next.notifiedGlobalKey !== key) {
      const body = announcement.deadlineMs !== null
        ? `Expected by ${formatTime(announcement.deadlineMs)} · As of ${asOf} · codex-reset.com`
        : `As of ${asOf} · codex-reset.com`;
      notifications.push({
        kind: 'global',
        request: {
          title: 'Global reset announced',
          body,
          tag: TAG_RESET_IMMINENT,
        },
        onDelivered: (current) => ({
          ...current,
          notifiedGlobalKey: key,
          latched48h: true,
          latched24h: true,
        }),
      });
    }
  } else if (!announcement || !announcement.replacesOdds) {
    // 2. Probability thresholds (24h escalates over 48h; simultaneous crossing emits only 24h).
    if (settings.notify24h && !next.latched24h && snapshot.p24 >= settings.threshold) {
      notifications.push({
        kind: '24h',
        request: {
          title: `Reset likely within 24h (${snapshot.p24}%)`,
          body: `Next 24h: ${snapshot.p24}% · Next 48h: ${snapshot.p48}% · As of ${asOf} · codex-reset.com`,
          tag: TAG_RESET_IMMINENT,
        },
        onDelivered: (current) => ({
          ...current,
          latched24h: true,
          latched48h: true,
        }),
      });
    } else if (settings.notify48h && !next.latched48h && snapshot.p48 >= settings.threshold) {
      notifications.push({
        kind: '48h',
        request: {
          title: `Reset likely within 48h (${snapshot.p48}%)`,
          body: `Next 48h: ${snapshot.p48}% · Next 24h: ${snapshot.p24}% · As of ${asOf} · codex-reset.com`,
          tag: TAG_RESET_IMMINENT,
        },
        onDelivered: (current) => ({
          ...current,
          latched48h: true,
        }),
      });
    }
  }

  // 3. Banked reset grant announcement (independent supplemental event on its own tag).
  if (activeAnnouncement && announcement.kind === 'banked') {
    const key = announcementKey ?? `banked:${announcement.deadlineMs ?? 'none'}`;
    if (settings.notifyBankedGrant && next.notifiedBankedKey !== key) {
      const body = announcement.deadlineMs !== null
        ? `Expected by ${formatTime(announcement.deadlineMs)} · Eligibility varies by account · codex-reset.com`
        : 'Eligibility varies by account · codex-reset.com';
      notifications.push({
        kind: 'banked',
        request: {
          title: 'Banked reset grant announced',
          body,
          tag: TAG_BANKED_GRANT,
        },
        onDelivered: (current) => ({
          ...current,
          notifiedBankedKey: key,
        }),
      });
    }
  }

  return { nextState: next, notifications };
}

function isPlannedNotificationStillEligible(
  item: PlannedNotification,
  settings: AlertSettings,
  snapshot: ForecastSnapshot,
): boolean {
  if (!settings.enabled) return false;
  switch (item.kind) {
    case 'global': return settings.notifyGlobalReset;
    case 'banked': return settings.notifyBankedGrant;
    case '24h': return settings.notify24h && snapshot.p24 >= settings.threshold;
    case '48h': return settings.notify48h && snapshot.p48 >= settings.threshold;
  }
}

type ReadStoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; value: T };

function readJsonFile<T>(file: string, parse: (raw: unknown) => T | null, fallback: T): ReadStoreResult<T> {
  let size: number;
  try {
    size = statSync(file).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, value: { ...fallback } };
    }
    return { ok: false, value: { ...fallback } };
  }

  if (size > MAX_STORE_BYTES) {
    try { unlinkSync(file); } catch { /* Best-effort cleanup of oversized file. */ }
    return { ok: true, value: { ...fallback } };
  }

  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, value: { ...fallback } };
    }
    return { ok: false, value: { ...fallback } };
  }

  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    try { unlinkSync(file); } catch { /* Best-effort cleanup of malformed JSON. */ }
    return { ok: true, value: { ...fallback } };
  }

  const parsed = parse(json);
  if (parsed !== null) {
    return { ok: true, value: parsed };
  }
  try { unlinkSync(file); } catch { /* Best-effort cleanup of schema-invalid file. */ }
  return { ok: true, value: { ...fallback } };
}

function writeJsonFileAtomic(file: string, value: unknown): void {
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
}

export type NotifySender = (request: GuestNotifyRequest) => Promise<GuestNotifyResult>;

export function createAlertStore({
  dataDir,
  notify,
  now = Date.now,
  getLocale,
}: {
  dataDir: string;
  notify: NotifySender;
  now?: () => number;
  getLocale?: () => string;
}) {
  if (!isAbsolute(dataDir) || !statSync(dataDir).isDirectory()) {
    throw new Error('Service storage unavailable');
  }
  const settingsFile = join(dataDir, 'alert-settings.json');
  const displayFile = join(dataDir, 'display-settings.json');
  const stateFile = join(dataDir, 'alert-state.json');

  const coreFallback: PersistedCoreAlertSettings = {
    enabled: DEFAULT_ALERT_SETTINGS.enabled,
    threshold: DEFAULT_ALERT_SETTINGS.threshold,
    notify48h: DEFAULT_ALERT_SETTINGS.notify48h,
    notify24h: DEFAULT_ALERT_SETTINGS.notify24h,
    notifyGlobalReset: DEFAULT_ALERT_SETTINGS.notifyGlobalReset,
    notifyBankedGrant: DEFAULT_ALERT_SETTINGS.notifyBankedGrant,
  };
  const displayFallback: PersistedDisplaySettings = { timeZone: DEFAULT_TIME_ZONE };

  const toCoreSettings = (value: AlertSettings): PersistedCoreAlertSettings => ({
    enabled: value.enabled,
    threshold: value.threshold,
    notify48h: value.notify48h,
    notify24h: value.notify24h,
    notifyGlobalReset: value.notifyGlobalReset,
    notifyBankedGrant: value.notifyBankedGrant,
  });

  // Read alert-settings.json (strict 6-key format, also accepting a 7-key file if present)
  // and display-settings.json (keeps alert-settings.json 100% rollback-compatible with v0.3.1).
  const readCombinedSettings = (): {
    settingsOk: boolean;
    displayOk: boolean;
    value: AlertSettings;
  } => {
    const coreRead = readJsonFile(settingsFile, parsePersistedAlertSettings, { ...DEFAULT_ALERT_SETTINGS });
    const displayRead = readJsonFile(displayFile, parsePersistedDisplaySettings, { ...displayFallback });
    const hasDisplayFile = (() => {
      try { statSync(displayFile); return true; } catch { return false; }
    })();
    const timeZone = hasDisplayFile && displayRead.ok ? displayRead.value.timeZone : coreRead.value.timeZone;
    return {
      settingsOk: coreRead.ok,
      displayOk: displayRead.ok,
      value: {
        ...coreFallback,
        enabled: coreRead.value.enabled,
        threshold: coreRead.value.threshold,
        notify48h: coreRead.value.notify48h,
        notify24h: coreRead.value.notify24h,
        notifyGlobalReset: coreRead.value.notifyGlobalReset,
        notifyBankedGrant: coreRead.value.notifyBankedGrant,
        timeZone,
      },
    };
  };

  const initialCombined = readCombinedSettings();
  const initialState = readJsonFile(stateFile, parseAlertState, { ...EMPTY_ALERT_STATE });
  let settings: AlertSettings = initialCombined.value;
  let state: AlertState = initialState.value;
  let settingsUnreadable = !initialCombined.settingsOk;
  let displayUnreadable = !initialCombined.displayOk;
  let stateUnreadable = !initialState.ok;
  let settingsWriteFailed = false;
  let displayWriteFailed = false;
  let stateDirty = false;
  let settingsRevision = 0;
  let queue: Promise<void> = Promise.resolve();

  const saveStateSafe = (next: AlertState): boolean => {
    const changed = JSON.stringify(next) !== JSON.stringify(state);
    state = next;
    if (changed) stateDirty = true;
    if (!stateDirty) return true;
    try {
      writeJsonFileAtomic(stateFile, state);
      stateDirty = false;
      stateUnreadable = false;
      return true;
    } catch {
      /* Retain stateDirty so future ticks retry persistence and fail closed until durable. */
      return false;
    }
  };

  const tryRecoverStorage = (): boolean => {
    if (settingsUnreadable) {
      const retry = readJsonFile(settingsFile, parsePersistedAlertSettings, { ...DEFAULT_ALERT_SETTINGS });
      if (retry.ok) {
        settings = {
          ...toCoreSettings(retry.value),
          timeZone: displayUnreadable ? retry.value.timeZone : settings.timeZone,
        };
        settingsUnreadable = false;
      }
    }
    if (displayUnreadable) {
      const retry = readJsonFile(displayFile, parsePersistedDisplaySettings, { ...displayFallback });
      if (retry.ok) {
        settings = { ...settings, timeZone: retry.value.timeZone };
        displayUnreadable = false;
      }
    }
    if (stateUnreadable) {
      const retry = readJsonFile(stateFile, parseAlertState, { ...EMPTY_ALERT_STATE });
      if (retry.ok) {
        state = retry.value;
        stateUnreadable = false;
      }
    }
    if (settingsUnreadable || displayUnreadable || stateUnreadable) return false;
    if (settingsWriteFailed) {
      try {
        writeJsonFileAtomic(settingsFile, toCoreSettings(settings));
        settingsWriteFailed = false;
      } catch {
        return false;
      }
    }
    if (displayWriteFailed) {
      try {
        writeJsonFileAtomic(displayFile, { timeZone: settings.timeZone });
        displayWriteFailed = false;
      } catch {
        return false;
      }
    }
    if (stateDirty) return saveStateSafe(state);
    return true;
  };

  const evaluate = (observation: ForecastObservation, atMs: number = now()): Promise<void> => {
    const run = queue.catch(() => undefined).then(async () => {
      // Fail closed on transient storage or pending state-write failures so we never
      // override an opt-out or send duplicate alerts without a durable latch.
      if (!tryRecoverStorage()) return;
      const planRevision = settingsRevision;
      const plan = planNotifications(observation, settings, state, atMs, getLocale?.());
      if (!saveStateSafe(plan.nextState)) return;
      for (const item of plan.notifications) {
        if (stateDirty) break;
        if (settingsRevision !== planRevision && !isPlannedNotificationStillEligible(item, settings, observation.snapshot)) {
          continue;
        }
        const dispatchThreshold = settings.threshold;
        try {
          const result = await notify(item.request);
          if (result.delivered) {
            let nextDelivered: AlertState = {
              ...item.onDelivered(state),
              lastNotifiedAtMs: atMs,
              lastDeliveryStatus: 'delivered',
            };
            if (settings.threshold !== dispatchThreshold) {
              nextDelivered = reconcileStateForSettingsChange(nextDelivered, settings, observation.snapshot);
            }
            if (!saveStateSafe(nextDelivered)) break;
          } else {
            if (!saveStateSafe({
              ...state,
              lastDeliveryStatus: 'muted',
            })) break;
          }
        } catch {
          if (!saveStateSafe({
            ...state,
            lastDeliveryStatus: 'error',
          })) break;
        }
      }
    });
    queue = run;
    return run;
  };

  const updateSettings = (next: AlertSettingsUpdate, currentSnapshot: ForecastSnapshot | null): AlertSettings => {
    const parsed = parseSettingsUpdate(next);
    if (!parsed) throw new Error('Invalid alert settings');
    const validated: AlertSettings = {
      ...parsed,
      // Preserve saved timeZone when a legacy 6-field PUT /settings omits it.
      timeZone: parsed.timeZone ?? settings.timeZone,
    };
    const core = parseCoreAlertSettings(toCoreSettings(validated));
    if (!core) throw new Error('Invalid alert settings');
    const thresholdChanged = validated.threshold !== settings.threshold;
    if (parsed.timeZone !== undefined || validated.timeZone !== DEFAULT_TIME_ZONE) {
      try {
        writeJsonFileAtomic(displayFile, { timeZone: validated.timeZone });
      } catch (error) {
        displayWriteFailed = true;
        throw error;
      }
      displayWriteFailed = false;
    }
    try {
      writeJsonFileAtomic(settingsFile, core);
    } catch (error) {
      settingsWriteFailed = true;
      throw error;
    }
    settingsWriteFailed = false;
    settings = validated;
    settingsUnreadable = false;
    displayUnreadable = false;
    settingsRevision += 1;
    if (thresholdChanged && !stateUnreadable) {
      const reconciled = reconcileStateForSettingsChange(state, validated, currentSnapshot);
      saveStateSafe(reconciled);
    }
    return { ...settings };
  };

  const sendTestNotification = async (): Promise<TestNotifyResponse> => {
    if (!tryRecoverStorage()) {
      return {
        delivered: false,
        error: 'Alert storage is currently unavailable.',
        alertState: summarizeAlertState(state),
      };
    }
    const atMs = now();
    try {
      const result = await notify({
        title: 'Test notification',
        body: `Codex reset forecast alerts are active (threshold: ${settings.threshold}%). Tap to open the Forecast page on OpenChamber 2.11.1+. Data: codex-reset.com`,
        tag: TAG_TEST,
        showWhenFocused: true,
      });
      if (result.delivered) {
        saveStateSafe({
          ...state,
          lastNotifiedAtMs: atMs,
          lastDeliveryStatus: 'delivered',
        });
        return { delivered: true, alertState: summarizeAlertState(state) };
      }
      saveStateSafe({
        ...state,
        lastDeliveryStatus: 'muted',
      });
      return {
        delivered: false,
        reason: result.reason,
        alertState: summarizeAlertState(state),
      };
    } catch (error) {
      saveStateSafe({
        ...state,
        lastDeliveryStatus: 'error',
      });
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : null;
      const message = code === 'NOT_GRANTED'
        ? 'Notification permission is not approved yet. Review the extension in Settings → Extensions.'
        : code === 'TOO_MANY_NOTIFICATIONS'
          ? 'Rate limit reached (max 5 notifications per minute). Try again shortly.'
          : 'Could not send test notification through OpenChamber.';
      return {
        delivered: false,
        error: message,
        alertState: summarizeAlertState(state),
      };
    }
  };

  return {
    getSettings: (): AlertSettings => {
      tryRecoverStorage();
      return { ...settings };
    },
    isStorageHealthy: (): boolean => tryRecoverStorage(),
    getState: (): AlertState => {
      tryRecoverStorage();
      return { ...state };
    },
    getStateSummary: (): AlertStateSummary => {
      tryRecoverStorage();
      return summarizeAlertState(state);
    },
    updateSettings,
    evaluate,
    sendTestNotification,
  };
}
