import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WAITS_CHECK_PATH,
  WAITS_START_PATH,
  WAITS_STOP_PATH,
  requestedGuestCapabilities,
  type GuestNotifyRequest,
  type JsonValue,
} from '@openchamber/sdk';
import {
  parseManifestJson,
  waitArgsSchema,
  waitCheckOutcomeSchema,
  waitCheckResultSchema,
  waitStartResultSchema,
} from '@openchamber/sdk/schemas';
import { z } from 'zod';
import {
  DEFAULT_ALERT_SETTINGS,
  FORECAST_UPDATED_TOPIC,
  parseServiceStateResponse,
  type ServiceStateResponse,
} from '../src/alerts-contract';
import { createAlertStore } from '../src/alerts';
import {
  DEFAULT_NATIVE_QUICK_SETTINGS,
  NATIVE_SETTING_IDS,
  reconcileNativeSettings,
} from '../src/native-settings';
import { RECENT_ALERT_WINDOW_MS, buildTopAlertHighlight } from '../src/page/alert-banner';
import { createServiceRuntime, type ForecastServiceHost } from '../src/service-runtime';
import { createService } from '../src/tracker';
import { WAIT_RESET_WINDOW_ID } from '../src/waits';

const BASE_TIME = Date.parse('2026-12-16T12:00:00.000Z');
const PREV_RESET = Date.parse('2026-12-10T07:00:00.000Z');
const NEXT_RESET = Date.parse('2026-12-17T07:00:00.000Z');
const DEADLINE = Date.parse('2026-12-16T22:00:00.000Z');

const forecastPayload = (
  atMs: number,
  p24: number,
  p48: number,
  extra: Record<string, unknown> = {},
) => ({
  updated_at: new Date(atMs).toISOString(),
  probabilities: { rounded_24h: p24, rounded_48h: p48 },
  last_reset_at: new Date(PREV_RESET).toISOString(),
  ...extra,
});

const globalAnnouncementPayload = (atMs: number, p24 = 90, p48 = 95) => ({
  ...forecastPayload(atMs, p24, p48),
  mode: 'announced',
  official_signal: {
    tweet_id: 'sig-wave2-1',
    at: new Date(atMs - 60_000).toISOString(),
    kind: 'signal',
    signal_type: 'dated_commitment',
    delivery_destination: 'alerts',
    window: { target_kind: 'deadline', target_at: new Date(DEADLINE).toISOString() },
  },
});

const makeState = (overrides: {
  p24?: number;
  p48?: number;
  threshold?: number;
  announcement?: NonNullable<ServiceStateResponse['forecast']['snapshot']>['announcement'];
  expired?: boolean;
  lastNotifiedAtMs?: number | null;
  lastDeliveryStatus?: 'delivered' | 'muted' | 'error' | null;
  nowMs?: number;
} = {}): ServiceStateResponse => ({
  forecast: {
    snapshot: overrides.expired
      ? null
      : {
        updatedAtMs: BASE_TIME,
        p24: overrides.p24 ?? 30,
        p48: overrides.p48 ?? 50,
        announcement: overrides.announcement ?? null,
      },
    stale: false,
    expired: overrides.expired ?? false,
    ageMs: overrides.expired ? null : 0,
    reason: null,
    nowMs: overrides.nowMs ?? BASE_TIME,
  },
  settings: {
    ...DEFAULT_ALERT_SETTINGS,
    ...(overrides.threshold !== undefined ? { threshold: overrides.threshold } : {}),
  },
  alertState: {
    latched48h: false,
    latched24h: false,
    lastNotifiedAtMs: overrides.lastNotifiedAtMs ?? null,
    lastDeliveryStatus: overrides.lastDeliveryStatus ?? null,
  },
});

let activeServer: Server | undefined;
afterEach(async () => {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer!.close(() => resolve()));
    activeServer = undefined;
  }
});

