import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuestNotifyRequest, JsonValue } from '@openchamber/sdk';
import { createAlertStore, EMPTY_ALERT_STATE, planNotifications } from '../src/alerts';
import {
  DEFAULT_ALERT_SETTINGS,
  FORECAST_UPDATED_TOPIC,
  parseAlertSettings,
  parseCoreAlertSettings,
  parsePersistedAlertSettings,
  parsePersistedDisplaySettings,
  parseServiceStateResponse,
  parseSettingsUpdate,
  parseWireAlertSettings,
  sameAlertSettings,
  type ServiceStateResponse,
} from '../src/alerts-contract';
import { renderSnapshot, type ForecastObservation, type ForecastSnapshot } from '../src/forecast';
import {
  applyFetchedState,
  applySavedState,
  applyServiceEvent,
  createInitialPageState,
  isPageStateDirty,
  resolveDraftTimeZone,
} from '../src/page/state';
import { createServiceRuntime, type ForecastServiceHost } from '../src/service-runtime';
import {
  AUTO_TIME_ZONE,
  formatTimestamp,
  isValidHostTimeZone,
  isValidIanaTimeZone,
  isValidTimeZone,
  isWellFormedTimeZone,
  normalizeTimeZoneInput,
  normalizeTimeZoneSyntax,
  resolveEffectiveTimeZone,
  resolveTimeZoneInfo,
} from '../src/timezone';

