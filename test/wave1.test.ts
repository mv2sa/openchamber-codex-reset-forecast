import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OPENCHAMBER_LOCALE_HEADER,
  type GuestNotifyRequest,
  type GuestNotifyResult,
  type JsonValue,
} from '@openchamber/sdk';
import {
  DEFAULT_ALERT_SETTINGS,
  FORECAST_UPDATED_TOPIC,
  parseServiceStateResponse,
  type ServiceStateResponse,
} from '../src/alerts-contract';
import { formatUtc } from '../src/forecast';
import { formatPercent, formatRelativeAge, formatRelativeTime, normalizeLocale } from '../src/locale';
import {
  applyFetchedState,
  applySavedState,
  applyServiceEvent,
  applyTestNotifyResult,
  createInitialPageState,
  isPageStateDirty,
  reconcilePendingRemote,
} from '../src/page/state';
import {
  STORAGE_UNAVAILABLE_MESSAGE,
  createServiceRuntime,
  type ForecastServiceHost,
} from '../src/service-runtime';
import { createService } from '../src/tracker';

const BASE_TIME = Date.parse('2026-12-16T12:00:00.000Z');

const forecastPayload = (atMs: number, p24: number, p48: number) => ({
  updated_at: new Date(atMs).toISOString(),
  probabilities: { rounded_24h: p24, rounded_48h: p48 },
});

const makeStateResponse = (overrides: {
  nowMs?: number;
  updatedAtMs?: number;
  p24?: number;
  p48?: number;
  threshold?: number;
  enabled?: boolean;
  notify24h?: boolean;
  notify48h?: boolean;
  lastNotifiedAtMs?: number | null;
  lastDeliveryStatus?: 'delivered' | 'muted' | 'error' | null;
  locale?: string;
  revision?: number;
  generation?: string;
} = {}): ServiceStateResponse => ({
  forecast: {
    snapshot: {
      updatedAtMs: overrides.updatedAtMs ?? BASE_TIME,
      p24: overrides.p24 ?? 35,
      p48: overrides.p48 ?? 65,
      announcement: null,
    },
    stale: false,
    expired: false,
    ageMs: 0,
    reason: null,
    nowMs: overrides.nowMs ?? BASE_TIME,
  },
  settings: {
    ...DEFAULT_ALERT_SETTINGS,
    ...(overrides.threshold !== undefined ? { threshold: overrides.threshold } : {}),
    ...(overrides.enabled !== undefined ? { enabled: overrides.enabled } : {}),
    ...(overrides.notify24h !== undefined ? { notify24h: overrides.notify24h } : {}),
    ...(overrides.notify48h !== undefined ? { notify48h: overrides.notify48h } : {}),
  },
  alertState: {
    latched48h: false,
    latched24h: false,
    lastNotifiedAtMs: overrides.lastNotifiedAtMs ?? null,
    lastDeliveryStatus: overrides.lastDeliveryStatus ?? null,
  },
  ...(overrides.locale ? { locale: overrides.locale } : {}),
  ...(overrides.revision !== undefined ? { revision: overrides.revision } : {}),
  ...(overrides.generation !== undefined ? { generation: overrides.generation } : {}),
});

let activeServer: Server | undefined;
afterEach(async () => {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer!.close(() => resolve()));
    activeServer = undefined;
  }
});

