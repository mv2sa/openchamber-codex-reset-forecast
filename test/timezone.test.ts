import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuestNotifyRequest, JsonValue } from '@openchamber/sdk';
import { createAlertStore, EMPTY_ALERT_STATE, planNotifications } from '../src/alerts';
import {
  DEFAULT_ALERT_SETTINGS,
  FORECAST_UPDATED_TOPIC,
  parseAlertSettings,
  parsePersistedAlertSettings,
  parseServiceStateResponse,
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
  isValidIanaTimeZone,
  isValidTimeZone,
  isWellFormedTimeZone,
  normalizeTimeZoneInput,
  resolveEffectiveTimeZone,
  resolveTimeZoneInfo,
} from '../src/timezone';

const DEADLINE_MS = Date.parse('2026-12-20T00:00:00.000Z');
const UPDATED_MS = Date.parse('2026-12-19T18:53:00.000Z');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'codex-reset-tz-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('configurable time zone validation and formatting', () => {
  test('accepts auto, UTC, and canonical IANA time zones and rejects abbreviations, offsets, and malformed values', () => {
    expect(isValidTimeZone('auto')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('Asia/Tokyo')).toBe(true);

    expect(isValidIanaTimeZone('auto')).toBe(false);
    expect(isValidIanaTimeZone('UTC')).toBe(true);
    expect(isValidIanaTimeZone('America/Los_Angeles')).toBe(true);

    for (const invalid of ['', ' ', 'PST', 'EST', '+05:00', '-08:00', 'Mars/Phobos', ' America/Los_Angeles', 'America/Los_Angeles\n', 'A'.repeat(65), null, 42]) {
      expect(isValidTimeZone(invalid)).toBe(false);
    }

    expect(normalizeTimeZoneInput(' utc ')).toBe('UTC');
    expect(normalizeTimeZoneInput(' auto ')).toBe('auto');
    expect(normalizeTimeZoneInput(' America/Los_Angeles ')).toBe('America/Los_Angeles');
    expect(normalizeTimeZoneInput('PST')).toBeNull();
    expect(normalizeTimeZoneInput('Mars/Phobos')).toBeNull();
  });

  test('formats timestamps accurately in UTC, explicit IANA time zones, and auto host time zone', () => {
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'UTC', locale: 'en' })).toBe('Dec 20, 00:00 UTC');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'en-US' })).toBe('Dec 19, 4:00 PM PST');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'America/New_York', locale: 'en-US' })).toBe('Dec 19, 7:00 PM EST');
    expect(formatTimestamp(DEADLINE_MS, { timeZone: AUTO_TIME_ZONE, hostTimeZone: 'America/Los_Angeles', locale: 'en-US' })).toBe('Dec 19, 4:00 PM PST');
    expect(resolveEffectiveTimeZone('auto', 'America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(resolveEffectiveTimeZone('America/New_York', 'America/Los_Angeles')).toBe('America/New_York');
    expect(resolveEffectiveTimeZone('invalid/zone', 'America/Los_Angeles')).toBe('UTC');
  });

  test('parseAlertSettings stays backward-compatible with legacy 6-key alert-settings.json files', () => {
    const legacy = {
      enabled: true,
      threshold: 75,
      notify48h: true,
      notify24h: true,
      notifyGlobalReset: true,
      notifyBankedGrant: false,
    };
    const parsed = parseAlertSettings(legacy);
    expect(parsed).toEqual({ ...legacy, timeZone: AUTO_TIME_ZONE });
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
    expect(pacificUsage.usage?.windows['Expected by']?.valueLabel).toBe('Dec 19, 4:00 PM PST');
    expect(pacificUsage.usage?.windows['As of']?.valueLabel).toBe('Dec 19, 10:53 AM PST');

    const utcUsage = renderSnapshot(snapshot, UPDATED_MS + 1000, false, undefined, {
      timeZone: 'UTC',
      locale: 'en-US',
    });
    expect(utcUsage.usage?.windows['Expected by']?.valueLabel).toBe('Dec 20, 00:00 UTC');
    expect(utcUsage.usage?.windows['As of']?.valueLabel).toBe('Dec 19, 18:53 UTC');

    const obs: ForecastObservation = {
      snapshot,
      lastResetAtMs: Date.parse('2026-12-12T04:00:02.000Z'),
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
      'Expected by Dec 19, 4:00 PM PST · As of Dec 19, 10:53 AM PST · codex-reset.com',
    );
  });
});

