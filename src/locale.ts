import { isOpenChamberLocale } from '@openchamber/sdk';
import { formatAge } from './forecast';

export const DEFAULT_LOCALE = 'en';

export function normalizeLocale(value: unknown, fallback: string = DEFAULT_LOCALE): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!isOpenChamberLocale(trimmed)) return fallback;
  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    return canonical ?? fallback;
  } catch {
    return fallback;
  }
}

export function formatRelativeAge(ageMs: number, locale: string = DEFAULT_LOCALE): string {
  const safeAgeMs = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
  const safeLocale = normalizeLocale(locale);
  try {
    const rtf = new Intl.RelativeTimeFormat(safeLocale, { numeric: 'auto', style: 'short' });
    const mins = Math.floor(safeAgeMs / 60_000);
    if (mins < 1) return rtf.format(0, 'second');
    if (mins < 60) return rtf.format(-mins, 'minute');
    const hours = Math.floor(mins / 60);
    if (hours < 24) return rtf.format(-hours, 'hour');
    const days = Math.floor(hours / 24);
    return rtf.format(-days, 'day');
  } catch {
    return formatAge(safeAgeMs);
  }
}

export function formatRelativeTime(timestampMs: number, nowMs: number, locale: string = DEFAULT_LOCALE): string {
  return formatRelativeAge(Math.max(0, nowMs - timestampMs), locale);
}

export function formatPercent(percent: number, locale: string = DEFAULT_LOCALE): string {
  const safeLocale = normalizeLocale(locale);
  try {
    return new Intl.NumberFormat(safeLocale, {
      style: 'percent',
      maximumFractionDigits: 0,
    }).format(percent / 100);
  } catch {
    return `${percent}%`;
  }
}