describe('Wave 1: live service-to-page push (serviceHost.emit)', () => {
  test('emits forecast-updated with monotonic revisions on fresh forecast, alert delivery, settings save, refresh, and test notification', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-emit-'));
    try {
      let time = BASE_TIME;
      let p24 = 25;
      let p48 = 85;
      let notifyMode: 'delivered' | 'muted' = 'delivered';
      const emitted: Array<{ topic: string; data: JsonValue | undefined }> = [];
      const notifications: GuestNotifyRequest[] = [];

      const serviceHost: ForecastServiceHost = {
        notify: async (req): Promise<GuestNotifyResult> => {
          notifications.push(req);
          return notifyMode === 'delivered'
            ? { delivered: true }
            : { delivered: false, reason: 'extension-disabled' };
        },
        emit: async (topic, data) => {
          emitted.push({ topic, data });
          return { delivered: true };
        },
        needsConfiguration: async () => ({ saved: true }),
        readLocale: async () => 'en',
      };

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost,
        now: () => time,
        fetch: async () => Response.json(forecastPayload(time, p24, p48)),
      });

      // 1. Fresh forecast arrives (crossing 80% 48h threshold) -> emits forecast update AND alert delivery state update.
      await runtime.handlers.readUsage();
      await runtime.flushAlerts();
      await runtime.flushEmits();

      expect(notifications).toHaveLength(1);
      expect(emitted).toHaveLength(2);
      expect(emitted[0].topic).toBe(FORECAST_UPDATED_TOPIC);
      expect(emitted[1].topic).toBe(FORECAST_UPDATED_TOPIC);

      const firstPayload = parseServiceStateResponse(emitted[0].data);
      const secondPayload = parseServiceStateResponse(emitted[1].data);
      expect(firstPayload?.forecast.snapshot?.p48).toBe(85);
      expect(firstPayload?.alertState.lastDeliveryStatus).toBeNull();
      expect(secondPayload?.alertState.lastDeliveryStatus).toBe('delivered');
      expect(secondPayload?.alertState.latched48h).toBe(true);
      expect(secondPayload?.alertState.lastNotifiedAtMs).toBe(BASE_TIME);
      expect((secondPayload?.revision ?? 0) > (firstPayload?.revision ?? 0)).toBe(true);

      // 2. Settings save -> emits forecast-updated with updated settings and higher revision.
      emitted.length = 0;
      const saved = await runtime.handlers.saveSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 70 });
      await runtime.flushEmits();
      expect(saved.settings.threshold).toBe(70);
      expect(emitted).toHaveLength(1);
      const savedEmitted = parseServiceStateResponse(emitted[0].data);
      expect(savedEmitted?.settings.threshold).toBe(70);
      expect(savedEmitted?.revision).toBe(saved.revision);

      // 3. Refresh completes (even within 60s cooldown) -> emits forecast-updated.
      emitted.length = 0;
      time += 5_000;
      const refreshedState = await runtime.handlers.refreshState();
      await runtime.flushEmits();
      expect(emitted).toHaveLength(1);
      expect(parseServiceStateResponse(emitted[0].data)?.forecast.nowMs).toBe(time);
      expect(parseServiceStateResponse(emitted[0].data)?.revision).toBe(refreshedState.revision);

      // 4. Test notification updates alertState -> emits forecast-updated with matching revision.
      emitted.length = 0;
      notifyMode = 'muted';
      time += 5_000;
      const testResult = await runtime.handlers.testNotify();
      await runtime.flushEmits();
      expect(testResult.delivered).toBe(false);
      expect(emitted).toHaveLength(1);
      const testEmitted = parseServiceStateResponse(emitted[0].data);
      expect(testEmitted?.alertState.lastDeliveryStatus).toBe('muted');
      expect(testResult.revision).toBe(testEmitted?.revision);

      // 5. Emit failures never break forecast reads, settings saves, or refreshes.
      const failingHost: ForecastServiceHost = {
        ...serviceHost,
        emit: async () => { throw new Error('callback offline'); },
      };
      const resilient = createServiceRuntime({
        dataDir: dir,
        serviceHost: failingHost,
        now: () => time,
        fetch: async () => Response.json(forecastPayload(time, p24, p48)),
      });
      time += 60_000;
      p24 = 50;
      p48 = 60;
      const refreshed = await resilient.handlers.refreshState();
      await resilient.flushAlerts();
      await resilient.flushEmits();
      expect(refreshed.forecast.snapshot?.p24).toBe(50);
      expect(refreshed.generation).toBeDefined();
      expect(refreshed.generation).not.toBe(saved.generation);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('suppresses full-state pushes during quota refresh when alert storage is unreadable (preserves opt-out)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-emit-unhealthy-'));
    const settingsFile = join(dir, 'alert-settings.json');
    try {
      writeFileSync(settingsFile, JSON.stringify({ ...DEFAULT_ALERT_SETTINGS, enabled: false }), { mode: 0o600 });
      chmodSync(settingsFile, 0o000);

      const emitted: Array<{ topic: string; data: JsonValue | undefined }> = [];
      const reported: Array<string | null> = [];
      let notifyCalls = 0;

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => { notifyCalls += 1; return { delivered: true }; },
          emit: async (topic, data) => { emitted.push({ topic, data }); return { delivered: true }; },
          needsConfiguration: async (msg) => { reported.push(msg); return { saved: true }; },
        },
        now: () => BASE_TIME,
        fetch: async () => Response.json(forecastPayload(BASE_TIME, 90, 95)),
      });

      const usage = await runtime.handlers.readUsage();
      await runtime.flushAlerts();
      await runtime.flushEmits();
      await runtime.flushConfigHealth();

      expect(usage.ok).toBe(true);
      expect(notifyCalls).toBe(0);
      expect(emitted).toHaveLength(0);
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE]);
    } finally {
      try { chmodSync(settingsFile, 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 1: dirty-form preservation, revision ordering, and save reconciliation', () => {
  test('merges untouched remote fields (including concurrent opt-out) while preserving locally edited fields and raw text', () => {
    let state = createInitialPageState();
    const initial = makeStateResponse({ p24: 20, p48: 40, threshold: 80, enabled: true, revision: 1 });
    state = applyFetchedState(state, initial, BASE_TIME, false);
    expect(isPageStateDirty(state)).toBe(false);

    // User edits threshold locally (65%) without touching enabled or notify24h.
    state = {
      ...state,
      draft: { ...state.draft, threshold: 65 },
      thresholdText: '65',
    };
    expect(isPageStateDirty(state)).toBe(true);

    // Concurrent remote event disables notifications (enabled: false) and pushes fresh odds (88% / 94%).
    const remoteOptOut = makeStateResponse({
      nowMs: BASE_TIME + 60_000,
      updatedAtMs: BASE_TIME + 60_000,
      p24: 88,
      p48: 94,
      threshold: 80,
      enabled: false,
      notify24h: false,
      lastNotifiedAtMs: BASE_TIME + 60_000,
      lastDeliveryStatus: 'delivered',
      revision: 2,
    });
    const pushed = applyServiceEvent(state, { topic: FORECAST_UPDATED_TOPIC, data: remoteOptOut }, BASE_TIME + 60_000, false);
    expect(pushed.applied).toBe(true);
    state = pushed.state;

    // Forecast outlook and alert status updated immediately.
    expect(state.serviceState?.forecast.snapshot?.p24).toBe(88);
    expect(state.serviceState?.alertState.lastDeliveryStatus).toBe('delivered');

    // Locally edited threshold is preserved, while untouched remote opt-out & notify24h merged into draft.
    expect(state.draft.threshold).toBe(65);
    expect(state.thresholdText).toBe('65');
    expect(state.draft.enabled).toBe(false);
    expect(state.draft.notify24h).toBe(false);
    expect(state.savedSettings.enabled).toBe(false);
    expect(isPageStateDirty(state)).toBe(true);

    // Invalid partial threshold text while typing is also preserved on live push.
    state = { ...state, thresholdText: '' };
    expect(isPageStateDirty(state)).toBe(true);
    const pushedWhileTyping = applyServiceEvent(
      state,
      { topic: FORECAST_UPDATED_TOPIC, data: makeStateResponse({ nowMs: BASE_TIME + 120_000, p24: 91, p48: 96, enabled: false, revision: 3 }) },
      BASE_TIME + 120_000,
      false,
    );
    expect(pushedWhileTyping.applied).toBe(true);
    expect(pushedWhileTyping.state.thresholdText).toBe('');
    expect(pushedWhileTyping.state.serviceState?.forecast.snapshot?.p24).toBe(91);

    // Ignores unrelated topics and malformed event payloads.
    expect(applyServiceEvent(pushedWhileTyping.state, { topic: 'other-topic', data: remoteOptOut }, BASE_TIME, false).applied).toBe(false);
    expect(applyServiceEvent(pushedWhileTyping.state, { topic: FORECAST_UPDATED_TOPIC, data: { bad: true } }, BASE_TIME, false).applied).toBe(false);
  });

  test('rejects stale out-of-order responses and events across all paths, including equal timestamps', () => {
    let state = createInitialPageState();
    // Apply revision 2 (from a forecast-only push with BASE_TIME).
    const rev2 = makeStateResponse({
      nowMs: BASE_TIME,
      p24: 82,
      p48: 91,
      lastDeliveryStatus: 'delivered',
      lastNotifiedAtMs: BASE_TIME,
      revision: 2,
      generation: 'gen-1',
    });
    state = applyServiceEvent(state, { topic: FORECAST_UPDATED_TOPIC, data: rev2 }, BASE_TIME, false).state;
    expect(state.lastRevision).toBe(2);

    // Delayed earlier GET /state response (revision 1, identical timestamp BASE_TIME) must NOT overwrite revision 2.
    const rev1 = makeStateResponse({
      nowMs: BASE_TIME,
      p24: 15,
      p48: 30,
      lastDeliveryStatus: null,
      lastNotifiedAtMs: null,
      revision: 1,
      generation: 'gen-1',
    });
    state = applyFetchedState(state, rev1, BASE_TIME + 5, false);
    expect(state.serviceState?.forecast.snapshot?.p24).toBe(82);
    expect(state.serviceState?.alertState.lastDeliveryStatus).toBe('delivered');

    // Delayed earlier service event (revision 1) or duplicate (revision 2) is rejected.
    expect(applyServiceEvent(state, { topic: FORECAST_UPDATED_TOPIC, data: rev1 }, BASE_TIME + 10, false).applied).toBe(false);
    expect(applyServiceEvent(state, { topic: FORECAST_UPDATED_TOPIC, data: rev2 }, BASE_TIME + 10, false).applied).toBe(false);

    // Delayed test-notify response (revision 1) must NOT overwrite newer revision 2 alertState.
    state = applyTestNotifyResult(
      state,
      {
        delivered: false,
        reason: 'extension-disabled',
        alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: 'muted' },
        revision: 1,
        generation: 'gen-1',
      },
      false,
    );
    expect(state.serviceState?.alertState.lastDeliveryStatus).toBe('delivered');

    // Newer test-notify response (revision 3) updates alertState and lastAlertRevision ONLY
    // without advancing the full-state lastRevision floor.
    state = applyTestNotifyResult(
      state,
      {
        delivered: false,
        reason: 'extension-disabled',
        alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'muted' },
        revision: 3,
        generation: 'gen-1',
      },
      false,
    );
    expect(state.serviceState?.alertState.lastDeliveryStatus).toBe('muted');
    expect(state.lastAlertRevision).toBe(3);

    // Out-of-order full-state opt-out event (revision 2) and full event (revision 3) arriving after partial
    // /test-notify (revision 3) are BOTH accepted while preserving the newer revision-3 alertState!
    let optOutState = createInitialPageState();
    optOutState = applyFetchedState(
      optOutState,
      makeStateResponse({ enabled: true, threshold: 80, revision: 1, generation: 'gen-1' }),
      BASE_TIME,
      false,
    );
    optOutState = applyTestNotifyResult(
      optOutState,
      {
        delivered: true,
        alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'delivered' },
        revision: 3,
        generation: 'gen-1',
      },
      false,
    );
    expect(optOutState.lastRevision).toBe(1);
    expect(optOutState.lastAlertRevision).toBe(3);

    const queuedOptOut = applyServiceEvent(
      optOutState,
      {
        topic: FORECAST_UPDATED_TOPIC,
        data: makeStateResponse({
          enabled: false,
          threshold: 80,
          lastDeliveryStatus: null,
          lastNotifiedAtMs: null,
          revision: 2,
          generation: 'gen-1',
        }),
      },
      BASE_TIME + 10,
      false,
    );
    expect(queuedOptOut.applied).toBe(true);
    expect(queuedOptOut.state.savedSettings.enabled).toBe(false);
    expect(queuedOptOut.state.draft.enabled).toBe(false);
    expect(queuedOptOut.state.serviceState?.alertState.lastDeliveryStatus).toBe('delivered');
    expect(queuedOptOut.state.lastRevision).toBe(2);

    const completeRev3 = applyServiceEvent(
      queuedOptOut.state,
      {
        topic: FORECAST_UPDATED_TOPIC,
        data: makeStateResponse({
          enabled: false,
          p24: 77,
          p48: 88,
          lastDeliveryStatus: 'delivered',
          lastNotifiedAtMs: BASE_TIME,
          revision: 3,
          generation: 'gen-1',
        }),
      },
      BASE_TIME + 20,
      false,
    );
    expect(completeRev3.applied).toBe(true);
    expect(completeRev3.state.serviceState?.forecast.snapshot?.p24).toBe(77);
    expect(completeRev3.state.lastRevision).toBe(3);

    // Stale save response (revision 2 < full-state lastRevision 3) must NOT roll back state.
    const afterStaleSave = applySavedState(
      completeRev3.state,
      makeStateResponse({ enabled: true, p24: 10, p48: 20, revision: 2, generation: 'gen-1' }),
      BASE_TIME + 30,
    );
    expect(afterStaleSave.savedSettings.enabled).toBe(false);
    expect(afterStaleSave.serviceState?.forecast.snapshot?.p24).toBe(77);
    expect(afterStaleSave.lastRevision).toBe(3);
  });

  test('accepts respawned service generation with reset revision counter and rejects delayed events from retired generations', () => {
    let state = createInitialPageState();
    state = applyFetchedState(
      state,
      makeStateResponse({ p24: 20, p48: 40, threshold: 80, revision: 12, generation: 'gen-1' }),
      BASE_TIME,
      false,
    );
    expect(state.currentGeneration).toBe('gen-1');
    expect(state.lastRevision).toBe(12);

    // Service restarts as gen-2 with counter reset to revision 1 -> accepted immediately!
    const afterRestart = applyServiceEvent(
      state,
      {
        topic: FORECAST_UPDATED_TOPIC,
        data: makeStateResponse({ p24: 85, p48: 92, threshold: 70, revision: 1, generation: 'gen-2' }),
      },
      BASE_TIME + 60_000,
      false,
    );
    expect(afterRestart.applied).toBe(true);
    state = afterRestart.state;
    expect(state.currentGeneration).toBe('gen-2');
    expect(state.retiredGenerations).toEqual(['gen-1']);
    expect(state.lastRevision).toBe(1);
    expect(state.serviceState?.forecast.snapshot?.p24).toBe(85);
    expect(state.savedSettings.threshold).toBe(70);

    // Delayed event or fetch response from retired gen-1 (even with revision 99) is rejected!
    const delayedEvent = applyServiceEvent(
      state,
      {
        topic: FORECAST_UPDATED_TOPIC,
        data: makeStateResponse({ p24: 10, p48: 15, threshold: 80, revision: 99, generation: 'gen-1' }),
      },
      BASE_TIME + 65_000,
      false,
    );
    expect(delayedEvent.applied).toBe(false);
    expect(delayedEvent.state.serviceState?.forecast.snapshot?.p24).toBe(85);

    const delayedFetch = applyFetchedState(
      state,
      makeStateResponse({ p24: 10, p48: 15, threshold: 80, revision: 99, generation: 'gen-1' }),
      BASE_TIME + 66_000,
      false,
    );
    expect(delayedFetch.serviceState?.forecast.snapshot?.p24).toBe(85);
    expect(delayedFetch.currentGeneration).toBe('gen-2');

    // Delayed /test-notify from retired gen-1 is also rejected.
    const delayedNotify = applyTestNotifyResult(
      state,
      {
        delivered: false,
        reason: 'extension-disabled',
        alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: 'muted' },
        revision: 99,
        generation: 'gen-1',
      },
      false,
    );
    expect(delayedNotify.serviceState?.alertState.lastDeliveryStatus).toBeNull();
  });

  test('retains remote settings arriving during save and reconciles them on both save success and save failure', () => {
    let state = createInitialPageState();
    state = applyFetchedState(state, makeStateResponse({ threshold: 80, enabled: true, revision: 1 }), BASE_TIME, false);

    // User changes threshold to 70 and initiates save (saving = true).
    const editing: typeof state = {
      ...state,
      draft: { ...state.draft, threshold: 70 },
      thresholdText: '70',
    };

    // While save (which will get revision 2 on server) is in flight, a newer remote opt-out (revision 3) arrives.
    const remoteOptOut = makeStateResponse({
      nowMs: BASE_TIME + 1_000,
      p24: 55,
      p48: 75,
      threshold: 70,
      enabled: false,
      revision: 3,
    });
    const buffered = applyServiceEvent(editing, { topic: FORECAST_UPDATED_TOPIC, data: remoteOptOut }, BASE_TIME + 1_000, true);
    expect(buffered.applied).toBe(true);
    expect(buffered.state.serviceState?.forecast.snapshot?.p24).toBe(55);
    expect(buffered.state.pendingRemote?.state.revision).toBe(3);

    // Case A: Save succeeds with revision 2 -> newer pending remote opt-out (revision 3) is applied on top!
    const afterSuccess = applySavedState(
      buffered.state,
      makeStateResponse({ nowMs: BASE_TIME + 500, p24: 35, p48: 65, threshold: 70, enabled: true, revision: 2 }),
      BASE_TIME + 1_100,
    );
    expect(afterSuccess.pendingRemote).toBeNull();
    expect(afterSuccess.lastRevision).toBe(3);
    expect(afterSuccess.savedSettings.enabled).toBe(false);
    expect(afterSuccess.draft.enabled).toBe(false);
    expect(afterSuccess.serviceState?.forecast.snapshot?.p24).toBe(55);
    expect(isPageStateDirty(afterSuccess)).toBe(false);

    // Case B: Save fails -> reconcilePendingRemote merges remote opt-out while keeping user's failed local threshold edit.
    const remoteOptOutFailure = makeStateResponse({
      nowMs: BASE_TIME + 2_000,
      threshold: 80,
      enabled: false,
      revision: 4,
    });
    const bufferedForFail = applyServiceEvent(
      editing,
      { topic: FORECAST_UPDATED_TOPIC, data: remoteOptOutFailure },
      BASE_TIME + 2_000,
      true,
    ).state;
    const afterFail = reconcilePendingRemote(bufferedForFail);
    expect(afterFail.pendingRemote).toBeNull();
    expect(afterFail.lastRevision).toBe(4);
    expect(afterFail.savedSettings.enabled).toBe(false);
    expect(afterFail.draft.enabled).toBe(false);
    expect(afterFail.draft.threshold).toBe(70);
    expect(afterFail.thresholdText).toBe('70');
    expect(isPageStateDirty(afterFail)).toBe(true);
  });
});

