import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuestNotifyRequest, GuestNotifyResult } from '@openchamber/sdk';
import {
  DEFAULT_ALERT_SETTINGS,
  parseAlertSettings,
  sameAlertSettings,
  type AlertSettings,
} from '../src/alerts-contract';
import {
  EMPTY_ALERT_STATE,
  TAG_BANKED_GRANT,
  TAG_RESET_IMMINENT,
  TAG_TEST,
  createAlertStore,
  parseAlertState,
  planNotifications,
  reconcileStateForSettingsChange,
} from '../src/alerts';
import { createForecastController } from '../src/cache';
import type { ForecastObservation } from '../src/forecast';

const BASE_TIME = Date.parse('2026-12-16T12:00:00.000Z');
const PREV_RESET = Date.parse('2026-12-10T07:00:00.000Z');
const NEXT_RESET = Date.parse('2026-12-17T07:00:00.000Z');
const DEADLINE = Date.parse('2026-12-16T22:00:00.000Z');

const obs = (over: {
  updatedAtMs?: number;
  p24?: number;
  p48?: number;
  announcement?: ForecastObservation['snapshot']['announcement'];
  lastResetAtMs?: number | null;
  announcementKey?: string | null;
} = {}): ForecastObservation => ({
  snapshot: {
    updatedAtMs: over.updatedAtMs ?? BASE_TIME,
    p24: over.p24 ?? 20,
    p48: over.p48 ?? 40,
    announcement: over.announcement ?? null,
  },
  lastResetAtMs: over.lastResetAtMs === undefined ? PREV_RESET : over.lastResetAtMs,
  announcementKey: over.announcementKey ?? null,
});

describe('alert settings & state validation', () => {
  test('validates strict alert settings shape and 1..100 integer threshold', () => {
    expect(parseAlertSettings(DEFAULT_ALERT_SETTINGS)).toEqual(DEFAULT_ALERT_SETTINGS);
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 1 })?.threshold).toBe(1);
    expect(parseAlertSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 100 })?.threshold).toBe(100);
    expect(sameAlertSettings(DEFAULT_ALERT_SETTINGS, { ...DEFAULT_ALERT_SETTINGS })).toBe(true);
    expect(sameAlertSettings(DEFAULT_ALERT_SETTINGS, { ...DEFAULT_ALERT_SETTINGS, threshold: 75 })).toBe(false);

    for (const invalid of [
      null,
      {},
      { ...DEFAULT_ALERT_SETTINGS, threshold: 0 },
      { ...DEFAULT_ALERT_SETTINGS, threshold: 101 },
      { ...DEFAULT_ALERT_SETTINGS, threshold: 79.5 },
      { ...DEFAULT_ALERT_SETTINGS, threshold: '80' },
      { ...DEFAULT_ALERT_SETTINGS, enabled: 'yes' },
      { ...DEFAULT_ALERT_SETTINGS, extra: true },
    ]) {
      expect(parseAlertSettings(invalid)).toBeNull();
    }
  });

  test('validates alert state strictly', () => {
    expect(parseAlertState(EMPTY_ALERT_STATE)).toEqual(EMPTY_ALERT_STATE);
    expect(parseAlertState({ ...EMPTY_ALERT_STATE, extra: 1 })).toBeNull();
    expect(parseAlertState({ ...EMPTY_ALERT_STATE, lastDeliveryStatus: 'bad' })).toBeNull();
  });
});