describe('service runtime and page state time zone integration', () => {
  test('persists configured timeZone, renders /quota Usage rows in it, emits it, and migrates legacy settings file', async () => {
    await withTempDir(async (dir) => {
      // Seed a legacy v0.3.1 6-key alert-settings.json (no timeZone key).
      writeFileSync(
        join(dir, 'alert-settings.json'),
        JSON.stringify({
          enabled: true,
          threshold: 80,
          notify48h: true,
          notify24h: true,
          notifyGlobalReset: true,
          notifyBankedGrant: true,
        }),
        { mode: 0o600 },
      );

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
        last_reset_at: '2026-12-12T04:00:02.000Z',
        official_signal: {
          tweet_id: '2134162240869916889',
          at: '2026-12-19T05:41:43.000Z',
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

      const usage = await runtime.handlers.readUsage({ locale: 'en-US' });
      expect(usage.usage?.windows['Expected by']?.valueLabel).toBe('Dec 19, 4:00 PM PST');
      expect(usage.usage?.windows['As of']?.valueLabel).toBe('Dec 19, 10:53 AM PST');

      await runtime.flushAlerts();
      await runtime.flushEmits();

      expect(sent).toHaveLength(1);
      expect(sent[0].body).toContain('Expected by Dec 19, 4:00 PM PST');
      const lastEmit = emitted.at(-1);
      expect(lastEmit?.topic).toBe(FORECAST_UPDATED_TOPIC);
      expect((lastEmit?.data as { settings?: { timeZone?: string } })?.settings?.timeZone).toBe('America/Los_Angeles');
    });
  });

  test('page state tracks dirty timeZone edits (preset & custom) and preserves them across live service pushes', () => {
    const baseState: ServiceStateResponse = {
      forecast: {
        snapshot: { updatedAtMs: UPDATED_MS, p24: 10, p48: 19, announcement: null },
        stale: false,
        expired: false,
        ageMs: 1000,
        reason: null,
        nowMs: UPDATED_MS + 1000,
      },
      settings: { ...DEFAULT_ALERT_SETTINGS, timeZone: 'auto' },
      alertState: { latched48h: false, latched24h: false, lastNotifiedAtMs: null, lastDeliveryStatus: null },
      hostTimeZone: 'America/Los_Angeles',
      revision: 1,
      generation: 'gen-1',
    };

    let state = applyFetchedState(createInitialPageState(), baseState, 1000, false);
    expect(isPageStateDirty(state)).toBe(false);
    expect(resolveDraftTimeZone(state)).toBe('auto');

    // User switches to custom IANA input and starts typing an invalid partial string.
    state = { ...state, timeZoneMode: 'custom', timeZoneText: 'Asia/Kol' };
    expect(isPageStateDirty(state)).toBe(true);
    expect(resolveDraftTimeZone(state)).toBeNull();

    // Remote push arrives with updated forecast and a changed threshold; custom time zone text is preserved.
    const push = applyServiceEvent(
      state,
      {
        topic: FORECAST_UPDATED_TOPIC,
        data: {
          ...baseState,
          settings: { ...baseState.settings, threshold: 70 },
          revision: 2,
        },
      },
      2000,
      false,
    );
    expect(push.applied).toBe(true);
    expect(push.state.timeZoneMode).toBe('custom');
    expect(push.state.timeZoneText).toBe('Asia/Kol');
    expect(push.state.draft.threshold).toBe(70);

    // User finishes valid custom IANA zone and saves.
    state = { ...push.state, timeZoneText: 'Asia/Kolkata', draft: { ...push.state.draft, timeZone: 'Asia/Kolkata' } };
    expect(resolveDraftTimeZone(state)).toBe('Asia/Kolkata');

    const saved = applySavedState(
      state,
      { ...baseState, settings: { ...state.draft, timeZone: 'Asia/Kolkata' }, revision: 3 },
      3000,
    );
    expect(isPageStateDirty(saved)).toBe(false);
    expect(saved.timeZoneMode).toBe('custom');
    expect(saved.timeZoneText).toBe('Asia/Kolkata');
  });

  test('persisted recovery preserves opt-out when saved IANA zone is unsupported by current runtime (restart and storage recovery)', async () => {
    await withTempDir(async (dir) => {
      const settingsFile = join(dir, 'alert-settings.json');
      const optedOutWithNewZone = {
        ...DEFAULT_ALERT_SETTINGS,
        enabled: false,
        threshold: 65,
        timeZone: 'Mars/Phobos', // Well-formed Area/Location syntax, unsupported by local ICU.
      };
      // Strict PUT validation still rejects unsupported zones.
      expect(parseAlertSettings(optedOutWithNewZone)).toBeNull();
      expect(parseWireAlertSettings(optedOutWithNewZone)?.timeZone).toBe('Mars/Phobos');
      expect(parsePersistedAlertSettings(optedOutWithNewZone)).toEqual({
        ...optedOutWithNewZone,
        timeZone: 'auto',
      });

      // Restart with unreadable-zone settings preserves enabled=false and does not delete file.
      writeFileSync(settingsFile, JSON.stringify(optedOutWithNewZone), { mode: 0o600 });
      const sent: GuestNotifyRequest[] = [];
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => UPDATED_MS + 1000,
      });
      expect(existsSync(settingsFile)).toBe(true);
      expect(store.getSettings()).toEqual({ ...optedOutWithNewZone, timeZone: 'auto' });

      // Transient permission error followed by storage recovery still preserves enabled=false.
      chmodSync(settingsFile, 0o000);
      const recoveringStore = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => UPDATED_MS + 1000,
      });
      expect(recoveringStore.isStorageHealthy()).toBe(false);
      chmodSync(settingsFile, 0o600);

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
      hostTimeZone: 'Venus/Maxwell',
      revision: 1,
      generation: 'gen-1',
    });
    expect(wireState).not.toBeNull();
    expect(wireState!.settings.timeZone).toBe('Mars/Phobos');
    expect(wireState!.hostTimeZone).toBe('Venus/Maxwell');

    // Explicit UTC fallback (never silently substituting the browser local timezone).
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
    expect(formatTimestamp(DEADLINE_MS, { timeZone: 'auto', hostTimeZone: 'Venus/Maxwell', locale: 'en-US' })).toBe('Dec 20, 00:00 UTC');

    // User can still toggle alerts off while leaving the server-approved zone untouched.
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
        last_reset_at: '2026-12-12T04:00:02.000Z',
        official_signal: {
          tweet_id: '2134162240869916889',
          at: '2026-12-19T05:41:43.000Z',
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

      // Concurrent fresh /quota requests with differing locales.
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

      // Cached cooldown read with a third locale also formats in that request's locale.
      const frUsage = await runtime.handlers.readUsage({ locale: 'fr-FR' });
      expect(fetchCalls).toBe(1);
      expect(frUsage.usage?.windows['Expected by']?.valueLabel).toBe(
        formatTimestamp(DEADLINE_MS, { timeZone: 'America/Los_Angeles', locale: 'fr-FR' }),
      );

      // Shared notification locale remained en-US despite de-DE and fr-FR /quota requests.
      await runtime.flushAlerts();
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toContain('Expected by Dec 19, 4:00 PM PST');
    });
  });
});