describe('Wave 1: configuration health reporting (serviceHost.needsConfiguration)', () => {
  test('reports needsConfiguration when alert or cache storage is unhealthy and clears with null on recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-health-'));
    const settingsFile = join(dir, 'alert-settings.json');
    const cacheFile = join(dir, 'forecast-cache.json');
    try {
      // Case 1: Unreadable alert storage at startup -> reports message, clears on recovery.
      writeFileSync(settingsFile, JSON.stringify(DEFAULT_ALERT_SETTINGS), { mode: 0o600 });
      chmodSync(settingsFile, 0o000);

      let time = BASE_TIME;
      const reported: Array<string | null> = [];
      const serviceHost: ForecastServiceHost = {
        notify: async () => ({ delivered: true }),
        emit: async () => ({ delivered: true }),
        needsConfiguration: async (message) => {
          reported.push(message);
          return { saved: true };
        },
      };

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost,
        now: () => time,
        fetch: async () => Response.json(forecastPayload(time, 15, 30)),
      });
      await runtime.flushConfigHealth();
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE]);

      // Repeated checks while still unhealthy do not spam needsConfiguration.
      await expect(runtime.handlers.readState()).rejects.toThrow('Service storage unavailable');
      await runtime.flushConfigHealth();
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE]);

      // Permissions recover -> next check clears needsConfiguration with null.
      chmodSync(settingsFile, 0o600);
      await runtime.handlers.readState();
      await runtime.flushConfigHealth();
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE, null]);

      // Case 2: Cache storage fails (forecast-cache.json replaced with a directory) -> reports, then clears on recovery.
      rmSync(cacheFile, { force: true });
      mkdirSync(cacheFile);
      time += 60_000;
      await runtime.handlers.readUsage();
      await runtime.flushConfigHealth();
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE, null, STORAGE_UNAVAILABLE_MESSAGE]);

      rmSync(cacheFile, { recursive: true, force: true });
      time += 60_000;
      await runtime.handlers.readUsage();
      await runtime.flushConfigHealth();
      expect(reported).toEqual([STORAGE_UNAVAILABLE_MESSAGE, null, STORAGE_UNAVAILABLE_MESSAGE, null]);
    } finally {
      try { chmodSync(settingsFile, 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('latches failed settings writes across repeated reads until storage is writable again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-settings-write-err-'));
    const settingsFile = join(dir, 'alert-settings.json');
    try {
      let time = BASE_TIME;
      const reported: Array<string | null> = [];
      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async (message) => {
            reported.push(message);
            return { saved: true };
          },
        },
        now: () => time,
        fetch: async () => Response.json(forecastPayload(time, 20, 40)),
      });
      await runtime.flushConfigHealth();
      expect(reported).toEqual([null]);

      // Replace alert-settings.json with a directory so atomic rename fails persistently.
      mkdirSync(settingsFile);
      await expect(runtime.handlers.saveSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 70 })).rejects.toThrow();
      await runtime.flushConfigHealth();
      expect(reported).toEqual([null, STORAGE_UNAVAILABLE_MESSAGE]);

      // Repeated unrelated reads (readUsage, readState) must NOT clear the latched warning while unwritable.
      time += 60_000;
      await runtime.handlers.readUsage();
      await runtime.flushConfigHealth();
      expect(reported).toEqual([null, STORAGE_UNAVAILABLE_MESSAGE]);
      await expect(runtime.handlers.readState()).rejects.toThrow('Service storage unavailable');
      await runtime.flushConfigHealth();
      expect(reported).toEqual([null, STORAGE_UNAVAILABLE_MESSAGE]);

      // Once directory obstruction is removed, verified recovery clears the warning and saves work again.
      rmSync(settingsFile, { recursive: true, force: true });
      const saved = await runtime.handlers.saveSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 70 });
      await runtime.flushConfigHealth();
      expect(saved.settings.threshold).toBe(70);
      expect(reported).toEqual([null, STORAGE_UNAVAILABLE_MESSAGE, null]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('retries needsConfiguration after a transient callback error without breaking operations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-health-err-'));
    try {
      let attempts = 0;
      const reported: Array<string | null> = [];
      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async (message) => {
            attempts += 1;
            if (attempts === 1) throw new Error('temporary host failure');
            reported.push(message);
            return { saved: true };
          },
        },
        now: () => BASE_TIME,
        fetch: async () => Response.json(forecastPayload(BASE_TIME, 10, 20)),
      });
      await runtime.flushConfigHealth();
      expect(attempts).toBe(1);
      expect(reported).toEqual([]);

      await runtime.handlers.readUsage();
      await runtime.flushConfigHealth();
      expect(attempts).toBe(2);
      expect(reported).toEqual([null]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 1: locale support (onLocale, readLocale, x-openchamber-locale)', () => {
  test('formats localized relative times and percentages while keeping UTC timestamps intact', () => {
    expect(normalizeLocale('pt-br')).toBe('pt-BR');
    expect(normalizeLocale('es')).toBe('es');
    expect(normalizeLocale('invalid locale!!!')).toBe('en');
    expect(normalizeLocale(null)).toBe('en');

    // UTC forecast timestamp helper stays immutable in UTC regardless of locale.
    expect(formatUtc(BASE_TIME)).toBe('Dec 16, 12:00 UTC');

    // Relative age and relative time produce distinct localized output per locale.
    const en5m = formatRelativeAge(5 * 60_000, 'en');
    const pt5m = formatRelativeAge(5 * 60_000, 'pt-BR');
    const es5m = formatRelativeAge(5 * 60_000, 'es');
    const ja5m = formatRelativeAge(5 * 60_000, 'ja');
    expect(en5m).toContain('5');
    expect(pt5m).not.toBe(en5m);
    expect(es5m).not.toBe(en5m);
    expect(ja5m).not.toBe(en5m);

    // Sub-minute, hours, days, and relative time helper work across locales.
    expect(formatRelativeAge(10_000, 'en')).not.toBe(formatRelativeAge(10_000, 'pt-BR'));
    expect(formatRelativeAge(2 * 60 * 60_000, 'en')).toContain('2');
    expect(formatRelativeAge(3 * 24 * 60 * 60_000, 'en')).toContain('3');
    expect(formatRelativeTime(BASE_TIME, BASE_TIME + 15 * 60_000, 'es')).toBe(formatRelativeAge(15 * 60_000, 'es'));

    // Percent formatting works cleanly and falls back gracefully on invalid tags.
    expect(formatPercent(80, 'en')).toBe('80%');
    expect(formatPercent(80, 'bad tag')).toBe('80%');
  });

  test('prefers x-openchamber-locale header, refreshes readLocale() asynchronously without blocking, and ignores stale out-of-order readLocale responses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-locale-'));
    try {
      let releaseLocale!: (value: string) => void;
      let localeCalls = 0;
      const runtime = createServiceRuntime({
        dataDir: dir,
        initialLocale: 'de',
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async () => ({ saved: true }),
          readLocale: () => {
            localeCalls += 1;
            return new Promise<string>((resolve) => { releaseLocale = resolve; });
          },
        },
        now: () => BASE_TIME,
        fetch: async () => Response.json(forecastPayload(BASE_TIME, 20, 40)),
      });

      activeServer = createService('secret', runtime.handlers);
      await new Promise<void>((resolve) => activeServer!.listen(0, '127.0.0.1', resolve));
      const address = activeServer.address();
      if (!address || typeof address === 'string') throw new Error('missing address');
      const url = `http://127.0.0.1:${address.port}`;
      const auth = { authorization: 'Bearer secret' };

      // 1. Stalled readLocale() never blocks /state, /settings, /refresh, /schedule, or /test-notify; falls back immediately to initialLocale.
      expect(localeCalls).toBe(1);
      const whileStalled = await fetch(`${url}/state`, { headers: auth });
      expect(whileStalled.status).toBe(200);
      expect((await whileStalled.json()).locale).toBe('de');

      const saveWhileStalled = await fetch(`${url}/settings`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ ...DEFAULT_ALERT_SETTINGS, threshold: 75 }),
      });
      expect(saveWhileStalled.status).toBe(200);
      expect((await saveWhileStalled.json()).settings.threshold).toBe(75);

      // 2. Valid x-openchamber-locale header wins immediately for panel requests.
      const withHeader = await fetch(`${url}/state`, {
        headers: { ...auth, [OPENCHAMBER_LOCALE_HEADER]: 'es' },
      });
      expect(withHeader.status).toBe(200);
      expect((await withHeader.json()).locale).toBe('es');

      // 3. Newer saved locale arriving via /schedule supersedes the older in-flight readLocale() callback.
      const schedResp = await fetch(`${url}/schedule`, {
        method: 'POST',
        headers: { ...auth, [OPENCHAMBER_LOCALE_HEADER]: 'fr' },
        body: JSON.stringify({ v: 1, requestId: 'loc-1', id: 'forecast-check', at: BASE_TIME }),
      });
      expect(schedResp.status).toBe(200);

      // Now the older stalled readLocale() resolves with 'pt-BR', which must NOT overwrite the newer 'fr'.
      releaseLocale('pt-BR');
      await runtime.flushLocale();
      const afterStaleResolve = await fetch(`${url}/state`, { headers: auth });
      expect(afterStaleResolve.status).toBe(200);
      expect((await afterStaleResolve.json()).locale).toBe('fr');

      // 4. Subsequent background readLocale() refresh updates cachedLocale for future headerless requests.
      releaseLocale('ja');
      await runtime.flushLocale();
      const afterFreshResolve = await fetch(`${url}/state`, {
        headers: { ...auth, [OPENCHAMBER_LOCALE_HEADER]: 'not a valid locale' },
      });
      expect(afterFreshResolve.status).toBe(200);
      expect((await afterFreshResolve.json()).locale).toBe('ja');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
