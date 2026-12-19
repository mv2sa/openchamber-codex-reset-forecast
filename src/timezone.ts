import { isOpenChamberLocale } from '@openchamber/sdk';

export const AUTO_TIME_ZONE = 'auto' as const;
export const DEFAULT_TIME_ZONE = AUTO_TIME_ZONE;
export const MAX_TIME_ZONE_LENGTH = 64;

const DEFAULT_FORMAT_LOCALE = 'en';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const IANA_TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){1,2}$/;
const HOST_TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

export type TimeZonePreset = {
  value: string;
  label: string;
};

export const COMMON_TIME_ZONES: readonly TimeZonePreset[] = Object.freeze([
  { value: 'UTC', label: 'UTC' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (America/Los_Angeles)' },
  { value: 'America/Denver', label: 'Mountain Time (America/Denver)' },
  { value: 'America/Chicago', label: 'Central Time (America/Chicago)' },
  { value: 'America/New_York', label: 'Eastern Time (America/New_York)' },
  { value: 'America/Sao_Paulo', label: 'Sao Paulo (America/Sao_Paulo)' },
  { value: 'Europe/London', label: 'London (Europe/London)' },
  { value: 'Europe/Berlin', label: 'Central Europe (Europe/Berlin)' },
  { value: 'Asia/Tokyo', label: 'Tokyo (Asia/Tokyo)' },
  { value: 'Australia/Sydney', label: 'Sydney (Australia/Sydney)' },
]);

function safeFormatLocale(locale: unknown): string {
  if (typeof locale !== 'string') return DEFAULT_FORMAT_LOCALE;
  const trimmed = locale.trim();
  if (!isOpenChamberLocale(trimmed)) return DEFAULT_FORMAT_LOCALE;
  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    return canonical ?? DEFAULT_FORMAT_LOCALE;
  } catch {
    return DEFAULT_FORMAT_LOCALE;
  }
}

function isRuntimeSupportedZone(zone: string): boolean {
  if (zone === 'UTC') return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function formatUtcTime(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

// Pure wire syntax checks (independent of the local runtime's ICU tzdata version).
export function isWellFormedIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH) return false;
  if (value !== value.trim()) return false;
  return value === 'UTC' || IANA_TIME_ZONE_RE.test(value);
}

// Host-reported zones may include legacy single-token IDs like PST8PDT or CET.
export function isWellFormedHostTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH) return false;
  if (value !== value.trim()) return false;
  return HOST_TIME_ZONE_RE.test(value);
}

export function isWellFormedTimeZone(value: unknown): value is string {
  return value === AUTO_TIME_ZONE || isWellFormedIanaTimeZone(value);
}

// Strict validation for user-configured time zones (syntax + runtime ICU support).
export function isValidIanaTimeZone(value: unknown): value is string {
  if (!isWellFormedIanaTimeZone(value)) return false;
  return isRuntimeSupportedZone(value);
}

export function isValidHostTimeZone(value: unknown): value is string {
  if (!isWellFormedHostTimeZone(value)) return false;
  return isRuntimeSupportedZone(value);
}

export function isValidTimeZone(value: unknown): value is string {
  if (value === AUTO_TIME_ZONE) return true;
  return isValidIanaTimeZone(value);
}

// Normalizes and checks syntax only (used in the page so the host service decides ICU support on save).
export function normalizeTimeZoneSyntax(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === AUTO_TIME_ZONE) return AUTO_TIME_ZONE;
  if (trimmed.toUpperCase() === 'UTC') return 'UTC';
  return isWellFormedIanaTimeZone(trimmed) ? trimmed : null;
}

export function normalizeTimeZoneInput(raw: unknown): string | null {
  const syntax = normalizeTimeZoneSyntax(raw);
  if (syntax === null) return null;
  return isValidTimeZone(syntax) ? syntax : null;
}

export function getHostTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidHostTimeZone(resolved)) return resolved;
  } catch {
    /* Fall back to UTC if host timezone is unavailable. */
  }
  return 'UTC';
}

export type ResolvedTimeZone = {
  timeZone: string;
  fellBackToUtc: boolean;
  requested: string;
};

export function resolveTimeZoneInfo(setting: string | undefined, hostTimeZone?: string): ResolvedTimeZone {
  if (!setting || setting === AUTO_TIME_ZONE) {
    if (hostTimeZone !== undefined) {
      if (isValidHostTimeZone(hostTimeZone)) {
        return { timeZone: hostTimeZone, fellBackToUtc: false, requested: hostTimeZone };
      }
      // Do not silently substitute a remote browser's local zone for an unrecognized server hostTimeZone.
      return { timeZone: 'UTC', fellBackToUtc: true, requested: hostTimeZone };
    }
    const local = getHostTimeZone();
    return { timeZone: local, fellBackToUtc: false, requested: local };
  }
  if (isValidIanaTimeZone(setting)) {
    return { timeZone: setting, fellBackToUtc: false, requested: setting };
  }
  return { timeZone: 'UTC', fellBackToUtc: true, requested: setting };
}

export function resolveEffectiveTimeZone(setting: string | undefined, hostTimeZone?: string): string {
  return resolveTimeZoneInfo(setting, hostTimeZone).timeZone;
}

export function formatTimestamp(
  ms: number,
  options?: { timeZone?: string; locale?: string; hostTimeZone?: string },
): string {
  const effectiveTz = resolveEffectiveTimeZone(options?.timeZone ?? 'UTC', options?.hostTimeZone);
  if (effectiveTz === 'UTC' || effectiveTz === 'Etc/UTC') {
    return formatUtcTime(ms);
  }
  const safeLocale = safeFormatLocale(options?.locale);
  try {
    return new Intl.DateTimeFormat(safeLocale, {
      timeZone: effectiveTz,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(ms));
  } catch {
    return formatUtcTime(ms);
  }
}
