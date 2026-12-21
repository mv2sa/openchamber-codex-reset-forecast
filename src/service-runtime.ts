import { randomUUID } from 'node:crypto';
import type { JsonValue, QuotaProviderUsageData, ServiceHost, ServiceScheduleRequest } from '@openchamber/sdk';
import { createAlertStore } from './alerts';
import {
  FORECAST_UPDATED_TOPIC,
  type AlertSettingsUpdate,
  type ServiceStateResponse,
  type TestNotifyResponse,
} from './alerts-contract';
import { createForecastController } from './cache';
import { DEFAULT_LOCALE, normalizeLocale } from './locale';
import {
  createNativeSettingsBaselineStore,
  parseNativeQuickSettings,
  reconcileNativeSettings,
} from './native-settings';
import { getHostTimeZone } from './timezone';
import type { ServiceRequestContext } from './tracker';
import { createResetWindowWaitHandler } from './waits';

export const SCHEDULE_RECENT_WINDOW_MS = 55 * 60_000;
export const SCHEDULE_FETCH_TIMEOUT_MS = 8_000;
export const NATIVE_SETTINGS_SYNC_TIMEOUT_MS = 1_500;
export const STORAGE_UNAVAILABLE_MESSAGE = 'Codex reset forecast cannot access its OpenChamber data folder.';

export type ForecastServiceHost = Pick<ServiceHost, 'notify' | 'emit' | 'needsConfiguration' | 'readLocale'>
  & Partial<Pick<ServiceHost, 'readSettings'>>;

export type ServiceRuntimeOptions = {
  dataDir: string;
  serviceHost: ForecastServiceHost;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  fetchTimeoutMs?: number;
  nativeSettingsTimeoutMs?: number;
  initialLocale?: string;
};

function toEmitPayload(state: ServiceStateResponse): JsonValue {
  const snap = state.forecast.snapshot;
  const payload: Record<string, JsonValue> = {
    forecast: {
      snapshot: snap
        ? {
          updatedAtMs: snap.updatedAtMs,
          p24: snap.p24,
          p48: snap.p48,
          announcement: snap.announcement
            ? {
              kind: snap.announcement.kind,
              deadlineMs: snap.announcement.deadlineMs,
              replacesOdds: snap.announcement.replacesOdds,
            }
            : null,
        }
        : null,
      stale: state.forecast.stale,
      expired: state.forecast.expired,
      ageMs: state.forecast.ageMs,
      reason: state.forecast.reason,
      nowMs: state.forecast.nowMs,
    },
    settings: {
      enabled: state.settings.enabled,
      threshold: state.settings.threshold,
      notify48h: state.settings.notify48h,
      notify24h: state.settings.notify24h,
      notifyGlobalReset: state.settings.notifyGlobalReset,
      notifyBankedGrant: state.settings.notifyBankedGrant,
      timeZone: state.settings.timeZone,
    },
    alertState: {
      latched48h: state.alertState.latched48h,
      latched24h: state.alertState.latched24h,
      lastNotifiedAtMs: state.alertState.lastNotifiedAtMs,
      lastDeliveryStatus: state.alertState.lastDeliveryStatus,
    },
  };
  if (state.locale !== undefined) {
    payload.locale = state.locale;
  }
  if (state.hostTimeZone !== undefined) {
    payload.hostTimeZone = state.hostTimeZone;
  }
  if (state.revision !== undefined) {
    payload.revision = state.revision;
  }
  if (state.generation !== undefined) {
    payload.generation = state.generation;
  }
  return payload;
}