describe('planNotifications', () => {
  test('fires 48h alert at default 80% threshold, escalates to 24h on shared tag, and deduplicates', () => {
    // Below threshold -> no alert.
    const quiet = planNotifications(obs({ p24: 40, p48: 79 }), DEFAULT_ALERT_SETTINGS, EMPTY_ALERT_STATE, BASE_TIME);
    expect(quiet.notifications).toHaveLength(0);

    // 48h crosses 80% -> 48h alert fires.
    const plan48 = planNotifications(obs({ p24: 55, p48: 82 }), DEFAULT_ALERT_SETTINGS, quiet.nextState, BASE_TIME);
    expect(plan48.notifications).toHaveLength(1);
    expect(plan48.notifications[0].request.tag).toBe(TAG_RESET_IMMINENT);
    expect(plan48.notifications[0].request.title).toBe('Reset likely within 48h (82%)');
    expect(plan48.notifications[0].request.body).toContain('Next 48h: 82%');
    expect(plan48.notifications[0].request.body).toContain('Next 24h: 55%');
    expect(plan48.notifications[0].request.body).toContain('codex-reset.com');

    const after48 = plan48.notifications[0].onDelivered(plan48.nextState);
    expect(after48.latched48h).toBe(true);
    expect(after48.latched24h).toBe(false);

    // Staying above threshold does not re-fire 48h.
    const still48 = planNotifications(obs({ p24: 70, p48: 88 }), DEFAULT_ALERT_SETTINGS, after48, BASE_TIME + 60_000);
    expect(still48.notifications).toHaveLength(0);

    // 24h crosses 80% -> escalates to 24h alert on same tag.
    const plan24 = planNotifications(obs({ p24: 84, p48: 95 }), DEFAULT_ALERT_SETTINGS, still48.nextState, BASE_TIME + 120_000);
    expect(plan24.notifications).toHaveLength(1);
    expect(plan24.notifications[0].request.tag).toBe(TAG_RESET_IMMINENT);
    expect(plan24.notifications[0].request.title).toBe('Reset likely within 24h (84%)');

    const after24 = plan24.notifications[0].onDelivered(plan24.nextState);
    expect(after24.latched24h).toBe(true);
    expect(after24.latched48h).toBe(true);

    // Subsequent polls stay quiet.
    const repeat = planNotifications(obs({ p24: 91, p48: 98 }), DEFAULT_ALERT_SETTINGS, after24, BASE_TIME + 180_000);
    expect(repeat.notifications).toHaveLength(0);
  });

  test('simultaneous 24h and 48h crossing emits only one 24h notification and latches both windows', () => {
    const plan = planNotifications(obs({ p24: 85, p48: 92 }), DEFAULT_ALERT_SETTINGS, EMPTY_ALERT_STATE, BASE_TIME);
    expect(plan.notifications).toHaveLength(1);
    expect(plan.notifications[0].request.title).toBe('Reset likely within 24h (85%)');
    const delivered = plan.notifications[0].onDelivered(plan.nextState);
    expect(delivered.latched24h).toBe(true);
    expect(delivered.latched48h).toBe(true);

    // Even if 24h is later disabled or stays high, 48h does not fire redundantly.
    const next = planNotifications(obs({ p24: 86, p48: 93 }), DEFAULT_ALERT_SETTINGS, delivered, BASE_TIME + 60_000);
    expect(next.notifications).toHaveLength(0);
  });

  test('applies inclusive 10-point hysteresis (including thresholds <= 10%) and unlocks on confirmed reset advance', () => {
    const latched = { ...EMPTY_ALERT_STATE, lastResetAtMs: PREV_RESET, latched48h: true, latched24h: true };

    // Drop to 71% (9 points below 80%) stays latched.
    const aboveFloor = planNotifications(obs({ p24: 71, p48: 71 }), DEFAULT_ALERT_SETTINGS, latched, BASE_TIME);
    expect(aboveFloor.nextState.latched48h).toBe(true);
    expect(aboveFloor.nextState.latched24h).toBe(true);

    // Drop to 70% (exact 10-point hysteresis floor = 80 - 10) re-arms both windows.
    const atFloor = planNotifications(obs({ p24: 70, p48: 70 }), DEFAULT_ALERT_SETTINGS, aboveFloor.nextState, BASE_TIME);
    expect(atFloor.nextState.latched48h).toBe(false);
    expect(atFloor.nextState.latched24h).toBe(false);

    // Rising back to 80% fires again.
    const refired = planNotifications(obs({ p24: 50, p48: 80 }), DEFAULT_ALERT_SETTINGS, atFloor.nextState, BASE_TIME);
    expect(refired.notifications).toHaveLength(1);
    expect(refired.notifications[0].request.title).toContain('48h (80%)');

    // Low threshold (<= 10%) clamps re-arm floor to 0% and re-arms inclusively at 0%.
    const lowSettings: AlertSettings = { ...DEFAULT_ALERT_SETTINGS, threshold: 10 };
    const lowStillLatched = planNotifications(obs({ p24: 1, p48: 1 }), lowSettings, latched, BASE_TIME);
    expect(lowStillLatched.nextState.latched48h).toBe(true);
    expect(lowStillLatched.nextState.latched24h).toBe(true);
    const lowRearmed = planNotifications(obs({ p24: 0, p48: 0 }), lowSettings, lowStillLatched.nextState, BASE_TIME);
    expect(lowRearmed.nextState.latched48h).toBe(false);
    expect(lowRearmed.nextState.latched24h).toBe(false);

    // Confirmed reset advancing last_reset_at unlocks even without dropping below hysteresis floor.
    const unlocked = planNotifications(
      obs({ p24: 81, p48: 90, lastResetAtMs: NEXT_RESET }),
      DEFAULT_ALERT_SETTINGS,
      { ...latched, notifiedGlobalKey: 'global:1:2' },
      BASE_TIME,
    );
    expect(unlocked.nextState.lastResetAtMs).toBe(NEXT_RESET);
    expect(unlocked.nextState.notifiedGlobalKey).toBeNull();
    expect(unlocked.notifications).toHaveLength(1);
    expect(unlocked.notifications[0].request.title).toContain('24h (81%)');
  });

  test('notifies once per active Global reset and Banked grant announcement and ignores overdue ones', () => {
    const globalObs = obs({
      p24: 90,
      p48: 95,
      announcement: { kind: 'global', deadlineMs: DEADLINE, replacesOdds: true },
      announcementKey: `global:${BASE_TIME}:${DEADLINE}`,
    });
    const utcSettings: AlertSettings = { ...DEFAULT_ALERT_SETTINGS, timeZone: 'UTC' };
    const planGlobal = planNotifications(globalObs, utcSettings, EMPTY_ALERT_STATE, BASE_TIME);
    expect(planGlobal.notifications).toHaveLength(1);
    expect(planGlobal.notifications[0].request.tag).toBe(TAG_RESET_IMMINENT);
    expect(planGlobal.notifications[0].request.title).toBe('Global reset announced');
    expect(planGlobal.notifications[0].request.body).toContain('Expected by Dec 16, 22:00 UTC');

    const afterGlobal = planGlobal.notifications[0].onDelivered(planGlobal.nextState);
    expect(planNotifications(globalObs, DEFAULT_ALERT_SETTINGS, afterGlobal, BASE_TIME + 60_000).notifications).toHaveLength(0);

    // Overdue announcement does not fire.
    expect(planNotifications(globalObs, DEFAULT_ALERT_SETTINGS, EMPTY_ALERT_STATE, DEADLINE + 1).notifications).toHaveLength(0);

    // Banked grant with replacesOdds=false fires on its own tag alongside odds if threshold crossed.
    const bankedObs = obs({
      p24: 20,
      p48: 85,
      announcement: { kind: 'banked', deadlineMs: DEADLINE, replacesOdds: false },
      announcementKey: `banked:${BASE_TIME}:${DEADLINE}`,
    });
    const planBanked = planNotifications(bankedObs, DEFAULT_ALERT_SETTINGS, EMPTY_ALERT_STATE, BASE_TIME);
    expect(planBanked.notifications.map((n) => n.request.tag)).toEqual([TAG_RESET_IMMINENT, TAG_BANKED_GRANT]);
    expect(planBanked.notifications[1].request.title).toBe('Banked reset grant announced');
  });

  test('respects master enabled switch, per-alert toggles, and threshold reconciliation', () => {
    const disabled: AlertSettings = { ...DEFAULT_ALERT_SETTINGS, enabled: false };
    expect(planNotifications(obs({ p24: 95, p48: 99 }), disabled, EMPTY_ALERT_STATE, BASE_TIME).notifications).toHaveLength(0);

    const only48: AlertSettings = { ...DEFAULT_ALERT_SETTINGS, notify24h: false, threshold: 60 };
    const plan48 = planNotifications(obs({ p24: 75, p48: 80 }), only48, EMPTY_ALERT_STATE, BASE_TIME);
    expect(plan48.notifications).toHaveLength(1);
    expect(plan48.notifications[0].request.title).toBe('Reset likely within 48h (80%)');

    // Raising threshold above current cached odds re-arms the latch.
    const reconciled = reconcileStateForSettingsChange(
      { ...EMPTY_ALERT_STATE, latched48h: true, latched24h: true },
      { ...DEFAULT_ALERT_SETTINGS, threshold: 90 },
      { updatedAtMs: BASE_TIME, p24: 50, p48: 85, announcement: null },
    );
    expect(reconciled.latched48h).toBe(false);
    expect(reconciled.latched24h).toBe(false);
  });
});