describe('Wave 2: manifest validation (contributes.settings + contributes.waits)', () => {
  test('contributes.settings conforms strictly to OpenChamber main settings-schemas.ts rules', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'));
    const PANEL_ID = /^[a-z][a-z0-9-]*$/;
    const settingLabel = z.string().trim().min(1).max(120);
    const settingBase = {
      id: z.string().regex(PANEL_ID).max(64).refine((id) => id !== 'constructor' && id !== 'prototype'),
      label: settingLabel,
      description: z.string().trim().min(1).max(500).optional(),
    };
    const settingField = z.discriminatedUnion('type', [
      z.object({ ...settingBase, type: z.literal('text'), secret: z.literal(true).optional(), default: z.string().max(2000).optional() }).strict(),
      z.object({ ...settingBase, type: z.literal('boolean'), default: z.boolean().optional() }).strict(),
      z.object({
        ...settingBase,
        type: z.literal('select'),
        options: z.array(z.object({ value: settingLabel, label: settingLabel }).strict()).min(1).max(50),
        default: settingLabel.optional(),
      }).strict(),
    ]).refine((field) => {
      if (field.type === 'text') return !field.secret || field.default === undefined;
      if (field.type !== 'select') return true;
      const values = new Set(field.options.map((o) => o.value));
      return values.size === field.options.length && (field.default === undefined || values.has(field.default));
    });
    const settingsSectionsSchema = z.array(z.object({
      title: settingLabel,
      fields: z.array(settingField).min(1).max(32),
    }).strict()).min(1).max(8).refine((sections) => {
      const ids = sections.flatMap((s) => s.fields.map((f) => f.id));
      return ids.length <= 64 && ids.length === new Set(ids).size;
    });

    const parsedSettings = settingsSectionsSchema.safeParse(pkg.openchamber.contributes.settings);
    expect(parsedSettings.success).toBe(true);
    expect(pkg.openchamber.contributes.settings[0].title).toBe('Reset alerts');
    expect(pkg.openchamber.contributes.settings[0].fields.map((f: { id: string }) => f.id)).toEqual([
      NATIVE_SETTING_IDS.enabled,
      NATIVE_SETTING_IDS.threshold,
      NATIVE_SETTING_IDS.globalReset,
      NATIVE_SETTING_IDS.bankedGrant,
      NATIVE_SETTING_IDS.timeZone,
    ]);

    // Verify all other manifest fields (including contributes.waits & wake capability) pass SDK 2.11.0 parseManifestJson.
    const withoutSettings = structuredClone(pkg);
    delete withoutSettings.openchamber.contributes.settings;
    const manifestResult = parseManifestJson(JSON.stringify(withoutSettings));
    expect(manifestResult.ok).toBe(true);
    if (manifestResult.ok) {
      const caps = requestedGuestCapabilities(manifestResult.manifest.contributes);
      expect(caps).toContain('notify');
      expect(caps).toContain('service');
      expect(caps).toContain('wake');
      const waitDef = manifestResult.manifest.contributes.waits?.[0];
      expect(waitDef?.id).toBe(WAIT_RESET_WINDOW_ID);
      expect(waitDef?.interval).toBe(300000);
      expect(waitDef?.stop).toBe(true);
      const argsCheck = waitArgsSchema(waitDef?.params);
      expect(argsCheck.safeParse({ minChance24h: 80, minChance48h: 90, onAnnouncement: true }).success).toBe(true);
    }
  });
});

