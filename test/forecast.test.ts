import { describe, expect, test } from 'bun:test';
import { quotaProviderSchemasV1 } from '@openchamber/sdk/schemas';
import { forecastSnapshot, forecastUsage, isValidSnapshot, renderSnapshot, type ForecastSnapshot } from '../src/forecast';

const UPDATED_AT = '2026-12-11T18:00:00.000Z';
const NOW_MS = Date.parse('2026-12-11T18:05:00.000Z');
const SIGNAL_AT = '2026-12-11T17:00:00.000Z';
const DEADLINE_AT = '2026-12-12T04:00:00.000Z';
const LAST_RESET_AT = '2026-12-03T07:00:00.000Z';
const ID = 'fixture-signal-1';
const ODDS_KEYS = ['Next 24h', 'Next 48h', 'As of', 'Source'];

const payloadOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: 'baseline',
  updated_at: UPDATED_AT,
  probabilities: { rounded_24h: 12, rounded_48h: 22, signal_percent: 87, commitment: 0.87, commitment_floor_percent: 87 },
  signal_score: { band: 'dated_commitment', value: 87 },
  last_reset_at: LAST_RESET_AT,
  official_signal: null,
  ...over,
});

const signalOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  tweet_id: ID,
  summary: 'RAW_SUMMARY',
  at: SIGNAL_AT,
  url: `https://x.com/example/status/${ID}`,
  kind: 'signal',
  score: { band: 'dated_commitment', value: 87 },
  signal_type: 'dated_commitment',
  signal_tier: 'likely',
  delivery_destination: 'alerts',
  window: { label: 'RAW_WINDOW_LABEL', target_kind: 'deadline', target_at: DEADLINE_AT },
  ...over,
});

const watchOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ID,
  kind: 'watch',
  state: 'active',
  source_at: SIGNAL_AT,
  summary: 'RAW_WATCH',
  corrected: false,
  window: { label: 'RAW_WATCH_WINDOW', target_kind: 'deadline', target_at: DEADLINE_AT },
  ...over,
});

const outlookOf = (resetType: unknown = 'global', over: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: 'announced',
  updated_at: UPDATED_AT,
  display_signal: signalOf({ reset_type: resetType }),
  last_opportunity: { at: LAST_RESET_AT, types: ['global'] },
  ...over,
});

const verifyOutput = (result: ReturnType<typeof forecastUsage>) => {
  expect(quotaProviderSchemasV1.usage.safeParse(result).success).toBe(true);
  expect('planLabel' in result).toBe(false);
  const raw = JSON.stringify(result);
  expect(raw).not.toContain('RAW_');
  expect(raw).not.toContain(ID);
  expect(raw).not.toContain('x.com');
  if (result.usage) {
    for (const [k, w] of Object.entries(result.usage.windows)) {
      expect(w).toEqual({ usedPercent: null, valueLabel: expect.any(String) });
      expect(k.length).toBeLessThanOrEqual(16);
      expect((w.valueLabel ?? '').length).toBeLessThanOrEqual(24);
    }
  }
  return result;
};

const check = (input: unknown, nowMs = NOW_MS) => verifyOutput(forecastUsage(input, nowMs));

const labels = (input: unknown, nowMs = NOW_MS): Record<string, string | null | undefined> =>
  Object.fromEntries(Object.entries(check(input, nowMs).usage?.windows ?? {}).map(([k, w]) => [k, w.valueLabel]));

const snapshotLabels = (
  snap: ForecastSnapshot | null,
  nowMs: number,
  stale: boolean,
  reason?: 'retry-unknown' | 'storage',
): Record<string, string | null | undefined> =>
  Object.fromEntries(Object.entries(verifyOutput(renderSnapshot(snap, nowMs, stale, reason)).usage?.windows ?? {}).map(([k, w]) => [k, w.valueLabel]));

