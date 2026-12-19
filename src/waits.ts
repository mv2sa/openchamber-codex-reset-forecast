import {
  WAIT_LABEL_MAX,
  WAIT_SUMMARY_MAX,
  type GuestWaitArgs,
  type GuestWaitCheckOutcome,
  type GuestWaitCheckRequest,
  type GuestWaitCheckResult,
  type GuestWaitStartRequest,
  type GuestWaitStartResult,
  type GuestWaitStopRequest,
  type JsonValue,
} from '@openchamber/sdk';
import { isValidThreshold, type ForecastStateView } from './alerts-contract';
import { formatUtc, type ForecastSnapshot } from './forecast';

export const WAIT_RESET_WINDOW_ID = 'reset-window';

export type ResetWindowParams = {
  minChance24h: number | null;
  minChance48h: number | null;
  onAnnouncement: boolean;
};

export type ResetWindowWaitState = {
  startedAtMs: number;
  baselineLastResetAtMs: number | null;
  lastCheckedAtMs: number;
};

type ParseParamsResult =
  | { ok: true; params: ResetWindowParams }
  | { ok: false; error: string };

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const isEpochMs = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

function clampText(text: string, max: number): string {
  const cleaned = text.replace(/[<>]/g, '').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 3).trimEnd()}...`;
}

export function parseResetWindowParams(args: GuestWaitArgs): ParseParamsResult {
  let minChance24h: number | null = null;
  if (args.minChance24h !== undefined) {
    if (!isValidThreshold(args.minChance24h)) {
      return { ok: false, error: 'minChance24h must be an integer between 1 and 100.' };
    }
    minChance24h = args.minChance24h;
  }

  let minChance48h: number | null = null;
  if (args.minChance48h !== undefined) {
    if (!isValidThreshold(args.minChance48h)) {
      return { ok: false, error: 'minChance48h must be an integer between 1 and 100.' };
    }
    minChance48h = args.minChance48h;
  }

  let onAnnouncement = false;
  if (args.onAnnouncement !== undefined) {
    if (typeof args.onAnnouncement !== 'boolean') {
      return { ok: false, error: 'onAnnouncement must be a boolean.' };
    }
    onAnnouncement = args.onAnnouncement;
  }

  if (minChance24h === null && minChance48h === null && !onAnnouncement) {
    return {
      ok: false,
      error: 'Specify at least one condition: minChance24h (1-100), minChance48h (1-100), or onAnnouncement: true.',
    };
  }

  return { ok: true, params: { minChance24h, minChance48h, onAnnouncement } };
}

function parseWaitState(raw: JsonValue, fallbackNowMs: number): ResetWindowWaitState {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const startedAtMs = isEpochMs(obj.startedAtMs) ? obj.startedAtMs : fallbackNowMs;
    const baselineLastResetAtMs = obj.baselineLastResetAtMs === null || isEpochMs(obj.baselineLastResetAtMs)
      ? obj.baselineLastResetAtMs
      : null;
    const lastCheckedAtMs = isEpochMs(obj.lastCheckedAtMs) ? obj.lastCheckedAtMs : startedAtMs;
    return { startedAtMs, baselineLastResetAtMs, lastCheckedAtMs };
  }
  return {
    startedAtMs: fallbackNowMs,
    baselineLastResetAtMs: null,
    lastCheckedAtMs: fallbackNowMs,
  };
}

function formatPendingLabel(params: ResetWindowParams, view: ForecastStateView | null): string {
  const snap = view && !view.expired ? view.snapshot : null;
  if (!snap) {
    if (params.minChance24h !== null && params.minChance48h === null) {
      return clampText(`Codex 24h: awaiting forecast (target ${params.minChance24h}%)`, WAIT_LABEL_MAX);
    }
    if (params.minChance48h !== null && params.minChance24h === null) {
      return clampText(`Codex 48h: awaiting forecast (target ${params.minChance48h}%)`, WAIT_LABEL_MAX);
    }
    if (params.minChance24h !== null && params.minChance48h !== null) {
      return clampText(`Codex reset: awaiting forecast (24h ${params.minChance24h}%, 48h ${params.minChance48h}%)`, WAIT_LABEL_MAX);
    }
    return clampText('Codex reset: awaiting forecast (announcements)', WAIT_LABEL_MAX);
  }

  if (snap.announcement?.replacesOdds) {
    const kindLabel = snap.announcement.kind === 'banked' ? 'Banked grant' : 'Global reset';
    const overdue = snap.announcement.deadlineMs !== null && (view?.nowMs ?? 0) > snap.announcement.deadlineMs;
    return clampText(
      overdue ? `Codex ${kindLabel}: awaiting confirmation` : `Codex ${kindLabel}: announced`,
      WAIT_LABEL_MAX,
    );
  }

  const staleTag = view?.stale ? ' stale' : '';
  const annSuffix = params.onAnnouncement && (params.minChance24h !== null || params.minChance48h !== null)
    ? ', +ann'
    : '';

  if (params.minChance24h !== null && params.minChance48h === null) {
    return clampText(`Codex 24h: ${snap.p24}%${staleTag} (target ${params.minChance24h}%${annSuffix})`, WAIT_LABEL_MAX);
  }
  if (params.minChance48h !== null && params.minChance24h === null) {
    return clampText(`Codex 48h: ${snap.p48}%${staleTag} (target ${params.minChance48h}%${annSuffix})`, WAIT_LABEL_MAX);
  }
  if (params.minChance24h !== null && params.minChance48h !== null) {
    return clampText(
      `Codex 24h ${snap.p24}%/${params.minChance24h}%, 48h ${snap.p48}%/${params.minChance48h}%${staleTag}${annSuffix}`,
      WAIT_LABEL_MAX,
    );
  }
  return clampText(`Codex reset: ${snap.p24}%/24h, ${snap.p48}%/48h${staleTag} (announcements)`, WAIT_LABEL_MAX);
}

function buildFiredSummary(
  triggers: string[],
  snap: ForecastSnapshot,
): string {
  const parts: string[] = [
    `Codex reset window condition met (${triggers.join('; ')}).`,
  ];
  if (snap.announcement) {
    const label = snap.announcement.kind === 'banked' ? 'Banked grant' : 'Global reset';
    const deadlineText = snap.announcement.deadlineMs !== null
      ? ` expected by ${formatUtc(snap.announcement.deadlineMs)}`
      : '';
    const eligibilityText = snap.announcement.kind === 'banked' ? ' (eligibility varies by account)' : '';
    parts.push(`Active announcement: ${label}${deadlineText}${eligibilityText}.`);
  }
  if (!snap.announcement || !snap.announcement.replacesOdds) {
    parts.push(`Current forecast: Next 24h ${snap.p24}%, Next 48h ${snap.p48}%.`);
  }
  parts.push(`As of ${formatUtc(snap.updatedAtMs)}. Source: codex-reset.com.`);
  return clampText(parts.join(' '), WAIT_SUMMARY_MAX);
}

export type ResetWindowWaitDependencies = {
  readUsage: () => Promise<unknown>;
  getForecastView: () => ForecastStateView;
  getLastResetAtMs: () => number | null;
  now?: () => number;
};

export function createResetWindowWaitHandler({
  readUsage,
  getForecastView,
  getLastResetAtMs,
  now = Date.now,
}: ResetWindowWaitDependencies) {
  const activeWaitIds = new Set<string>();

  const start = async (request: GuestWaitStartRequest): Promise<GuestWaitStartResult> => {
    if (request.wait.type !== WAIT_RESET_WINDOW_ID) {
      return { ok: false, error: `Unknown wait type "${request.wait.type}".` };
    }
    const parsed = parseResetWindowParams(request.wait.args);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const atMs = now();
    const state: ResetWindowWaitState = {
      startedAtMs: atMs,
      baselineLastResetAtMs: getLastResetAtMs(),
      lastCheckedAtMs: atMs,
    };
    activeWaitIds.add(request.wait.id);
    const view = getForecastView();
    return {
      ok: true,
      state,
      label: formatPendingLabel(parsed.params, view),
    };
  };

  const check = async (request: GuestWaitCheckRequest): Promise<GuestWaitCheckResult> => {
    const relevant = request.waits.filter((entry) => entry.type === WAIT_RESET_WINDOW_ID);
    if (relevant.length === 0) {
      return { results: [] };
    }

    // Reuse the existing rate-limited ForecastController once per check batch.
    await readUsage();
    const view = getForecastView();
    const atMs = view.nowMs;
    const currentLastResetAtMs = getLastResetAtMs();
    const results: GuestWaitCheckOutcome[] = [];

    for (const entry of relevant) {
      const parsed = parseResetWindowParams(entry.args);
      if (!parsed.ok) {
        activeWaitIds.delete(entry.id);
        results.push({ id: entry.id, complete: true });
        continue;
      }
      const params = parsed.params;
      const waitState = parseWaitState(entry.state, atMs);
      const nextState: ResetWindowWaitState = {
        ...waitState,
        baselineLastResetAtMs: waitState.baselineLastResetAtMs ?? currentLastResetAtMs,
        lastCheckedAtMs: atMs,
      };

      const snap = view.snapshot && !view.expired ? view.snapshot : null;
      if (!snap || view.stale) {
        // Never fire on stale/outage or expired forecasts; update pending label only.
        results.push({
          id: entry.id,
          fired: false,
          state: nextState,
          label: formatPendingLabel(params, view),
        });
        continue;
      }

      const announcement = snap.announcement;
      const activeAnnouncement = announcement !== null
        && (announcement.deadlineMs === null || atMs <= announcement.deadlineMs);

      const triggers: string[] = [];
      if (params.onAnnouncement && activeAnnouncement) {
        const label = announcement.kind === 'banked' ? 'Banked grant' : 'Global reset';
        triggers.push(`${label} announced`);
      }

      const oddsVisible = !announcement || !announcement.replacesOdds;
      if (oddsVisible) {
        if (params.minChance24h !== null && snap.p24 >= params.minChance24h) {
          triggers.push(`Next 24h ${snap.p24}% (target ${params.minChance24h}%)`);
        }
        if (params.minChance48h !== null && snap.p48 >= params.minChance48h) {
          triggers.push(`Next 48h ${snap.p48}% (target ${params.minChance48h}%)`);
        }
      }

      if (triggers.length > 0) {
        activeWaitIds.delete(entry.id);
        results.push({
          id: entry.id,
          fired: true,
          summary: buildFiredSummary(triggers, snap),
        });
        continue;
      }

      // Condition becomes inapplicable when:
      // 1. An active announcement replaces probability odds and the caller did not subscribe to announcements, or
      // 2. A confirmed reset advanced last_reset_at past the cycle baseline without triggering this wait.
      const oddsReplacedWithoutAnnouncementTrigger = !params.onAnnouncement && announcement !== null && announcement.replacesOdds;
      const resetBaseline = waitState.baselineLastResetAtMs ?? waitState.startedAtMs;
      const resetAlreadyOccurred = currentLastResetAtMs !== null && currentLastResetAtMs > resetBaseline;
      if (oddsReplacedWithoutAnnouncementTrigger || resetAlreadyOccurred) {
        activeWaitIds.delete(entry.id);
        results.push({ id: entry.id, complete: true });
        continue;
      }

      results.push({
        id: entry.id,
        fired: false,
        state: nextState,
        label: formatPendingLabel(params, view),
      });
    }

    return { results };
  };

  const stop = async (request: GuestWaitStopRequest): Promise<void> => {
    if (request.wait.type === WAIT_RESET_WINDOW_ID) {
      activeWaitIds.delete(request.wait.id);
    }
  };

  return {
    start,
    check,
    stop,
    getActiveCount: (): number => activeWaitIds.size,
    hasActiveWait: (id: string): boolean => activeWaitIds.has(id),
  };
}