// Unmistakably synthetic fixture timestamps and IDs.
const DEADLINE_MS = Date.parse('2026-01-16T00:00:00.000Z');
const UPDATED_MS = Date.parse('2026-01-15T18:53:00.000Z');
const SYNTHETIC_SIGNAL_AT = '2026-01-15T06:00:00.000Z';
const SYNTHETIC_LAST_RESET_AT = '2026-01-01T00:00:00.000Z';
const SYNTHETIC_POST_ID = 'synthetic-reset-post-001';

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'codex-reset-tz-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('configurable time zone validation and formatting', () => {
  test('accepts auto, UTC, and canonical IANA zones for custom settings while allowing legacy host IDs for host detection', () => {
    expect(isValidTimeZone('auto')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('Asia/Tokyo')).toBe(true);

    expect(isValidIanaTimeZone('auto')).toBe(false);
    expect(isValidIanaTimeZone('UTC')).toBe(true);
    expect(isValidIanaTimeZone('America/Los_Angeles')).toBe(true);

    // Legacy single-token host zones (e.g. MST, EST, GMT) work for host detection without weakening custom settings.
    expect(isValidTimeZone('MST')).toBe(false);
    expect(isValidHostTimeZone('MST')).toBe(true);
    expect(resolveTimeZoneInfo('auto', 'MST')).toEqual({
      timeZone: 'MST',
      fellBackToUtc: false,
      requested: 'MST',
    });
    const formattedHostLegacy = formatTimestamp(DEADLINE_MS, { timeZone: 'auto', hostTimeZone: 'MST', locale: 'en-US' });
    expect(formattedHostLegacy).toMatch(/^Jan 15, 5:00 PM /);
    expect(formattedHostLegacy).not.toContain('UTC');

    for (const invalid of ['', ' ', 'PST', 'EST', '+05:00', '-08:00', 'Mars/Phobos', ' America/Los_Angeles', 'America/Los_Angeles\n', 'A'.repeat(65), null, 42]) {
      expect(isValidTimeZone(invalid)).toBe(false);
    }

    expect(normalizeTimeZoneInput(' utc ')).toBe('UTC');
    expect(normalizeTimeZoneInput(' auto ')).toBe('auto');
    expect(normalizeTimeZoneInput(' America/Los_Angeles ')).toBe('America/Los_Angeles');
    expect(normalizeTimeZoneInput('PST')).toBeNull();
    expect(normalizeTimeZoneInput('Mars/Phobos')).toBeNull();
    expect(normalizeTimeZoneSyntax(' Mars/Phobos ')).toBe('Mars/Phobos');
    expect(normalizeTimeZoneSyntax('PST')).toBeNull();
  });

  test('formats timestamps accurately in UTC, explicit IANA time zones, and auto host time zone', () => {
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'UTC', locale: 'en' })).toBe('Jan 16, 00:00 UTC');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'en-US' })).toBe('Jan 15, 4:00 PM PST');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'America/New_York', locale: 'en-US' })).toBe('Jan 15, 7:00 PM EST');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: AUTO_TIME_ZONE, hostTimeZone: 'America/Los_Angeles', locale: 'en-US' })).toBe('Jan 15, 4:00 PM PST');
    expect(resolveEffectiveTimeZone('auto', 'America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(resolveEffectiveTimeZone('America/New_York', 'America/Los_Angeles')).toBe('America/New_York');
    expect(resolveEffectiveTimeZone('invalid/zone', 'America/Los_Angeles')).toBe('UTC');
  });

  test('parseAlertSettings stays backward-compatible with legacy 6-key objects while parseSettingsUpdate keeps omitted timeZone undefined', () => {
    const legacy = {
      enabled: true,
      threshold: 75,
      notify48h: true,
      notify24h: true,
      notifyGlobalReset: true,
      notifyBankedGrant: false,
    };
    expect(parseAlertSettings(legacy)).toEqual({ ...legacy, timeZone: AUTO_TIME_ZONE });
    expect(parseSettingsUpdate(legacy)).toEqual(legacy);
    expect(parseSettingsUpdate({ ...legacy, timeZone: 'America/Los_Angeles' })).toEqual({
      ...legacy,
      timeZone: 'America/Los_Angeles',
    });
    expect(parseSettingsUpdate({ ...legacy, timeZone: 'PST' })).toBeNull();
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, timeZone: 'America/Los_Angeles' })?.timeZone).toBe('America/Los_Angeles');
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, timeZone: 'PST' })).toBeNull();
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, timeZone: 123 })).toBeNull();
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, extra: 'nope' })).toBeNull();
    expect(sameAlertSettings(DEFAULT_ALERT_SETTINGS, { ...DEFAULT_ALERT_SETTINGS, timeZone: 'UTC' })).toBe(false);
  });

  test('renderSnapshot and planNotifications use the configured time zone', () => {
    const snapshot: ForecastSnapshot = {
      updatedAtMs: UPDATED_MS,
      p24: 10,
      p48: 19,
      announcement: { kind: 'global', deadlineMs: DEADLINE_MS, replacesOdds: true },
    };
    const pacificUsage = renderSnapshot(snapshot, UPDATED_MS + 1000, false, undefined, {
      timeZone: 'America/Los_Angeles',
      locale: 'en-US',
    });
    expect(pacificUsage.usage?.windows['Expected by']?.valueLabel).toBe('Jan 15, 4:00 PM PST');
    expect(pacificUsage.usage?.windows['As of']?.valueLabel).toBe('Jan 15, 10:53 AM PST');

    const utcUsage = renderSnapshot(snapshot, UPDATED_MS + 1000, false, undefined, {
      timeZone: 'UTC',
      locale: 'en-US',
    });
    expect(utcUsage.usage?.windows['Expected by']?.valueLabel).toBe('Jan 16, 00:00 UTC');
    expect(utcUsage.usage?.windows['As of']?.valueLabel).toBe('Jan 15, 18:53 UTC');

    const obs: ForecastObservation = {
      snapshot,
      lastResetAtMs: Date.parse(SYNTHETIC_LAST_RESET_AT),
      announcementKey: `global:${UPDATED_MS}:${DEADLINE_MS}`,
    };
    const pacificPlan = planNotifications(
      obs,
      { ...DEFAULT_ALERT_SETTINGS, timeZone: 'America/Los_Angeles' },
      EMPTY_ALERT_STATE,
      UPDATED_MS + 1000,
      'en-US',
    );
    expect(pacificPlan.notifications).toHaveLength(1);
    expect(pacificPlan.notifications[0].request.body).toBe(
      'Expected by Jan 15, 4:00 PM PST · As of Jan 15, 10:53 AM PST · codex-reset.com',
    );
  });
});