describe('forecastUsage', () => {
  test('maps forecast odds, UTC offsets, source attribution, and never leaks signal scores', () => {
    const sample = payloadOf({
      confidence_note: 'RAW_NOTE',
      context: { primary_post: { quote: 'RAW_QUOTE' }, signal: 'POSITIVE' },
      tease_signal: { summary: 'RAW_TEASE' },
      latest_hint: { summary: 'RAW_HINT' },
    });
    const res = check(sample);
    expect(res).toEqual({
      ok: true,
      configured: true,
      usage: {
        windows: {
          'Next 24h': { usedPercent: null, valueLabel: '12% chance' },
          'Next 48h': { usedPercent: null, valueLabel: '22% chance' },
          'As of': { usedPercent: null, valueLabel: 'Dec 11, 18:00 UTC' },
          Source: { usedPercent: null, valueLabel: 'codex-reset.com' },
        },
      },
    });
    expect(forecastUsage(sample, NOW_MS)).toEqual(res);
    expect(JSON.stringify(res)).not.toContain('87%');

    expect(labels(payloadOf({
      updated_at: '2026-12-11T20:00:00+02:00',
      probabilities: { rounded_24h: 0, rounded_48h: 100 },
      last_reset_at: null,
    }))).toEqual({ 'Next 24h': '0% chance', 'Next 48h': '100% chance', 'As of': 'Dec 11, 18:00 UTC', Source: 'codex-reset.com' });
  });

  test('maps active global announcement and switches overdue state to Awaiting confirmation without Expected by', () => {
    const announced = payloadOf({
      mode: 'announced',
      updated_at: '2026-12-12T01:40:00.000Z',
      official_signal: signalOf(),
      latest_alert: watchOf(),
      reset_outlook: outlookOf('global', { updated_at: '2026-12-12T01:40:00.000Z' }),
    });

    expect(labels(announced, Date.parse('2026-12-12T01:45:00.000Z'))).toEqual({
      'Global reset': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 12, 01:40 UTC',
      Source: 'codex-reset.com',
    });

    expect(labels({ ...announced, updated_at: '2026-12-12T03:55:00.000Z' }, Date.parse(DEADLINE_AT))).toEqual({
      'Global reset': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 12, 03:55 UTC',
      Source: 'codex-reset.com',
    });

    expect(labels({ ...announced, updated_at: '2026-12-12T04:00:00.000Z' }, Date.parse('2026-12-12T04:00:01.000Z'))).toEqual({
      'Global reset': 'Awaiting confirmation',
      'As of': 'Dec 12, 04:00 UTC',
      Source: 'codex-reset.com',
    });
  });

  test('separates banked grants from global resets, handles overdue banked state, and never claims personal credit', () => {
    const primaryBanked = payloadOf({ mode: 'announced', official_signal: signalOf(), latest_alert: watchOf(), reset_outlook: outlookOf('banked') });
    expect(labels(primaryBanked)).toEqual({
      'Banked grant': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });
    expect(JSON.stringify(check(primaryBanked)).toLowerCase()).not.toMatch(/credit|account/);

    const overdueTime = Date.parse('2026-12-12T04:05:00.000Z');
    const overdueTs = '2026-12-12T04:00:00.000Z';
    expect(labels(payloadOf({
      mode: 'announced',
      updated_at: overdueTs,
      official_signal: signalOf(),
      latest_alert: watchOf(),
      reset_outlook: outlookOf('banked', { updated_at: overdueTs }),
    }), overdueTime)).toEqual({
      'Banked grant': 'Awaiting confirmation',
      'As of': 'Dec 12, 04:00 UTC',
      Source: 'codex-reset.com',
    });

    const outlookOnly = payloadOf({ mode: 'baseline', official_signal: null, reset_outlook: outlookOf('banked') });
    expect(labels(outlookOnly)).toEqual({
      'Next 24h': '12% chance',
      'Next 48h': '22% chance',
      'Banked grant': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });

    expect(labels(payloadOf({
      mode: 'baseline',
      updated_at: overdueTs,
      official_signal: null,
      reset_outlook: outlookOf('banked', { updated_at: overdueTs }),
    }), overdueTime)).toEqual({
      'Next 24h': '12% chance',
      'Next 48h': '22% chance',
      'Banked grant': 'Awaiting confirmation',
      'As of': 'Dec 12, 04:00 UTC',
      Source: 'codex-reset.com',
    });
  });

  test('degrades safely on missing or malformed optional details, allows primary without tweet_id, and never binds null IDs', () => {
    for (const c of [
      { updated_at: UPDATED_AT, probabilities: { rounded_24h: 12, rounded_48h: 22 }, last_reset_at: LAST_RESET_AT, official_signal: signalOf({ window: undefined }) },
      payloadOf({ mode: 'announced', official_signal: signalOf({ window: { label: 'RAW_RANGE', target_kind: 'range', target_at: DEADLINE_AT } }), latest_alert: { id: ID, kind: 'watch', state: null, window: 'bad' }, reset_outlook: 'bad' }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ window: { target_kind: 'deadline', target_at: '2026-12-11T16:59:59.000Z' } }) }),
    ]) {
      expect(Object.keys(labels(c))).toEqual(['Global reset', 'As of', 'Source']);
    }

    expect(labels(payloadOf({ mode: 'announced', official_signal: signalOf({ window: null }), latest_alert: watchOf() }))['Expected by']).toBe('Dec 12, 04:00 UTC');

    // Primary official_signal without tweet_id keeps its own announcement and deadline,
    // and never binds extras on null/undefined IDs.
    for (const missingId of [undefined, null]) {
      expect(labels(payloadOf({
        mode: 'announced',
        official_signal: signalOf({ tweet_id: missingId }),
      }))).toEqual({
        'Global reset': 'Announced',
        'Expected by': 'Dec 12, 04:00 UTC',
        'As of': 'Dec 11, 18:00 UTC',
        Source: 'codex-reset.com',
      });

      expect(labels(payloadOf({
        mode: 'announced',
        official_signal: signalOf({ tweet_id: missingId, window: null }),
        latest_alert: watchOf({ id: missingId, state: 'expired', corrected: true }),
        reset_outlook: outlookOf('banked', { display_signal: signalOf({ tweet_id: missingId, reset_type: 'banked' }) }),
      }))).toEqual({
        'Global reset': 'Announced',
        'As of': 'Dec 11, 18:00 UTC',
        Source: 'codex-reset.com',
      });

      // Outlook-only banked signal still requires a valid tweet_id.
      expect(Object.keys(labels(payloadOf({
        mode: 'baseline',
        official_signal: null,
        reset_outlook: outlookOf('banked', { display_signal: signalOf({ tweet_id: missingId, reset_type: 'banked' }) }),
      })))).toEqual(ODDS_KEYS);
    }
  });

  test('suppresses ambiguous matching banked/unknown outlook and handles 15m outlook expiry transition without flipping to global', () => {
    // Exact 15m transition: payload updated 18:00Z, outlook updated 17:59:30Z.
    const transitioning = payloadOf({
      mode: 'announced',
      updated_at: UPDATED_AT,
      official_signal: signalOf(),
      reset_outlook: outlookOf('banked', { updated_at: '2026-12-11T17:59:30.000Z' }),
    });
    expect(labels(transitioning, Date.parse('2026-12-11T18:14:25.000Z'))).toEqual({
      'Banked grant': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });
    expect(Object.keys(labels(transitioning, Date.parse('2026-12-11T18:14:40.000Z')))).toEqual(ODDS_KEYS);

    // Matching stale, malformed, missing-timestamp, future, or mode-contradicting banked/unknown outlook suppresses instead of inferring global.
    for (const badOutlook of [
      outlookOf('banked', { updated_at: '2026-12-11T17:40:00.000Z' }),
      outlookOf('banked', { updated_at: 'bad-ts' }),
      outlookOf('banked', { updated_at: undefined }),
      outlookOf('banked', { updated_at: null }),
      outlookOf('banked', { updated_at: '2026-12-11T18:15:00.000Z' }),
      outlookOf('banked', { mode: 'baseline' }),
      outlookOf('promo', { updated_at: '2026-12-11T17:40:00.000Z' }),
      outlookOf('promo', { mode: 'baseline' }),
    ]) {
      expect(Object.keys(labels(payloadOf({ mode: 'announced', official_signal: signalOf({ window: null }), reset_outlook: badOutlook })))).toEqual(ODDS_KEYS);
      expect(Object.keys(labels(payloadOf({ mode: 'baseline', official_signal: null, reset_outlook: badOutlook })))).toEqual(ODDS_KEYS);
    }

    // Mismatched bad outlook must not override an unrelated primary signal.
    expect(Object.keys(labels(payloadOf({
      mode: 'announced',
      official_signal: signalOf({ window: null }),
      latest_alert: watchOf({ id: '999', state: 'expired', corrected: true }),
      reset_outlook: outlookOf('banked', { updated_at: '2026-12-11T17:40:00.000Z', display_signal: signalOf({ tweet_id: '888', reset_type: 'banked' }) }),
    })))).toEqual(['Global reset', 'As of', 'Source']);

    // Stale or mode-contradicting global outlook cannot add deadline detail.
    for (const noDetailOutlook of [
      outlookOf('global', { updated_at: '2026-12-11T17:40:00.000Z' }),
      outlookOf('global', { updated_at: undefined }),
      outlookOf('global', { mode: 'baseline' }),
    ]) {
      expect(Object.keys(labels(payloadOf({
        mode: 'announced',
        official_signal: signalOf({ window: null }),
        reset_outlook: noDetailOutlook,
      })))).toEqual(['Global reset', 'As of', 'Source']);
    }

    expect(labels(payloadOf({
      mode: 'announced',
      official_signal: signalOf({ window: null }),
      latest_alert: watchOf({ source_at: '2026-12-10T00:00:00.000Z' }),
    }))['Expected by']).toBeUndefined();

    for (const suppressed of [
      payloadOf({ mode: 'announced', official_signal: signalOf(), latest_alert: watchOf({ state: 'expired' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf(), latest_alert: watchOf({ state: 'resolved' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf(), latest_alert: watchOf({ state: 'superseded' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf(), latest_alert: watchOf({ corrected: true }) }),
      payloadOf({ official_signal: null, latest_alert: watchOf() }),
      payloadOf({ official_signal: null, reset_outlook: outlookOf('global') }),
      payloadOf({ mode: 'announced', last_reset_at: SIGNAL_AT, official_signal: signalOf(), latest_alert: watchOf() }),
      payloadOf({ mode: 'baseline', official_signal: null, reset_outlook: outlookOf('banked', { last_opportunity: { at: '2026-12-11T17:30:00.000Z', types: ['banked'] } }) }),
    ]) {
      expect(Object.keys(labels(suppressed))).toEqual(ODDS_KEYS);
    }
  });

  test('only promotes clear commitment signals and never defaults unknown explicit reset_type to global', () => {
    for (const rejected of [
      payloadOf({ mode: 'forecast', official_signal: signalOf() }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ kind: 'hint' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ signal_type: 'confirmed', score: { band: 'confirmed' } }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ signal_type: 'announcement', score: { band: 'announcement' } }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ signal_type: 'tease' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ signal_type: 'hint' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ signal_type: undefined, score: undefined }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ score: { band: 'tease', value: 40 } }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ delivery_destination: 'context' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ reset_type: 'promo' }) }),
      payloadOf({ mode: 'announced', official_signal: signalOf(), reset_outlook: outlookOf('promo') }),
      payloadOf({ mode: 'announced', official_signal: signalOf({ reset_type: 'global' }), reset_outlook: outlookOf('banked') }),
    ]) {
      expect(Object.keys(labels(rejected))).toEqual(ODDS_KEYS);
    }
  });

  test('rejects stale (>15m), future (>5m), and malformed payloads with safe short errors', () => {
    const updatedMs = Date.parse(UPDATED_AT);
    expect(check(payloadOf(), updatedMs + 15 * 60_000).ok).toBe(true);
    expect(check(payloadOf(), updatedMs + 15 * 60_000 + 1)).toEqual({ ok: false, configured: true, error: 'Forecast data is stale', usage: null });
    expect(check(payloadOf(), updatedMs - 5 * 60_000).ok).toBe(true);
    expect(check(payloadOf(), updatedMs - 5 * 60_000 - 1)).toEqual({ ok: false, configured: true, error: 'Forecast timestamp is invalid', usage: null });

    for (const input of [
      null, undefined, 'str', 42, [], {},
      payloadOf({ updated_at: null }),
      payloadOf({ updated_at: '2026-12-11T18:00:00' }),
      payloadOf({ updated_at: '2026-02-30T18:00:00Z' }),
      payloadOf({ updated_at: '2026-12-11T25:00:00Z' }),
      payloadOf({ probabilities: null }),
      payloadOf({ probabilities: { rounded_24h: -1, rounded_48h: 10 } }),
      payloadOf({ probabilities: { rounded_24h: 10, rounded_48h: 101 } }),
      payloadOf({ probabilities: { rounded_24h: 12.5, rounded_48h: 22 } }),
      payloadOf({ probabilities: { rounded_24h: '12', rounded_48h: 22 } }),
      payloadOf({ probabilities: { rounded_24h: 30, rounded_48h: 20 } }),
      payloadOf({ last_reset_at: 'bad' }),
      payloadOf({ last_reset_at: '2026-12-11T19:00:00.000Z' }),
      payloadOf({ official_signal: 'RAW_BAD' }),
      payloadOf({ official_signal: [] }),
    ]) {
      const res = check(input);
      expect(res).toMatchObject({ ok: false, configured: true, usage: null });
      expect((res.error ?? '').length).toBeGreaterThan(0);
      expect((res.error ?? '').length).toBeLessThanOrEqual(48);
    }
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(check(payloadOf(), badNow)).toMatchObject({ ok: false, configured: true, usage: null });
    }
  });

  test('forecastSnapshot extracts sanitized validated snapshots and rejects stale, future, or malformed payloads', () => {
    const updatedMs = Date.parse(UPDATED_AT);
    const oddsSnap = forecastSnapshot(payloadOf({
      confidence_note: 'RAW_NOTE',
      credentials: { token: 'RAW_SECRET' },
    }), NOW_MS);
    expect(oddsSnap).toEqual({ updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: null });
    expect(JSON.stringify(oddsSnap)).not.toMatch(/RAW_|87|x\.com|fixture-signal-1/);

    const globalSnap = forecastSnapshot(payloadOf({
      mode: 'announced',
      official_signal: signalOf(),
      latest_alert: watchOf(),
      reset_outlook: outlookOf('global'),
    }), NOW_MS);
    expect(globalSnap).toEqual({
      updatedAtMs: updatedMs,
      p24: 12,
      p48: 22,
      announcement: { kind: 'global', deadlineMs: Date.parse(DEADLINE_AT), replacesOdds: true },
    });

    const bankedOutlookSnap = forecastSnapshot(payloadOf({
      mode: 'baseline',
      official_signal: null,
      reset_outlook: outlookOf('banked'),
    }), NOW_MS);
    expect(bankedOutlookSnap).toEqual({
      updatedAtMs: updatedMs,
      p24: 12,
      p48: 22,
      announcement: { kind: 'banked', deadlineMs: Date.parse(DEADLINE_AT), replacesOdds: false },
    });

    expect(forecastSnapshot(payloadOf(), updatedMs + 15 * 60_000)).not.toBeNull();
    expect(forecastSnapshot(payloadOf(), updatedMs + 15 * 60_000 + 1)).toBeNull();
    expect(forecastSnapshot(payloadOf(), updatedMs - 5 * 60_000 - 1)).toBeNull();
    expect(forecastSnapshot({ bad: true }, NOW_MS)).toBeNull();
  });

  test('renderSnapshot renders stale odds with age, cached announcements including overdue, 24h expiry fallback, and recovery', () => {
    const updatedMs = Date.parse(UPDATED_AT);
    const oddsSnap: ForecastSnapshot = { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: null };

    // Healthy live layout stays identical to forecastUsage.
    expect(verifyOutput(renderSnapshot(oddsSnap, NOW_MS, false))).toEqual(check(payloadOf(), NOW_MS));

    // Stale age formatting across boundaries and historical 24h/48h labels.
    const ageCases: Array<[number, string]> = [
      [updatedMs - 5 * 60_000, '<1m old'],
      [updatedMs, '<1m old'],
      [updatedMs + 59_999, '<1m old'],
      [updatedMs + 60_000, '1m old'],
      [updatedMs + 59 * 60_000 + 59_999, '59m old'],
      [updatedMs + 60 * 60_000, '1h old'],
      [updatedMs + (2 * 60 + 15) * 60_000, '2h 15m old'],
      [updatedMs + 24 * 60 * 60_000 - 1, '23h 59m old'],
    ];
    for (const [now, expectedAge] of ageCases) {
      expect(snapshotLabels(oddsSnap, now, true)).toEqual({
        Stale: expectedAge,
        '24h forecast': '12% chance',
        '48h forecast': '22% chance',
        'As of': 'Dec 11, 18:00 UTC',
        Source: 'codex-reset.com',
      });
    }

    // Snapshot aged >15m is marked stale even when stale=false, then recovers cleanly with a fresh snapshot.
    expect(snapshotLabels(oddsSnap, updatedMs + 20 * 60_000, false)).toEqual({
      Stale: '20m old',
      '24h forecast': '12% chance',
      '48h forecast': '22% chance',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });
    const recovered: ForecastSnapshot = { updatedAtMs: updatedMs + 20 * 60_000, p24: 15, p48: 28, announcement: null };
    expect(snapshotLabels(recovered, updatedMs + 21 * 60_000, false)).toEqual({
      'Next 24h': '15% chance',
      'Next 48h': '28% chance',
      'As of': 'Dec 11, 18:20 UTC',
      Source: 'codex-reset.com',
    });

    // Cached global and banked announcements stay visibly stale and switch to Awaiting confirmation when overdue.
    const globalSnap: ForecastSnapshot = {
      updatedAtMs: updatedMs,
      p24: 12,
      p48: 22,
      announcement: { kind: 'global', deadlineMs: Date.parse(DEADLINE_AT), replacesOdds: true },
    };
    expect(snapshotLabels(globalSnap, updatedMs + (2 * 60 + 15) * 60_000, true)).toEqual({
      Stale: '2h 15m old',
      'Global reset': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });
    expect(snapshotLabels(globalSnap, Date.parse('2026-12-12T04:05:00.000Z'), true)).toEqual({
      Stale: '10h 5m old',
      'Global reset': 'Awaiting confirmation',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });

    const bankedGrantSnap: ForecastSnapshot = {
      updatedAtMs: updatedMs,
      p24: 12,
      p48: 22,
      announcement: { kind: 'banked', deadlineMs: Date.parse(DEADLINE_AT), replacesOdds: false },
    };
    expect(snapshotLabels(bankedGrantSnap, updatedMs + 2 * 60 * 60_000, true)).toEqual({
      Stale: '2h old',
      '24h forecast': '12% chance',
      '48h forecast': '22% chance',
      'Banked grant': 'Announced',
      'Expected by': 'Dec 12, 04:00 UTC',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });
    expect(snapshotLabels(bankedGrantSnap, Date.parse('2026-12-12T04:05:00.000Z'), true)).toEqual({
      Stale: '10h 5m old',
      '24h forecast': '12% chance',
      '48h forecast': '22% chance',
      'Banked grant': 'Awaiting confirmation',
      'As of': 'Dec 11, 18:00 UTC',
      Source: 'codex-reset.com',
    });

    // Null, >=24h expired from source, >5m future, invalid nowMs, or corrupted snapshot replaces all rows with Forecast unavailable.
    const unavailableExpected = {
      ok: true,
      configured: true,
      usage: {
        windows: {
          Status: { usedPercent: null, valueLabel: 'Forecast unavailable' },
          Source: { usedPercent: null, valueLabel: 'codex-reset.com' },
        },
      },
    };
    const unavailableCases: Array<[ForecastSnapshot | null, number, boolean]> = [
      [null, NOW_MS, true],
      [null, NOW_MS, false],
      [oddsSnap, updatedMs + 24 * 60 * 60_000, true],
      [oddsSnap, updatedMs + 24 * 60 * 60_000, false],
      [globalSnap, updatedMs + 24 * 60 * 60_000, true],
      [oddsSnap, updatedMs - 5 * 60_000 - 1, true],
      [oddsSnap, updatedMs - 5 * 60_000 - 1, false],
      [oddsSnap, Number.NaN, true],
      [oddsSnap, -1, true],
      [{ updatedAtMs: updatedMs, p24: 30, p48: 20, announcement: null }, NOW_MS, true],
      [{ updatedAtMs: Number.NaN, p24: 12, p48: 22, announcement: null }, NOW_MS, true],
    ];
    for (const [snap, now, stale] of unavailableCases) {
      expect(verifyOutput(renderSnapshot(snap, now, stale))).toEqual(unavailableExpected);
    }
  });

  test('isValidSnapshot strictly validates shape, safe epoch range, probabilities, and rejects extra keys', () => {
    const updatedMs = Date.parse(UPDATED_AT);
    const maxEpoch = 8_640_000_000_000_000;
    const validCases: unknown[] = [
      { updatedAtMs: 0, p24: 0, p48: 0, announcement: null },
      { updatedAtMs: maxEpoch, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: null, replacesOdds: true } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'banked', deadlineMs: Date.parse(DEADLINE_AT), replacesOdds: false } },
    ];
    for (const c of validCases) expect(isValidSnapshot(c)).toBe(true);

    const invalidCases: unknown[] = [
      null, undefined, [], 'str', 123, {},
      { updatedAtMs: updatedMs, p24: 12, p48: 22 }, // missing announcement
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: null, extra: 'RAW_EXTRA' },
      { updatedAtMs: -1, p24: 12, p48: 22, announcement: null },
      { updatedAtMs: maxEpoch + 1, p24: 12, p48: 22, announcement: null },
      { updatedAtMs: updatedMs + 0.5, p24: 12, p48: 22, announcement: null },
      { updatedAtMs: Number.NaN, p24: 12, p48: 22, announcement: null },
      { updatedAtMs: updatedMs, p24: -1, p48: 22, announcement: null },
      { updatedAtMs: updatedMs, p24: 12, p48: 101, announcement: null },
      { updatedAtMs: updatedMs, p24: 30, p48: 20, announcement: null },
      { updatedAtMs: updatedMs, p24: 12.5, p48: 22, announcement: null },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: 'bad' },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: null } }, // missing replacesOdds
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: null, replacesOdds: true, summary: 'RAW' } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'promo', deadlineMs: null, replacesOdds: true } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: -1, replacesOdds: true } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: maxEpoch + 1, replacesOdds: true } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: 123.5, replacesOdds: true } },
      { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: { kind: 'global', deadlineMs: null, replacesOdds: 'yes' } },
    ];
    for (const c of invalidCases) expect(isValidSnapshot(c)).toBe(false);
  });

  test('renderSnapshot appends one short detail row before Source only when an exceptional reason is provided', () => {
    const updatedMs = Date.parse(UPDATED_AT);
    const oddsSnap: ForecastSnapshot = { updatedAtMs: updatedMs, p24: 12, p48: 22, announcement: null };
    const staleNow = updatedMs + (2 * 60 + 15) * 60_000;

    // Unavailable + exceptional reasons keep Status -> Forecast unavailable and insert detail row before Source.
    expect(snapshotLabels(null, NOW_MS, true, 'retry-unknown')).toEqual({
      Status: 'Forecast unavailable',
      Retry: 'Time unknown',
      Source: 'codex-reset.com',
    });
    expect(Object.keys(snapshotLabels(null, NOW_MS, true, 'retry-unknown'))).toEqual(['Status', 'Retry', 'Source']);

    expect(snapshotLabels(null, NOW_MS, true, 'storage')).toEqual({
      Status: 'Forecast unavailable',
      Storage: 'Unavailable',
      Source: 'codex-reset.com',
    });
    expect(Object.keys(snapshotLabels(oddsSnap, updatedMs + 24 * 60 * 60_000, true, 'storage'))).toEqual(['Status', 'Storage', 'Source']);

    // Valid stale snapshot + exceptional reasons keep normal stale rows and insert detail row before Source.
    expect(snapshotLabels(oddsSnap, staleNow, true, 'retry-unknown')).toEqual({
      Stale: '2h 15m old',
      '24h forecast': '12% chance',
      '48h forecast': '22% chance',
      'As of': 'Dec 11, 18:00 UTC',
      Retry: 'Time unknown',
      Source: 'codex-reset.com',
    });
    expect(Object.keys(snapshotLabels(oddsSnap, staleNow, true, 'retry-unknown'))).toEqual([
      'Stale', '24h forecast', '48h forecast', 'As of', 'Retry', 'Source',
    ]);

    expect(snapshotLabels(oddsSnap, staleNow, true, 'storage')).toEqual({
      Stale: '2h 15m old',
      '24h forecast': '12% chance',
      '48h forecast': '22% chance',
      'As of': 'Dec 11, 18:00 UTC',
      Storage: 'Unavailable',
      Source: 'codex-reset.com',
    });
    expect(Object.keys(snapshotLabels(oddsSnap, staleNow, true, 'storage'))).toEqual([
      'Stale', '24h forecast', '48h forecast', 'As of', 'Storage', 'Source',
    ]);

    // Healthy live snapshot + storage failure keeps live rows and adds Storage before Source.
    expect(Object.keys(snapshotLabels(oddsSnap, NOW_MS, false, 'storage'))).toEqual([
      'Next 24h', 'Next 48h', 'As of', 'Storage', 'Source',
    ]);
  });
});