describe('Wave 2: tap-to-open alert highlight banner and test notification copy', () => {
  test('highlights recent delivered alerts within 60 minutes, hides expired/muted alerts, and highlights active announcements', () => {
    const at10m = BASE_TIME + 10 * 60_000;

    // 1. Recent delivered alert with elevated 24h odds -> warning highlight with relative + UTC time.
    const high24 = buildTopAlertHighlight(
      makeState({ p24: 85, p48: 92, threshold: 80, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'delivered', nowMs: at10m }),
      at10m,
      'en',
    );
    expect(high24).not.toBeNull();
    expect(high24?.tone).toBe('warning');
    expect(high24?.title).toContain('85%');
    expect(high24?.body).toContain('Dec 16, 12:00 UTC');
    expect(high24?.body).toContain('92%');
    expect(high24?.coversAnnouncement).toBe(false);

    // Localized relative time differs in pt-BR while keeping UTC timestamp intact.
    const high24Pt = buildTopAlertHighlight(
      makeState({ p24: 85, p48: 92, threshold: 80, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'delivered', nowMs: at10m }),
      at10m,
      'pt-BR',
    );
    expect(high24Pt?.body).toContain('Dec 16, 12:00 UTC');
    expect(high24Pt?.body).not.toBe(high24?.body);

    // 2. Recent delivered alert below threshold (e.g. test notification) -> info highlight.
    const recentInfo = buildTopAlertHighlight(
      makeState({ p24: 15, p48: 25, threshold: 80, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'delivered', nowMs: at10m }),
      at10m,
      'en',
    );
    expect(recentInfo?.tone).toBe('info');
    expect(recentInfo?.title).toBe('Recent alert delivered');

    // 3. Past 60-minute window -> hidden.
    const tooOld = buildTopAlertHighlight(
      makeState({
        p24: 85,
        p48: 92,
        lastNotifiedAtMs: BASE_TIME,
        lastDeliveryStatus: 'delivered',
        nowMs: BASE_TIME + RECENT_ALERT_WINDOW_MS + 1,
      }),
      BASE_TIME + RECENT_ALERT_WINDOW_MS + 1,
      'en',
    );
    expect(tooOld).toBeNull();

    // 4. Muted or error delivery status -> hidden.
    expect(buildTopAlertHighlight(
      makeState({ lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'muted', nowMs: at10m }),
      at10m,
      'en',
    )).toBeNull();
    expect(buildTopAlertHighlight(
      makeState({ lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'error', nowMs: at10m }),
      at10m,
      'en',
    )).toBeNull();

    // 5. Active Global reset announcement -> warning highlight covering announcement.
    const globalHighlight = buildTopAlertHighlight(
      makeState({
        announcement: { kind: 'global', deadlineMs: DEADLINE, replacesOdds: true },
        lastNotifiedAtMs: BASE_TIME,
        lastDeliveryStatus: 'delivered',
        nowMs: at10m,
      }),
      at10m,
      'en',
    );
    expect(globalHighlight?.tone).toBe('warning');
    expect(globalHighlight?.title).toBe('Global reset announced');
    expect(globalHighlight?.body).toContain('Expected by Dec 16, 22:00 UTC');
    expect(globalHighlight?.body).toContain('Alert delivered');
    expect(globalHighlight?.coversAnnouncement).toBe(true);

    // 6. Active Banked grant announcement without recent alert -> info highlight with eligibility note.
    const bankedHighlight = buildTopAlertHighlight(
      makeState({
        announcement: { kind: 'banked', deadlineMs: DEADLINE, replacesOdds: false },
        nowMs: at10m,
      }),
      at10m,
      'en',
    );
    expect(bankedHighlight?.tone).toBe('info');
    expect(bankedHighlight?.title).toBe('Banked reset grant announced');
    expect(bankedHighlight?.body).toContain('Eligibility varies by account');
    expect(bankedHighlight?.coversAnnouncement).toBe(true);

    // 7. Overdue announcement without recent alert -> hidden (card handles Awaiting confirmation).
    expect(buildTopAlertHighlight(
      makeState({
        announcement: { kind: 'global', deadlineMs: DEADLINE, replacesOdds: true },
        nowMs: DEADLINE + 60_000,
      }),
      DEADLINE + 60_000,
      'en',
    )).toBeNull();
  });

  test('test notification copy mentions tapping opens the Forecast page on OpenChamber 2.11.1+', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-test-copy-'));
    try {
      const sent: GuestNotifyRequest[] = [];
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => BASE_TIME,
      });
      const res = await store.sendTestNotification();
      expect(res.delivered).toBe(true);
      expect(sent[0].body).toContain('Tap to open the Forecast page on OpenChamber 2.11.1+');
      expect(sent[0].body).toContain('codex-reset.com');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2: native quick settings reconciliation', () => {
  test('reconciles changed native fields while preserving fine-grained custom thresholds and page-only toggles', () => {
    const customPageSettings = {
      ...DEFAULT_ALERT_SETTINGS,
      threshold: 73,
      notify48h: false,
      notify24h: true,
    };

    // Initial read with manifest defaults must NOT overwrite custom 73% threshold or page toggles.
    const first = reconcileNativeSettings(customPageSettings, null, {
      'alerts-enabled': 'true',
      'alert-threshold': '80',
      'alert-global-reset': 'true',
      'alert-banked-grant': 'true',
    });
    expect(first.changed).toBe(false);
    expect(first.nextSettings).toEqual(customPageSettings);
    expect(first.nextBaseline).toEqual(DEFAULT_NATIVE_QUICK_SETTINGS);

    // User changes alert-threshold to "60" and disables banked grant in Settings -> Extensions.
    const second = reconcileNativeSettings(first.nextSettings, first.nextBaseline, {
      'alerts-enabled': 'true',
      'alert-threshold': '60',
      'alert-global-reset': 'true',
      'alert-banked-grant': 'false',
    });
    expect(second.changed).toBe(true);
    expect(second.nextSettings.threshold).toBe(60);
    expect(second.nextSettings.notifyBankedGrant).toBe(false);
    expect(second.nextSettings.notify48h).toBe(false);
    expect(second.nextSettings.notify24h).toBe(true);

    // User saves a fine-grained 77% on the Forecast page; subsequent reads with unchanged native "60" preserve 77%.
    const afterPageSave = { ...second.nextSettings, threshold: 77 };
    const third = reconcileNativeSettings(afterPageSave, second.nextBaseline, {
      'alerts-enabled': 'true',
      'alert-threshold': '60',
      'alert-global-reset': 'true',
      'alert-banked-grant': 'false',
    });
    expect(third.changed).toBe(false);
    expect(third.nextSettings.threshold).toBe(77);

    // Invalid wire values are safely ignored.
    const invalid = reconcileNativeSettings(afterPageSave, third.nextBaseline, {
      'alerts-enabled': 'maybe',
      'alert-threshold': '55',
      'alert-global-reset': '1',
      'alert-banked-grant': '',
    });
    expect(invalid.changed).toBe(false);
    expect(invalid.nextSettings).toEqual(afterPageSave);
  });

  test('runtime reconciles native settings across restarts, emits updates, respects concurrent saves, and fails closed on unreadable storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-native-rt-'));
    const settingsFile = join(dir, 'alert-settings.json');
    try {
      // Seed custom persisted page settings (threshold 73%, notify48h false).
      writeFileSync(
        settingsFile,
        JSON.stringify({ ...DEFAULT_ALERT_SETTINGS, threshold: 73, notify48h: false }),
        { mode: 0o600 },
      );

      let nativeWire: Record<string, string> = {
        'alerts-enabled': 'true',
        'alert-threshold': '80',
        'alert-global-reset': 'true',
        'alert-banked-grant': 'true',
      };
      const emitted: Array<{ topic: string; data: JsonValue | undefined }> = [];

      const makeHost = (readSettingsFn: () => Promise<Record<string, string>>): ForecastServiceHost => ({
        notify: async () => ({ delivered: true }),
        emit: async (topic, data) => { emitted.push({ topic, data }); return { delivered: true }; },
        needsConfiguration: async () => ({ saved: true }),
        readLocale: async () => 'en',
        readSettings: readSettingsFn,
      });

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: makeHost(async () => ({ ...nativeWire })),
        now: () => BASE_TIME,
        fetch: async () => Response.json(forecastPayload(BASE_TIME, 20, 40)),
      });
      await runtime.flushNativeSettings();
      await runtime.flushEmits();

      // Default native values preserved custom 73% and emitted nothing.
      expect(runtime.alertStore.getSettings().threshold).toBe(73);
      expect(emitted).toHaveLength(0);
      expect(statSync(join(dir, 'native-settings-baseline.json')).mode & 0o777).toBe(0o600);

      // User changes native threshold to "60" and turns alerts off -> reconciles and emits forecast-updated.
      nativeWire = {
        'alerts-enabled': 'false',
        'alert-threshold': '60',
        'alert-global-reset': 'true',
        'alert-banked-grant': 'true',
      };
      await runtime.refreshNativeSettings();
      await runtime.flushEmits();
      expect(runtime.alertStore.getSettings().threshold).toBe(60);
      expect(runtime.alertStore.getSettings().enabled).toBe(false);
      expect(runtime.alertStore.getSettings().notify48h).toBe(false);
      expect(emitted).toHaveLength(1);
      expect(parseServiceStateResponse(emitted[0].data)?.settings.threshold).toBe(60);

      // User re-enables and sets fine-grained 73% on the Forecast page, then service restarts.
      await runtime.handlers.saveSettings({ ...runtime.alertStore.getSettings(), enabled: true, threshold: 73 });
      const restarted = createServiceRuntime({
        dataDir: dir,
        serviceHost: makeHost(async () => ({ ...nativeWire })),
        now: () => BASE_TIME + 60_000,
        fetch: async () => Response.json(forecastPayload(BASE_TIME + 60_000, 20, 40)),
      });
      await restarted.flushNativeSettings();
      // Baseline persisted across restart keeps 73% & enabled: true intact!
      expect(restarted.alertStore.getSettings().threshold).toBe(73);
      expect(restarted.alertStore.getSettings().enabled).toBe(true);

      // Stalled readSettings() never blocks saveSettings, and stale readSettings() cannot overwrite concurrent save.
      let releaseStalled!: (value: Record<string, string>) => void;
      const stalledRuntime = createServiceRuntime({
        dataDir: dir,
        serviceHost: makeHost(() => new Promise((resolve) => { releaseStalled = resolve; })),
        now: () => BASE_TIME + 120_000,
        fetch: async () => Response.json(forecastPayload(BASE_TIME + 120_000, 20, 40)),
      });
      const saved = await stalledRuntime.handlers.saveSettings({
        ...stalledRuntime.alertStore.getSettings(),
        threshold: 84,
      });
      expect(saved.settings.threshold).toBe(84);
      releaseStalled({ ...nativeWire, 'alert-threshold': '90' });
      await stalledRuntime.flushNativeSettings();
      expect(stalledRuntime.alertStore.getSettings().threshold).toBe(84);

      // Unreadable alert storage fails closed and does not apply native settings.
      chmodSync(settingsFile, 0o000);
      const lockedRuntime = createServiceRuntime({
        dataDir: dir,
        serviceHost: makeHost(async () => ({ ...nativeWire, 'alert-threshold': '90' })),
        now: () => BASE_TIME + 180_000,
        fetch: async () => Response.json(forecastPayload(BASE_TIME + 180_000, 20, 40)),
      });
      await lockedRuntime.flushNativeSettings();
      expect(lockedRuntime.alertStore.isStorageHealthy()).toBe(false);
    } finally {
      try { chmodSync(settingsFile, 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('empty native settings from older hosts leaves settings untouched without creating baseline file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-native-empty-'));
    try {
      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async () => ({ saved: true }),
          readSettings: async () => ({}),
        },
        now: () => BASE_TIME,
        fetch: async () => Response.json(forecastPayload(BASE_TIME, 20, 40)),
      });
      await runtime.flushNativeSettings();
      expect(existsSync(join(dir, 'native-settings-baseline.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2: agent wait source lifecycle (reset-window)', () => {
  test('validates start params, updates pending labels, fires with plain-data summary, stops cleanly, and reuses rate limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-waits-'));
    try {
      let time = BASE_TIME;
      let fetchCalls = 0;
      let responseFactory: () => Response = () => Response.json(forecastPayload(time, 64, 72));

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async () => ({ saved: true }),
          readLocale: async () => 'en',
        },
        now: () => time,
        fetch: async () => {
          fetchCalls += 1;
          return responseFactory();
        },
      });

      activeServer = createService('secret', runtime.handlers);
      await new Promise<void>((resolve) => activeServer!.listen(0, '127.0.0.1', resolve));
      const address = activeServer.address();
      if (!address || typeof address === 'string') throw new Error('missing address');
      const url = `http://127.0.0.1:${address.port}`;
      const auth = { authorization: 'Bearer secret' };

      const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
        fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

      // Auth, Origin, and wire version checks.
      expect((await post(WAITS_START_PATH, {}, { authorization: 'Bearer wrong' })).status).toBe(401);
      expect((await post(WAITS_START_PATH, {}, { ...auth, origin: 'https://evil.example' })).status).toBe(403);
      expect((await post(WAITS_START_PATH, { v: 99, requestId: 'bad' })).status).toBe(400);
      expect((await post(WAITS_CHECK_PATH, { v: 99, requestId: 'bad' })).status).toBe(400);
      expect((await post(WAITS_STOP_PATH, { v: 99, requestId: 'bad' })).status).toBe(400);

      // Invalid args refused cleanly with valid waitStartResultSchema.
      for (const badArgs of [
        {},
        { onAnnouncement: false },
        { minChance24h: 0 },
        { minChance48h: 101 },
        { minChance24h: 65.5 },
      ]) {
        const badResp = await post(WAITS_START_PATH, {
          v: 1,
          requestId: 's-bad',
          wait: { id: 'w-bad', type: WAIT_RESET_WINDOW_ID, args: badArgs, session: { id: 'ses_1', directory: null } },
        });
        expect(badResp.status).toBe(200);
        const body = await badResp.json();
        expect(waitStartResultSchema.safeParse(body).success).toBe(true);
        expect(body.ok).toBe(false);
      }

      // Unknown wait type refused cleanly.
      const unknownResp = await post(WAITS_START_PATH, {
        v: 1,
        requestId: 's-unk',
        wait: { id: 'w-unk', type: 'other-wait', args: { minChance24h: 80 }, session: { id: 'ses_1', directory: null } },
      });
      expect(unknownResp.status).toBe(200);
      expect((await unknownResp.json()).ok).toBe(false);

      // Start two waits: w1 targets 24h >= 80%, w2 targets 48h >= 75%.
      const start1 = await (await post(WAITS_START_PATH, {
        v: 1,
        requestId: 's1',
        wait: { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, session: { id: 'ses_1', directory: '/repo' } },
      })).json();
      expect(waitStartResultSchema.safeParse(start1).success).toBe(true);
      expect(start1.ok).toBe(true);

      const start2 = await (await post(WAITS_START_PATH, {
        v: 1,
        requestId: 's2',
        wait: { id: 'w2', type: WAIT_RESET_WINDOW_ID, args: { minChance48h: 75 }, session: { id: 'ses_2', directory: null } },
      })).json();
      expect(waitStartResultSchema.safeParse(start2).success).toBe(true);
      expect(start2.ok).toBe(true);
      expect(runtime.waitHandler.getActiveCount()).toBe(2);
      expect(fetchCalls).toBe(0);

      // Check batch of 2 waits -> triggers ONLY 1 upstream fetch (64% / 72%), updates live pending labels!
      const check1 = await (await post(WAITS_CHECK_PATH, {
        v: 1,
        requestId: 'c1',
        waits: [
          { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, state: start1.state },
          { id: 'w2', type: WAIT_RESET_WINDOW_ID, args: { minChance48h: 75 }, state: start2.state },
        ],
      })).json();
      expect(fetchCalls).toBe(1);
      expect(waitCheckResultSchema.safeParse(check1).success).toBe(true);
      for (const entry of check1.results) {
        expect(waitCheckOutcomeSchema.safeParse(entry).success).toBe(true);
      }
      expect(check1.results[0]).toMatchObject({ id: 'w1', fired: false, label: 'Codex 24h: 64% (target 80%)' });
      expect(check1.results[1]).toMatchObject({ id: 'w2', fired: false, label: 'Codex 48h: 72% (target 75%)' });

      // Second check within 60s cooldown reuses cached forecast with ZERO additional upstream calls!
      time += 20_000;
      const checkCooldown = await (await post(WAITS_CHECK_PATH, {
        v: 1,
        requestId: 'c2',
        waits: [
          { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, state: check1.results[0].state },
        ],
      })).json();
      expect(fetchCalls).toBe(1);
      expect(checkCooldown.results[0]).toMatchObject({ id: 'w1', fired: false });

      // Stop w2 explicitly via POST /waits/stop.
      const stopResp = await post(WAITS_STOP_PATH, {
        v: 1,
        requestId: 'stop-2',
        wait: { id: 'w2', type: WAIT_RESET_WINDOW_ID, args: { minChance48h: 75 }, state: check1.results[1].state },
      });
      expect(stopResp.status).toBe(200);
      expect(runtime.waitHandler.hasActiveWait('w2')).toBe(false);
      expect(runtime.waitHandler.hasActiveWait('w1')).toBe(true);

      // Rate-limited upstream (429 Retry-After: 300) -> marks stale, NEVER fires, honors Retry-After!
      time += 60_000;
      responseFactory = () => new Response(null, { status: 429, headers: { 'retry-after': '300' } });
      const checkOutage = await (await post(WAITS_CHECK_PATH, {
        v: 1,
        requestId: 'c3',
        waits: [
          { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 60 }, state: check1.results[0].state },
        ],
      })).json();
      expect(fetchCalls).toBe(2);
      expect(checkOutage.results[0].fired).toBe(false);
      expect(checkOutage.results[0].label).toContain('stale');

      // Still inside 300s Retry-After window -> no upstream call!
      time += 120_000;
      await post(WAITS_CHECK_PATH, {
        v: 1,
        requestId: 'c4',
        waits: [
          { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, state: checkOutage.results[0].state },
        ],
      });
      expect(fetchCalls).toBe(2);

      // Retry-After expires and odds reach 84% / 92% -> w1 fires with plain-data summary!
      time += 180_000;
      responseFactory = () => Response.json(forecastPayload(time, 84, 92));
      const checkFired = await (await post(WAITS_CHECK_PATH, {
        v: 1,
        requestId: 'c5',
        waits: [
          { id: 'w1', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, state: checkOutage.results[0].state },
        ],
      })).json();
      expect(fetchCalls).toBe(3);
      expect(waitCheckOutcomeSchema.safeParse(checkFired.results[0]).success).toBe(true);
      expect(checkFired.results[0].fired).toBe(true);
      expect(checkFired.results[0].summary).toContain('Next 24h 84%');
      expect(checkFired.results[0].summary).toContain('codex-reset.com');
      expect(checkFired.results[0].summary).not.toMatch(/[<>]/);
      expect(runtime.waitHandler.hasActiveWait('w1')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fires on active announcement when subscribed and silently completes (complete: true) when wait condition becomes inapplicable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-waits-complete-'));
    try {
      let time = BASE_TIME;
      let payload: Record<string, unknown> = forecastPayload(time, 30, 50);

      const runtime = createServiceRuntime({
        dataDir: dir,
        serviceHost: {
          notify: async () => ({ delivered: true }),
          emit: async () => ({ delivered: true }),
          needsConfiguration: async () => ({ saved: true }),
        },
        now: () => time,
        fetch: async () => Response.json(payload),
      });

      // Seed initial observation so baseline lastResetAtMs = PREV_RESET is known.
      await runtime.handlers.readUsage();
      await runtime.flushAlerts();

      // Start 3 waits:
      // - wAnn: watches announcements (onAnnouncement: true)
      // - wOddsOnly: watches 24h >= 80% ONLY (onAnnouncement: false)
      // - wResetCycle: watches 48h >= 90% ONLY
      const sAnn = await runtime.handlers.waitStart({
        v: 1, requestId: 'a1', wait: { id: 'wAnn', type: WAIT_RESET_WINDOW_ID, args: { onAnnouncement: true }, session: { id: 's1', directory: null } },
      });
      const sOdds = await runtime.handlers.waitStart({
        v: 1, requestId: 'a2', wait: { id: 'wOddsOnly', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, session: { id: 's1', directory: null } },
      });
      const sCycle = await runtime.handlers.waitStart({
        v: 1, requestId: 'a3', wait: { id: 'wResetCycle', type: WAIT_RESET_WINDOW_ID, args: { minChance48h: 90 }, session: { id: 's1', directory: null } },
      });
      expect(sAnn.ok && sOdds.ok && sCycle.ok).toBe(true);
      if (!sAnn.ok || !sOdds.ok || !sCycle.ok) throw new Error('start failed');

      // 1. Active Global reset announcement replaces odds -> wAnn fires, wOddsOnly completes silently!
      time += 60_000;
      payload = globalAnnouncementPayload(time, 90, 95);
      const checkAnn = await runtime.handlers.waitCheck({
        v: 1,
        requestId: 'chk-ann',
        waits: [
          { id: 'wAnn', type: WAIT_RESET_WINDOW_ID, args: { onAnnouncement: true }, state: sAnn.state ?? null },
          { id: 'wOddsOnly', type: WAIT_RESET_WINDOW_ID, args: { minChance24h: 80 }, state: sOdds.state ?? null },
        ],
      });
      expect(waitCheckResultSchema.safeParse(checkAnn).success).toBe(true);
      for (const entry of checkAnn.results) {
        expect(waitCheckOutcomeSchema.safeParse(entry).success).toBe(true);
      }
      expect(checkAnn.results[0]).toMatchObject({ id: 'wAnn', fired: true });
      if ('summary' in checkAnn.results[0]) {
        expect(checkAnn.results[0].summary).toContain('Global reset');
        expect(checkAnn.results[0].summary).toContain('Dec 16, 22:00 UTC');
      }
      expect(checkAnn.results[1]).toEqual({ id: 'wOddsOnly', complete: true });

      // 2. Confirmed reset advances last_reset_at past baseline -> wResetCycle completes silently!
      time = NEXT_RESET + 60_000;
      payload = forecastPayload(time, 10, 20, { last_reset_at: new Date(NEXT_RESET).toISOString() });
      const checkReset = await runtime.handlers.waitCheck({
        v: 1,
        requestId: 'chk-reset',
        waits: [
          { id: 'wResetCycle', type: WAIT_RESET_WINDOW_ID, args: { minChance48h: 90 }, state: sCycle.state ?? null },
        ],
      });
      expect(waitCheckOutcomeSchema.safeParse(checkReset.results[0]).success).toBe(true);
      expect(checkReset.results[0]).toEqual({ id: 'wResetCycle', complete: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
