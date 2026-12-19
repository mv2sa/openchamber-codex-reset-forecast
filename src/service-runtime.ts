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
export const STORAGE_UNAVAILABLE_MESSAGE = 'Codex reset forecast cannot access its OpenChamber data folder.';

export type ForecastServiceHost = Pick<ServiceHost, 'notify' | 'emit' | 'needsConfiguration' | 'readLocale'>
  & Partial<Pick<ServiceHost, 'readSettings'>>;

export type ServiceRuntimeOptions = {
  dataDir: string;
  serviceHost: ForecastServiceHost;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  fetchTimeoutMs?: number;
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
  initialLocale,
}: ServiceRuntimeOptions) {
  const generation = randomUUID();
  const hostTimeZone = getHostTimeZone();
  let cachedLocale = normalizeLocale(initialLocale, DEFAULT_LOCALE);
  let savedLocaleSeq = 0;
  let localeRefresh: Promise<void> | null = null;
  let settingsMutationSeq = 0;
  let nativeSettingsRefresh: Promise<void> | null = null;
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
    return alertHealthy && cacheHealthy;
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

  const refreshNativeSettings = (): Promise<void> => {
    if (!serviceHost.readSettings || !alertStore.isStorageHealthy()) {
      return Promise.resolve();
    }
    if (nativeSettingsRefresh) return nativeSettingsRefresh;
    const startSeq = settingsMutationSeq;
    const run = Promise.resolve()
      .then(() => serviceHost.readSettings!())
      .then((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        if (settingsMutationSeq !== startSeq || !alertStore.isStorageHealthy()) return;
        const parsed = parseNativeQuickSettings(raw);
        if (Object.keys(parsed).length === 0) return;

        const { nextSettings, nextBaseline, changed } = reconcileNativeSettings(
          alertStore.getSettings(),
          nativeBaseline.get(),
          raw,
        );
        if (changed) {
          try {
            alertStore.updateSettings(nextSettings, controller.getCurrentSnapshot());
            nativeBaseline.save(nextBaseline);
            void syncConfigHealth();
            emitForecastUpdated();
          } catch {
            void syncConfigHealth();
          }
        } else {
          nativeBaseline.save(nextBaseline);
        }
      })
      .catch(() => {
        /* Best-effort native settings read; keep persisted alert settings. */
      })
      .finally(() => {
        if (nativeSettingsRefresh === run) {
          nativeSettingsRefresh = null;
        }
      });
    nativeSettingsRefresh = run;
    return run;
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
      void refreshNativeSettings();
      if (!alertStore.isStorageHealthy()) return;
      emitForecastUpdated();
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
    void refreshNativeSettings();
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
    void refreshNativeSettings();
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
    settingsMutationSeq += 1;
    try {
      alertStore.updateSettings(settings, controller.getCurrentSnapshot());
    } catch (error) {
      void syncConfigHealth();
      throw error;
    }
    void syncConfigHealth();
    const state = buildState(locale);
    emitForecastUpdated(state);
    return state;
  };

  const refreshState = async (context?: ServiceRequestContext): Promise<ServiceStateResponse> => {
    const locale = pickLocale(context?.locale);
    void refreshNativeSettings();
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
    flushNativeSettings: (): Promise<void> => nativeSettingsRefresh ?? Promise.resolve(),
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
