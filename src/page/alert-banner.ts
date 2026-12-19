import type { ServiceStateResponse } from '../alerts-contract';
import { formatPercent, formatRelativeTime } from '../locale';
import { formatTimestamp } from '../timezone';

export const RECENT_ALERT_WINDOW_MS = 60 * 60_000;

export type TopAlertHighlight = {
  tone: 'info' | 'warning';
  title: string;
  body: string;
  coversAnnouncement: boolean;
};

export function buildTopAlertHighlight(
  state: ServiceStateResponse | null,
  nowMs: number,
  locale: string,
  timeZoneOverride?: string,
): TopAlertHighlight | null {
  if (!state) return null;

  const { forecast, alertState, settings } = state;
  const snap = forecast.snapshot && !forecast.expired ? forecast.snapshot : null;
  const lastMs = alertState.lastNotifiedAtMs;
  const recentDelivered = alertState.lastDeliveryStatus === 'delivered'
    && lastMs !== null
    && nowMs >= lastMs
    && nowMs - lastMs <= RECENT_ALERT_WINDOW_MS;

  const formatTime = (ms: number): string => formatTimestamp(ms, {
    timeZone: timeZoneOverride ?? settings.timeZone,
    locale,
    hostTimeZone: state.hostTimeZone ?? 'UTC',
  });

  const deliveredSuffix = recentDelivered
    ? ` Alert delivered ${formatRelativeTime(lastMs!, nowMs, locale)} (${formatTime(lastMs!)}).`
    : '';

  if (snap?.announcement) {
    const { announcement } = snap;
    const active = announcement.deadlineMs === null || nowMs <= announcement.deadlineMs;
    if (active) {
      const isBanked = announcement.kind === 'banked';
      const title = isBanked ? 'Banked reset grant announced' : 'Global reset announced';
      const deadlinePart = announcement.deadlineMs !== null
        ? `Expected by ${formatTime(announcement.deadlineMs)}.`
        : 'Active commitment reported by the tracker.';
      const caveatPart = isBanked ? ' Eligibility varies by account.' : '';
      return {
        tone: isBanked && !recentDelivered ? 'info' : 'warning',
        title,
        body: `${deadlinePart}${caveatPart}${deliveredSuffix}`,
        coversAnnouncement: true,
      };
    }
  }

  if (!recentDelivered) return null;

  const showOdds = snap !== null && (!snap.announcement || !snap.announcement.replacesOdds);
  const threshold = settings.threshold;
  const high24 = showOdds && snap.p24 >= threshold;
  const high48 = showOdds && snap.p48 >= threshold;

  let title = 'Recent alert delivered';
  let tone: 'info' | 'warning' = 'info';
  if (high24) {
    title = `Reset alert active: Next 24h at ${formatPercent(snap.p24, locale)}`;
    tone = 'warning';
  } else if (high48) {
    title = `Reset alert active: Next 48h at ${formatPercent(snap.p48, locale)}`;
    tone = 'warning';
  }

  const deliveredPart = `Delivered ${formatRelativeTime(lastMs!, nowMs, locale)} (${formatTime(lastMs!)}).`;
  const oddsPart = showOdds
    ? ` Next 24h: ${formatPercent(snap.p24, locale)} · Next 48h: ${formatPercent(snap.p48, locale)}.`
    : '';

  return {
    tone,
    title,
    body: `${deliveredPart}${oddsPart}`,
    coversAnnouncement: false,
  };
}