describe('service runtime and page state time zone integration', () => {
  test('keeps alert-settings.json 6-key rollback-compatible, persists display-settings.json, and preserves saved timeZone on legacy 6-key PUT', async () => {
    await withTempDir(async (dir) => {
      const legacy = {
        enabled: true,
        threshold: 80,
        notify48h: true,
        notify24h: true,
        notifyGlobalReset: true,
        notifyBankedGrant: true,
      };
      writeFileSync(join(dir, 'alert-settings.json'), JSON.stringify(legacy), { mode: 0o600 });

      const emitted: Array<{ topic: string; data: JsonValue | undefined }> = [];
      const sent: GuestNotifyRequest[] = [];
      const serviceHost: ForecastServiceHost = {
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        emit: async (topic, data) => { emitted.push({ topic, data }); return { delivered: true }; },
        needsConfiguration: async () => ({ saved: true }),
        readLocale: async () => 'en-US',
      };

      const nowMs = UPDATED_MS + 1000;
      const payload = {
        mode: 'announced',
        updated_at: new Date(UPDATED_MS).toISOString(),
        probabilities: { rounded_24h: 10, rounded_48h: 19 },
        last_reset_at: SYNTHETIC_LAST_RESET_AT,
        official_signal: {
          tweet_id: SYNTHETIC_POST_ID,
          at: SYNTHETIC_SIGNAL_AT,
          kind: 'signal',
          signal_type: 'dated_commitment',
          delivery_destination: 'alerts',
          window: { target_kind: 'deadline', target_at: new Date(DEADLINE_MS).toISOString() },
        },
      };

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost,
        now: () => nowMs,
        initialLocale: 'en-US',
        fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
      });

      expect(runtime.alertStore.getSettings().timeZone).toBe('auto');

      const saved = await runtime.handlers.saveSettings(
        { ...DEFAULT_ALERT_SETTINGS, timeZone: 'America/Los_Angeles' },
        { locale: 'en-US' },
      );
      expect(saved.settings.timeZone).toBe('America/Los_Angeles');
      expect(saved.hostTimeZone).toBeTruthy();

      // alert-settings.json stays strictly 6-key so rolling back to v0.3.1 never deletes opt-out settings.
      const diskCore = JSON.parse(readFileSync(join(dir, 'alert-settings.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(diskCore).sort()).toEqual([
        'enabled', 'notify24h', 'notify48h', 'notifyBankedGrant', 'notifyGlobalReset', 'threshold',
      ]);
      expect(parseCoreAlertSettings(diskCore)).not.toBeNull();
      const diskDisplay = JSON.parse(readFileSync(join(dir, 'display-settings.json'), 'utf8')) as Record<string, unknown>;
      expect(diskDisplay).toEqual({ timeZone: 'America/Los_Angeles' });

      // A legacy 6-key PUT /settings preserves the saved custom timeZone instead of resetting it to auto.
      const afterLegacyPut = await runtime.handlers.saveSettings({
        ...legacy,
        threshold: 70,
      }, { locale: 'en-US' });
      expect(afterLegacyPut.settings.threshold).toBe(70);
      expect(afterLegacyPut.settings.timeZone).toBe('America/Los_Angeles');

      const usage = await runtime.handlers.readUsage({ locale: 'en-US' });
      expect(usage.usage?.windows['Expected by']?.valueLabel).toBe('Jan 15, 4:00 PM PST');
      expect(usage.usage?.windows['As of']?.valueLabel).toBe('Jan 15, 10:53 AM PST');

      await runtime.flushAlerts();
      await runtime.flushEmits();

      expect(sent).toHaveLength(1);
      expect(sent[0].body).toContain('Expected by Jan 15, 4:00 PM PST');
      const lastEmit = emitted.at(-1);
      expect(lastEmit?.topic).toBe(FORECAST_UPDATED_TOPIC);
      expect((lastEmit?.data as { settings?: { timeZone?: string } })?.settings?.timeZone).toBe('America/Los_Angeles');
    });
  });

  test('page state tracks dirty timeZone edits, lets service validate custom syntax, and syncs untouched Custom mode across tabs', () => {
    const baseState: ServiceStateResponse = {
      forecast: {
        snapshot: { updatedAtMs: UPDATED_MS, p24: 10, p48: 19, announcement: null },
        stale: false,
        expired: false,
        ageMs: 1000,
        reason: null,
        nowMs: UPDATED_MS + 1000,
      },
      settings: { ...DEFAULT_ALERT_SETTINGS, timeZone: 'UTC' },
      alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: null },
      hostTimeZone: 'America/Los_Angeles',
      revision: 1,
      generation: 'gen-1',
    };

    let state = applyFetchedState(createInitialPageState(), baseState, 1000, false);
    expect(isPageStateDirty(state)).toBe(false);
    expect(resolveDraftTimeZone(state)).toBe('UTC');

    // Opening Custom without changing the value stays clean; if another tab saves a new zone, adopt it.
    state = { ...state, timeZoneMode: 'custom', timeZoneText: 'UTC' };
    expect(isPageStateDirty(state)).toBe(false);
    const sameZonePush = applyServiceEvent(
      state,
      { topic: FORECAST_UPDATED_TOPIC, data: { ...baseState, settings: { ...baseState.settings, threshold: 75 }, revision: 2 } },
      1500,
      false,
    );
    expect(sameZonePush.state.timeZoneMode).toBe('custom');
    expect(sameZonePush.state.draft.threshold).toBe(75);

    const changedZonePush = applyServiceEvent(
      sameZonePush.state,
      { topic: FORECAST_UPDATED_TOPIC, data: { ...baseState, settings: { ...baseState.settings, threshold: 75, timeZone: 'America/New_York' }, revision: 3 } },
      1800,
      false,
    );
    expect(changedZonePush.state.draft.timeZone).toBe('America/New_York');
    expect(changedZonePush.state.timeZoneMode).toBe('preset');
    expect(changedZonePush.state.timeZoneText).toBe('America/New_York');
    expect(isPageStateDirty(changedZonePush.state)).toBe(false);

    // User types a syntax-valid zone that this browser's ICU lacks; client allows submitting so host validates.
    state = { ...changedZonePush.state, timeZoneMode: 'custom', timeZoneText: 'Mars/Phobos' };
    expect(isPageStateDirty(state)).toBe(true);
    expect(resolveDraftTimeZone(state)).toBe('Mars/Phobos');

    // User edits invalid partial text; remote push preserves the edited custom input.
    state = { ...state, timeZoneMode: 'custom', timeZoneText: 'Asia' };
    expect(resolveDraftTimeZone(state)).toBeNull();
    const partialPush = applyServiceEvent(
      state,
      { topic: FORECAST_UPDATED_TOPIC, data: { ...baseState, settings: { ...baseState.settings, threshold: 60 }, revision: 4 } },
      2000,
      false,
    );
    expect(partialPush.state.timeZoneMode).toBe('custom');
    expect(partialPush.state.timeZoneText).toBe('Asia');
    expect(partialPush.state.draft.threshold).toBe(60);

    // User finishes valid custom IANA zone and saves.
    state = { ...partialPush.state, timeZoneText: 'Asia/Kolkata', draft: { ...partialPush.state.draft, timeZone: 'Asia/Kolkata' } };
    const saved = applySavedState(
      state,
      { ...baseState, settings: { ...state.draft, timeZone: 'Asia/Kolkata' }, revision: 5 },
      3000,
    );
    expect(isPageStateDirty(saved)).toBe(false);
    expect(saved.timeZoneMode).toBe('custom');
    expect(saved.timeZoneText).toBe('Asia/Kolkata');
  });

  test('persisted recovery preserves opt-out when saved display-settings.json zone is unsupported by current runtime', async () => {
    await withTempDir(async (dir) => {
      const settingsFile = join(dir, 'alert-settings.json');
      const displayFile = join(dir, 'display-settings.json');
      const optedOutCore = {
        enabled: false,
        threshold: 65,
        notify48h: true,
        notify24h: true,
        notifyGlobalReset: true,
        notifyBankedGrant: true,
      };
      expect(parseAlertSettings({ ...optedOutCore, timeZone: 'Mars/Phobos' })).toBeNull();
      expect(parseWireAlertSettings({ ...optedOutCore, timeZone: 'Mars/Phobos' })?.timeZone).toBe('Mars/Phobos');
      expect(parsePersistedAlertSettings({ ...optedOutCore, timeZone: 'Mars/Phobos' })?.timeZone).toBe('auto');
      expect(parsePersistedDisplaySettings({ timeZone: 'Mars/Phobos' })).toEqual({ timeZone: 'auto' });

      writeFileSync(settingsFile, JSON.stringify(optedOutCore), { mode: 0o600 });
      writeFileSync(displayFile, JSON.stringify({ timeZone: 'Mars/Phobos' }), { mode: 0o600 });
      const sent: GuestNotifyRequest[] = [];
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => UPDATED_MS + 1000,
      });
      expect(existsSync(settingsFile)).toBe(true);
      expect(store.getSettings()).toEqual({ ...optedOutCore, timeZone: 'auto' });

      // Transient permission error followed by storage recovery still preserves enabled=false.
      chmodSync(displayFile, 0o000);
      const recoveringStore = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => UPDATED_MS + 1000,
      });
      expect(recoveringStore.isStorageHealthy()).toBe(false);
      chmodSync(displayFile, 0o600);

      const obs: ForecastObservation = {
        snapshot: {
          updatedAtMs: UPDATED_MS,
          p24: 95,
          p48: 99,
          announcement: { kind: 'global', deadlineMs: DEADLINE_MS, replacesOdds: true },
        },
        lastResetAtMs: null,
        announcementKey: `global:${UPDATED_MS}:${DEADLINE_MS}`,
      };
      await recoveringStore.evaluate(obs, UPDATED_MS + 1000);
      expect(recoveringStore.isStorageHealthy()).toBe(true);
      expect(recoveringStore.getSettings().enabled).toBe(false);
      expect(recoveringStore.getSettings().timeZone).toBe('auto');
      expect(sent).toHaveLength(0);
    });
  });

  test('wire parsing preserves service-approved zones unsupported by browser ICU and falls back explicitly to UTC', () => {
    expect(isWellFormedTimeZone('Mars/Phobos')).toBe(true);
    const wireState = parseServiceStateResponse({
      forecast: {
        snapshot: { updatedAtMs: UPDATED_MS, p24: 10, p48: 19, announcement: null },
        stale: false,
        expired: false,
        ageMs: 1000,
        reason: null,
        nowMs: UPDATED_MS + 1000,
      },
      settings: { ...DEFAULT_ALERT_SETTINGS, timeZone: 'Mars/Phobos' },
      alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: null },
      hostTimeZone: 'PST8PDT',
      revision: 1,
      generation: 'gen-1',
    });
    expect(wireState).not.toBeNull();
    expect(wireState!.settings.timeZone).toBe('Mars/Phobos');
    expect(wireState!.hostTimeZone).toBe('PST8PDT');

    expect(resolveTimeZoneInfo('Mars/Phobos', 'America/Los_Angeles')).toEqual({
      timeZone: 'UTC',
      fellBackToUtc: true,
      requested: 'Mars/Phobos',
    });
    expect(resolveTimeZoneInfo('auto', 'Venus/Maxwell')).toEqual({
      timeZone: 'UTC',
      fellBackToUtc: true,
      requested: 'Venus/Maxwell',
    });
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'auto', hostTimeZone: 'UTC', locale: 'en-US' })).toBe('Jan 16, 00:00 UTC');

    let page = applyFetchedState(createInitialPageState(), wireState!, 1000, false);
    expect(page.settingsLoaded).toBe(true);
    expect(resolveDraftTimeZone(page)).toBe('Mars/Phobos');
    page = { ...page, draft: { ...page.draft, enabled: false } };
    expect(isPageStateDirty(page)).toBe(true);
    expect(resolveDraftTimeZone(page)).toBe('Mars/Phobos');
  });

  test('/quota formats Usage timestamps using each request locale for fresh, cached, and concurrent reads without mutating notification locale', async () => {
    await withTempDir(async (dir) => {
      const sent: GuestNotifyRequest[] = [];
      const serviceHost: ForecastServiceHost = {
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        emit: async () => ({ delivered: true }),
        needsConfiguration: async () => ({ saved: true }),
        readLocale: async () => 'en-US',
      };

      const nowMs = UPDATED_MS + 1000;
      const payload = {
        mode: 'announced',
        updated_at: new Date(UPDATED_MS).toISOString(),
        probabilities: { rounded_24h: 10, rounded_48h: 19 },
        last_reset_at: SYNTHETIC_LAST_RESET_AT,
        official_signal: {
          tweet_id: SYNTHETIC_POST_ID,
          at: SYNTHETIC_SIGNAL_AT,
          kind: 'signal',
          signal_type: 'dated_commitment',
          delivery_destination: 'alerts',
          window: { target_kind: 'deadline', target_at: new Date(DEADLINE_MS).toISOString() },
        },
      };

      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
      let fetchCalls = 0;

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost,
        now: () => nowMs,
        initialLocale: 'en-US',
        fetch: async () => {
          fetchCalls += 1;
          await fetchGate;
          return new Response(JSON.stringify(payload), { status: 200 });
        },
      });

      await runtime.handlers.saveSettings(
        { ...DEFAULT_ALERT_SETTINGS, timeZone: 'America/Los_Angeles' },
        { locale: 'en-US' },
      );

      const enPromise = runtime.handlers.readUsage({ locale: 'en-US' });
      const dePromise = runtime.handlers.readUsage({ locale: 'de-DE' });
      releaseFetch();
      const [enUsage, deUsage] = await Promise.all([enPromise, dePromise]);

      expect(fetchCalls).toBe(1);
      expect(enUsage.usage?.windows['Expected by']?.valueLabel).toBe(
        formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'en-US' }),
      );
      expect(deUsage.usage?.windows['Expected by']?.valueLabel).toBe(
        formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'de-DE' }),
      );
      expect(deUsage.usage?.windows['Expected by']?.valueLabel).not.toBe(
        enUsage.usage?.windows['Expected by']?.valueLabel,
      );

      const frUsage = await runtime.handlers.readUsage({ locale: 'fr-FR' });
      expect(fetchCalls).toBe(1);
      expect(frUsage.usage?.windows['Expected by']?.valueLabel).toBe(
        formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'fr-FR' }),
      );

      await runtime.flushAlerts();
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toContain('Expected by Jan 15, 4:00 PM PST');
    });
  });
});