describe('createAlertStore & controller integration', () => {
  test('persists 0600 settings/state, does not latch when muted, and survives notify errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-alerts-'));
    try {
      const sent: GuestNotifyRequest[] = [];
      let mode: 'muted' | 'delivered' | 'error' = 'muted';
      const notify = async (req: GuestNotifyRequest): Promise<GuestNotifyResult> => {
        sent.push(req);
        if (mode === 'error') throw Object.assign(new Error('not granted'), { code: 'NOT_GRANTED' });
        if (mode === 'muted') return { delivered: false, reason: 'extension-disabled' };
        return { delivered: true };
      };

      const store = createAlertStore({ dataDir: dir, notify, now: () => BASE_TIME });
      expect(store.getSettings()).toEqual(DEFAULT_ALERT_SETTINGS);

      // Muted delivery records status without latching.
      await store.evaluate(obs({ p24: 30, p48: 85 }), BASE_TIME);
      expect(sent).toHaveLength(1);
      expect(store.getState().latched48h).toBe(false);
      expect(store.getState().lastDeliveryStatus).toBe('muted');

      // Once user unmutes in OpenChamber Settings -> Notifications, next check delivers & latches.
      mode = 'delivered';
      await store.evaluate(obs({ p24: 30, p48: 85 }), BASE_TIME + 60_000);
      expect(sent).toHaveLength(2);
      expect(store.getState().latched48h).toBe(true);
      expect(store.getState().lastDeliveryStatus).toBe('delivered');
      expect(statSync(join(dir, 'alert-state.json')).mode & 0o777).toBe(0o600);

      // Settings update persists with 0600 and survives restart.
      store.updateSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 70 }, null);
      expect(statSync(join(dir, 'alert-settings.json')).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(join(dir, 'alert-settings.json'), 'utf8')).threshold).toBe(70);

      const reloaded = createAlertStore({ dataDir: dir, notify, now: () => BASE_TIME });
      expect(reloaded.getSettings().threshold).toBe(70);
      expect(reloaded.getState().latched48h).toBe(false);

      // Test notification handles delivered, muted, and error cleanly.
      const okTest = await reloaded.sendTestNotification();
      expect(okTest.delivered).toBe(true);
      expect(sent.at(-1)?.tag).toBe(TAG_TEST);
      expect(sent.at(-1)?.showWhenFocused).toBe(true);

      mode = 'error';
      const errTest = await reloaded.sendTestNotification();
      expect(errTest.delivered).toBe(false);
      expect(errTest.error).toContain('Settings → Extensions');
      expect(reloaded.getState().lastDeliveryStatus).toBe('error');

      // Corrupt files recover cleanly on startup.
      writeFileSync(join(dir, 'alert-settings.json'), '{"bad":true}');
      writeFileSync(join(dir, 'alert-state.json'), 'not-json');
      const recovered = createAlertStore({ dataDir: dir, notify, now: () => BASE_TIME });
      expect(recovered.getSettings()).toEqual(DEFAULT_ALERT_SETTINGS);
      expect(recovered.getState()).toEqual(EMPTY_ALERT_STATE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('controller evaluates alerts only on fresh upstream fetches, never on stale outages or 60s re-reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-ctrl-'));
    try {
      let time = BASE_TIME;
      let outage = false;
      const sent: GuestNotifyRequest[] = [];
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => time,
      });
      const controller = createForecastController({
        dataDir: dir,
        now: () => time,
        fetch: async () => (outage
          ? new Response(null, { status: 503 })
          : Response.json({
            updated_at: new Date(time).toISOString(),
            probabilities: { rounded_24h: 40, rounded_48h: 88 },
          })),
        onFreshForecast: (observation, atMs) => store.evaluate(observation, atMs),
      });

      await controller.readUsage();
      await controller.flushAlerts();
      expect(sent).toHaveLength(1);
      expect(sent[0].title).toBe('Reset likely within 48h (88%)');

      // Within 60s cooldown (in-memory remap), onFreshForecast does not re-run.
      time += 5_000;
      await controller.readUsage();
      await controller.flushAlerts();
      expect(sent).toHaveLength(1);

      // Lower threshold + outage -> stale cached data must NOT trigger a notification.
      store.updateSettings({ ...DEFAULT_ALERT_SETTINGS, threshold: 30 }, null);
      time += 60_000;
      outage = true;
      const stale = await controller.readUsage();
      await controller.flushAlerts();
      expect(JSON.stringify(stale)).toContain('Stale');
      expect(sent).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('controller decouples stalled notification delivery from forecast responses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-stalled-'));
    try {
      let releaseNotify!: () => void;
      let markStarted!: () => void;
      const notifyStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      const stalled = new Promise<GuestNotifyResult>((resolve) => {
        releaseNotify = () => resolve({ delivered: true });
      });
      const store = createAlertStore({
        dataDir: dir,
        notify: async () => { markStarted(); return stalled; },
        now: () => BASE_TIME,
      });
      const controller = createForecastController({
        dataDir: dir,
        now: () => BASE_TIME,
        fetch: async () => Response.json({
          updated_at: new Date(BASE_TIME).toISOString(),
          probabilities: { rounded_24h: 85, rounded_48h: 92 },
        }),
        onFreshForecast: (observation, atMs) => store.evaluate(observation, atMs),
      });

      // readUsage resolves immediately while notify is still stalled.
      const result = await controller.readUsage();
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).toContain('85%');
      await notifyStarted;
      expect(store.getState().latched24h).toBe(false);

      releaseNotify();
      await controller.flushAlerts();
      expect(store.getState().latched24h).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserves unreadable settings file on transient I/O error and fails closed until readable again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-ioerr-'));
    const settingsFile = join(dir, 'alert-settings.json');
    try {
      const optOut: AlertSettings = { ...DEFAULT_ALERT_SETTINGS, enabled: false };
      writeFileSync(settingsFile, JSON.stringify(optOut), { mode: 0o600 });
      chmodSync(settingsFile, 0o000);

      let calls = 0;
      const store = createAlertStore({
        dataDir: dir,
        notify: async () => { calls += 1; return { delivered: true }; },
        now: () => BASE_TIME,
      });
      expect(store.isStorageHealthy()).toBe(false);
      await store.evaluate(obs({ p24: 95, p48: 99 }), BASE_TIME);
      expect(calls).toBe(0);
      expect(existsSync(settingsFile)).toBe(true);

      // Test notification also fails closed without touching unreadable state or calling notify.
      const blockedTest = await store.sendTestNotification();
      expect(blockedTest.delivered).toBe(false);
      expect(blockedTest.error).toContain('unavailable');
      expect(calls).toBe(0);
      expect(existsSync(join(dir, 'alert-state.json'))).toBe(false);

      // Once permissions recover, the persisted opt-out is still intact and honored.
      chmodSync(settingsFile, 0o600);
      expect(store.isStorageHealthy()).toBe(true);
      expect(store.getSettings().enabled).toBe(false);
      await store.evaluate(obs({ p24: 95, p48: 99 }), BASE_TIME + 60_000);
      expect(calls).toBe(0);
    } finally {
      try { chmodSync(settingsFile, 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sendTestNotification preserves unreadable alert-state.json without overwriting dedupe history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-state-ioerr-'));
    const stateFile = join(dir, 'alert-state.json');
    try {
      const latched = { ...EMPTY_ALERT_STATE, latched48h: true, latched24h: true, lastNotifiedAtMs: BASE_TIME, lastDeliveryStatus: 'delivered' as const };
      writeFileSync(stateFile, JSON.stringify(latched), { mode: 0o600 });
      chmodSync(stateFile, 0o000);

      let calls = 0;
      const store = createAlertStore({
        dataDir: dir,
        notify: async () => { calls += 1; return { delivered: true }; },
        now: () => BASE_TIME,
      });
      expect(store.isStorageHealthy()).toBe(false);
      const blocked = await store.sendTestNotification();
      expect(blocked.delivered).toBe(false);
      expect(calls).toBe(0);

      chmodSync(stateFile, 0o600);
      expect(store.isStorageHealthy()).toBe(true);
      expect(store.getState()).toEqual(latched);
    } finally {
      try { chmodSync(stateFile, 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('retries failed state writes and fails closed until latch is durably persisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-state-retry-'));
    const stateFile = join(dir, 'alert-state.json');
    try {
      const sent: GuestNotifyRequest[] = [];
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => {
          sent.push(req);
          // Simulate storage failure right before persisting the delivered latch.
          rmSync(stateFile, { force: true });
          mkdirSync(stateFile);
          return { delivered: true };
        },
        now: () => BASE_TIME,
      });

      await store.evaluate(obs({ p24: 40, p48: 85 }), BASE_TIME);
      expect(sent).toHaveLength(1);
      expect(store.getState().latched48h).toBe(true);
      expect(store.isStorageHealthy()).toBe(false);

      // While persistence is still failing, automatic delivery fails closed (even on 24h escalation).
      await store.evaluate(obs({ p24: 90, p48: 95 }), BASE_TIME + 60_000);
      expect(sent).toHaveLength(1);

      // Once storage recovers, the pending latch is flushed even on an identical observation.
      rmSync(stateFile, { recursive: true });
      await store.evaluate(obs({ p24: 40, p48: 85 }), BASE_TIME + 120_000);
      expect(store.isStorageHealthy()).toBe(true);
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).latched48h).toBe(true);

      // Restarting reads the durably persisted latch and never duplicates the 48h alert.
      const restarted = createAlertStore({
        dataDir: dir,
        notify: async (req) => { sent.push(req); return { delivered: true }; },
        now: () => BASE_TIME + 180_000,
      });
      await restarted.evaluate(obs({ p24: 40, p48: 85 }), BASE_TIME + 180_000);
      expect(sent).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('unrelated settings toggle preserves hysteresis latch, and mid-flight settings changes reconcile safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-race-'));
    try {
      const sent: GuestNotifyRequest[] = [];
      let releaseFirst!: () => void;
      const firstDelivery = new Promise<GuestNotifyResult>((resolve) => {
        releaseFirst = () => resolve({ delivered: true });
      });
      let deliveryCount = 0;
      const store = createAlertStore({
        dataDir: dir,
        notify: async (req) => {
          sent.push(req);
          deliveryCount += 1;
          if (deliveryCount === 1) return firstDelivery;
          return { delivered: true };
        },
        now: () => BASE_TIME,
      });

      // Start an observation that plans BOTH 48h (85%) and banked grant notifications.
      const bankedAndOdds = obs({
        p24: 40,
        p48: 85,
        announcement: { kind: 'banked', deadlineMs: DEADLINE, replacesOdds: false },
        announcementKey: `banked:${BASE_TIME}:${DEADLINE}`,
      });
      const evalPromise = store.evaluate(bankedAndOdds, BASE_TIME);
      await Promise.resolve();
      await Promise.resolve();

      // While first notify (48h at 85%) is in flight, raise threshold to 90% and disable banked alerts.
      store.updateSettings(
        { ...DEFAULT_ALERT_SETTINGS, threshold: 90, notifyBankedGrant: false },
        bankedAndOdds.snapshot,
      );
      releaseFirst();
      await evalPromise;

      // Second (banked) notification must NOT have been dispatched, and 48h latch is reconciled
      // against the new 90% threshold (85 < 90 -> unlatched so 90% will still trigger).
      expect(sent).toHaveLength(1);
      expect(store.getState().latched48h).toBe(false);

      // Now trigger at 92% -> latches 48h.
      await store.evaluate(obs({ p24: 40, p48: 92 }), BASE_TIME + 60_000);
      expect(sent).toHaveLength(2);
      expect(store.getState().latched48h).toBe(true);

      // Odds dip to 85% (still within 10-point hysteresis of 90%). Toggling an unrelated flag must NOT clear latch.
      const dippedSnapshot = { updatedAtMs: BASE_TIME + 120_000, p24: 40, p48: 85, announcement: null };
      store.updateSettings(
        { ...store.getSettings(), notifyBankedGrant: true },
        dippedSnapshot,
      );
      expect(store.getState().latched48h).toBe(true);

      // Toggling an unrelated flag while a banked-grant notification is in flight must also keep latched48h intact.
      let releaseBanked!: () => void;
      const bankedPending = new Promise<GuestNotifyResult>((resolve) => {
        releaseBanked = () => resolve({ delivered: true });
      });
      const bankedStore = createAlertStore({
        dataDir: dir,
        notify: async () => bankedPending,
        now: () => BASE_TIME + 180_000,
      });
      const bankedEval = bankedStore.evaluate(
        obs({
          updatedAtMs: BASE_TIME + 180_000,
          p24: 40,
          p48: 85,
          announcement: { kind: 'banked', deadlineMs: DEADLINE, replacesOdds: false },
          announcementKey: `banked:${BASE_TIME + 180_000}:${DEADLINE}`,
        }),
        BASE_TIME + 180_000,
      );
      await Promise.resolve();
      await Promise.resolve();
      bankedStore.updateSettings(
        { ...bankedStore.getSettings(), notifyGlobalReset: false },
        dippedSnapshot,
      );
      releaseBanked();
      await bankedEval;
      expect(bankedStore.getState().latched48h).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('propagates startup pending cooldown into getForecastView without triggering a fetch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forecast-startup-pending-'));
    try {
      let calls = 0;
      const first = createForecastController({
        dataDir: dir,
        now: () => BASE_TIME,
        fetch: async () => {
          calls += 1;
          return Response.json({
            updated_at: new Date(BASE_TIME).toISOString(),
            probabilities: { rounded_24h: 12, rounded_48h: 22 },
          });
        },
      });
      await first.readUsage();
      expect(calls).toBe(1);

      // Simulate restart with a persisted cache and unfinalized pending cooldown.
      writeFileSync(join(dir, 'forecast-cooldown'), 'pending');
      const restarted = createForecastController({
        dataDir: dir,
        now: () => BASE_TIME + 60_000,
        fetch: async () => { calls += 1; return Response.json({}); },
      });
      const view = restarted.getForecastView(BASE_TIME + 60_000);
      expect(view.snapshot?.p24).toBe(12);
      expect(view.stale).toBe(true);
      expect(view.reason).toBe('retry-unknown');
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