export function createServiceRuntime({
  dataDir,
  serviceHost,
  fetch,
  now = Date.now,
  fetchTimeoutMs = SCHEDULE_FETCH_TIMEOUT_MS,
  nativeSettingsTimeoutMs = NATIVE_SETTINGS_SYNC_TIMEOUT_MS,
  initialLocale,
}: ServiceRuntimeOptions) {
  const generation = randomUUID();
  const hostTimeZone = getHostTimeZone();
  let cachedLocale = normalizeLocale(initialLocale, DEFAULT_LOCALE);
  let savedLocaleSeq = 0;
  let localeRefresh: Promise<void> | null = null;
  let settingsMutationSeq = 0;
  const fieldMutationSeq: Record<'enabled' | 'threshold' | 'notifyGlobalReset' | 'notifyBankedGrant' | 'timeZone', number> = {
    enabled: 0,
    threshold: 0,
    notifyGlobalReset: 0,
    notifyBankedGrant: 0,
    timeZone: 0,
  };
  let pendingBaseline: import('./native-settings').NativeQuickSettings | null = null;
  let nativeSettingsRefresh: Promise<boolean> | null = null;
  let stateRevision = 0;
  let lastDesiredConfig: string | null | undefined = undefined;
  let configQueue: Promise<void> = Promise.resolve();
  let emitQueue: Promise<void> = Promise.resolve();

  const alertStore = createAlertStore({
    dataDir,
    notify: (request) => serviceHost.notify(request),
    now,
    getLocale: () => cachedLocale,
  });
  const nativeBaseline = createNativeSettingsBaselineStore(dataDir);

  let controller!: ReturnType<typeof createForecastController>;

  const isStorageHealthy = (): boolean => {
    const alertHealthy = alertStore.isStorageHealthy();
    const cacheHealthy = controller.getForecastView().reason !== 'storage';
    const baselineHealthy = nativeBaseline.isStorageHealthy() && pendingBaseline === null;
    return alertHealthy && cacheHealthy && baselineHealthy;
  };

  const syncConfigHealth = (forceUnhealthy = false): Promise<void> => {
    const message = !forceUnhealthy && isStorageHealthy() ? null : STORAGE_UNAVAILABLE_MESSAGE;
    if (message === lastDesiredConfig) return configQueue;
    lastDesiredConfig = message;
    const run = configQueue.catch(() => undefined).then(async () => {
      try {
        await serviceHost.needsConfiguration(message);
      } catch {
        if (lastDesiredConfig === message) {
          lastDesiredConfig = undefined;
        }
      }
    });
    configQueue = run;
    return run;
  };

  const refreshSavedLocale = (): Promise<void> => {
    if (!serviceHost.readLocale) return Promise.resolve();
    if (localeRefresh) return localeRefresh;
    const startSeq = savedLocaleSeq;
    const run = Promise.resolve()
      .then(() => serviceHost.readLocale!())
      .then((read) => {
        if (savedLocaleSeq === startSeq) {
          cachedLocale = normalizeLocale(read, cachedLocale);
        }
      })
      .catch(() => {
        /* Best-effort host locale lookup; keep cached locale. */
      })
      .finally(() => {
        if (localeRefresh === run) {
          localeRefresh = null;
        }
      });
    localeRefresh = run;
    return run;
  };

  const pickLocale = (requestLocale?: string | null, persistAsSaved = false): string => {
    if (requestLocale) {
      const normalized = normalizeLocale(requestLocale, cachedLocale);
      if (persistAsSaved) {
        savedLocaleSeq += 1;
        cachedLocale = normalized;
      }
      return normalized;
    }
    void refreshSavedLocale();
    return cachedLocale;
  };

  const buildState = (locale: string = cachedLocale): ServiceStateResponse => {
    stateRevision += 1;
    return {
      forecast: controller.getForecastView(),
      settings: alertStore.getSettings(),
      alertState: alertStore.getStateSummary(),
      locale,
      hostTimeZone,
      revision: stateRevision,
      generation,
    };
  };

  const emitForecastUpdated = (state?: ServiceStateResponse): void => {
    if (!alertStore.isStorageHealthy()) {
      void syncConfigHealth();
      return;
    }
    const payload = toEmitPayload(state ?? buildState());
    const run = emitQueue.catch(() => undefined).then(async () => {
      try {
        await serviceHost.emit(FORECAST_UPDATED_TOPIC, payload);
      } catch {
        /* Best-effort live event push. */
      }
    });
    emitQueue = run;
  };

  const flushPendingBaseline = (): boolean => {
    if (!pendingBaseline) return true;
    if (nativeBaseline.save(pendingBaseline)) {
      pendingBaseline = null;
      return true;
    }
    return false;
  };

  const refreshNativeSettings = (): Promise<boolean> => {
    if (!serviceHost.readSettings) {
      return Promise.resolve(true);
    }
    if (!alertStore.isStorageHealthy()) {
      return Promise.resolve(false);
    }
    if (nativeSettingsRefresh) return nativeSettingsRefresh;
    const startSeq = settingsMutationSeq;
    const run = Promise.resolve()
      .then(() => serviceHost.readSettings!())
      .then((raw): boolean => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
        if (!alertStore.isStorageHealthy()) return false;
        const parsed = parseNativeQuickSettings(raw);
        if (Object.keys(parsed).length === 0) {
          flushPendingBaseline();
          return !nativeBaseline.hasLoadError();
        }

        // If an existing baseline file was corrupt or unreadable on startup, block applying
        // native overrides over saved page settings rather than treating it as a fresh install.
        if (nativeBaseline.hasLoadError() && pendingBaseline === null) {
          void syncConfigHealth(true);
          return false;
        }

        const effectiveBaseline = pendingBaseline ?? nativeBaseline.get();
        const currentSettings = alertStore.getSettings();
        const { nextSettings, nextBaseline, changed } = reconcileNativeSettings(
          currentSettings,
          effectiveBaseline,
          raw,
        );

        // If a Forecast page save succeeded while readSettings() was in flight, consume only the
        // conflicting native fields edited on the page while still applying unrelated native changes
        // (such as a concurrent notification opt-out).
        const mergedSettings = { ...nextSettings };
        let mergedChanged = changed;
        if (settingsMutationSeq !== startSeq) {
          mergedChanged = false;
          for (const key of ['enabled', 'threshold', 'notifyGlobalReset', 'notifyBankedGrant', 'timeZone'] as const) {
            if (fieldMutationSeq[key] > startSeq) {
              (mergedSettings as Record<string, unknown>)[key] = currentSettings[key];
            } else if (mergedSettings[key] !== currentSettings[key]) {
              mergedChanged = true;
            }
          }
        }

        if (mergedChanged) {
          // Persist alert settings FIRST so a settings write failure never permanently consumes
          // the native change into the baseline. If baseline persistence then fails, retain
          // pendingBaseline in memory so the value is not replayed and flushes on recovery.
          try {
            alertStore.updateSettings(mergedSettings, controller.getCurrentSnapshot());
          } catch {
            void syncConfigHealth(true);
            return false;
          }
          if (!nativeBaseline.save(nextBaseline)) {
            pendingBaseline = { ...nextBaseline };
            void syncConfigHealth(true);
          } else {
            pendingBaseline = null;
            void syncConfigHealth();
          }
          emitForecastUpdated();
          return true;
        }

        if (!nativeBaseline.save(nextBaseline)) {
          pendingBaseline = { ...nextBaseline };
          void syncConfigHealth(true);
        } else {
          pendingBaseline = null;
          void syncConfigHealth();
        }
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (nativeSettingsRefresh === run) {
          nativeSettingsRefresh = null;
        }
      });
    nativeSettingsRefresh = run;
    return run;
  };

  const awaitNativeSettings = async (timeoutMs = nativeSettingsTimeoutMs): Promise<boolean> => {
    if (!serviceHost.readSettings) return true;
    if (!alertStore.isStorageHealthy()) return false;
    const pending = refreshNativeSettings();
    if (timeoutMs <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  controller = createForecastController({
    dataDir,
    fetch,
    now,
    fetchTimeoutMs,
    getFormatOptions: () => ({
      timeZone: alertStore.getSettings().timeZone,
      locale: cachedLocale,
      hostTimeZone,
    }),
    onFreshForecast: async (observation, atMs) => {
      void syncConfigHealth();
      const synced = await awaitNativeSettings();
      if (!alertStore.isStorageHealthy()) return;
      emitForecastUpdated();
      if (!synced) return;
      const before = JSON.stringify(alertStore.getStateSummary());
      await alertStore.evaluate(observation, atMs);
      void syncConfigHealth();
      if (!alertStore.isStorageHealthy()) return;
      const after = JSON.stringify(alertStore.getStateSummary());
      if (after !== before) {
        emitForecastUpdated();
      }
    },
  });

  void syncConfigHealth();
  void refreshSavedLocale();
  void refreshNativeSettings();

  const readUsage = async (context?: ServiceRequestContext): Promise<QuotaProviderUsageData> => {
    const requestLocale = pickLocale(context?.locale);
    await awaitNativeSettings();
    const result = await controller.readUsage({
      timeZone: alertStore.getSettings().timeZone,
      locale: requestLocale,
      hostTimeZone,
    });
    void syncConfigHealth();
    return result;
  };

  const waitHandler = createResetWindowWaitHandler({
    readUsage,
    getForecastView: controller.getForecastView,
    getLastResetAtMs: () => controller.getLastResetAtMs() ?? alertStore.getState().lastResetAtMs,
    now,
  });

  const runSchedule = async (
    _request: ServiceScheduleRequest,
    context?: ServiceRequestContext,
  ): Promise<{ ok: true; skipped?: string }> => {
    pickLocale(context?.locale, true);
    const synced = await awaitNativeSettings();
    if (!synced) {
      void syncConfigHealth();
      return { ok: true, skipped: 'settings-timeout' };
    }
    if (!alertStore.isStorageHealthy()) {
      void syncConfigHealth();
      return { ok: true, skipped: 'disabled' };
    }
    void syncConfigHealth();
    if (!alertStore.getSettings().enabled) {
      return { ok: true, skipped: 'disabled' };
    }
    const view = controller.getForecastView();
    if (view.snapshot && !view.expired && view.ageMs !== null && view.ageMs < SCHEDULE_RECENT_WINDOW_MS) {
      return { ok: true, skipped: 'recent' };
    }
    await readUsage();
    return { ok: true };
  };

  const readState = async (context?: ServiceRequestContext): Promise<ServiceStateResponse> => {
    const locale = pickLocale(context?.locale);
    await awaitNativeSettings();
    if (!alertStore.isStorageHealthy()) {
      void syncConfigHealth();
      throw new Error('Service storage unavailable');
    }
    if (!controller.getCurrentSnapshot()) {
      await readUsage();
    } else {
      void syncConfigHealth();
    }
    return buildState(locale);
  };

  const saveSettings = async (
    settings: AlertSettingsUpdate,
    context?: ServiceRequestContext,
  ): Promise<ServiceStateResponse> => {
    const locale = pickLocale(context?.locale);
    if (!alertStore.isStorageHealthy()) {
      void syncConfigHealth();
      throw new Error('Service storage unavailable');
    }
    if (pendingBaseline !== null && !flushPendingBaseline()) {
      void syncConfigHealth(true);
      throw new Error('Service storage unavailable');
    }
    const before = alertStore.getSettings();
    let updated;
    try {
      updated = alertStore.updateSettings(settings, controller.getCurrentSnapshot());
    } catch (error) {
      void syncConfigHealth();
      throw error;
    }
    settingsMutationSeq += 1;
    for (const key of ['enabled', 'threshold', 'notifyGlobalReset', 'notifyBankedGrant', 'timeZone'] as const) {
      if (updated[key] !== before[key]) {
        fieldMutationSeq[key] = settingsMutationSeq;
      }
    }
    void syncConfigHealth();
    const state = buildState(locale);
    emitForecastUpdated(state);
    return state;
  };

  const refreshState = async (context?: ServiceRequestContext): Promise<ServiceStateResponse> => {
    const locale = pickLocale(context?.locale);
    await awaitNativeSettings();
    if (!alertStore.isStorageHealthy()) {
      void syncConfigHealth();
      throw new Error('Service storage unavailable');
    }
    await readUsage();
    const state = buildState(locale);
    emitForecastUpdated(state);
    return state;
  };

  const testNotify = async (context?: ServiceRequestContext): Promise<TestNotifyResponse> => {
    const locale = pickLocale(context?.locale);
    const result = await alertStore.sendTestNotification();
    void syncConfigHealth();
    if (alertStore.isStorageHealthy()) {
      const state = buildState(locale);
      emitForecastUpdated(state);
      return { ...result, revision: state.revision, generation };
    }
    return result;
  };

  return {
    alertStore,
    controller,
    waitHandler,
    buildState,
    syncConfigHealth,
    refreshNativeSettings,
    flushAlerts: (): Promise<void> => controller.flushAlerts(),
    flushConfigHealth: (): Promise<void> => configQueue,
    flushEmits: (): Promise<void> => emitQueue,
    flushLocale: (): Promise<void> => localeRefresh ?? Promise.resolve(),
    flushNativeSettings: (): Promise<void> => (nativeSettingsRefresh ? nativeSettingsRefresh.then(() => undefined) : Promise.resolve()),
    handlers: {
      readUsage,
      runSchedule,
      readState,
      saveSettings,
      refreshState,
      testNotify,
      waitStart: waitHandler.start,
      waitCheck: waitHandler.check,
      waitStop: waitHandler.stop,
    },
  };
}
