// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = new WeakMap;
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== undefined)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1000));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;
// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);
// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_IDLE_MS = 10 * 60000;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);
// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var OPENCHAMBER_LOCALE_ENV = "OPENCHAMBER_LOCALE";
var OPENCHAMBER_LOCALE_HEADER = "x-openchamber-locale";
var OPENCHAMBER_LOCALE_MAX = 32;
var isLanguageTag = (value) => {
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
};
var isOpenChamberLocale = (value) => String(value) === value && value.length <= OPENCHAMBER_LOCALE_MAX && isLanguageTag(value);
var SERVICE_HOST_TIMEOUT_MS = 30000;
var SERVICE_SCHEDULE_PATH = "/schedule";
var SERVICE_SCHEDULE_WIRE_VERSION = 1;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var readServiceScheduleRequest = (body) => {
  let wire;
  try {
    wire = JSON.parse(body);
  } catch {
    return null;
  }
  if (Object(wire) !== wire || wire === null)
    return null;
  const { v, requestId, id, at } = wire;
  if (v !== SERVICE_SCHEDULE_WIRE_VERSION)
    return null;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (String(id) !== id || id.length === 0)
    return null;
  if (!Number.isFinite(at))
    return null;
  return { v: SERVICE_SCHEDULE_WIRE_VERSION, requestId, id, at: Number(at) };
};
var MENTIONS_IDLE_MS = 10 * 60000;
class ServiceHostError extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
}
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== undefined)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === undefined ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    readLocale: () => call("locale.read", {}).then(({ locale }) => locale),
    opencodePlugin: {
      getOptions: () => call("opencodePlugin.getOptions", {}),
      setOptions: (options, update) => {
        const input = { options };
        if (update?.unset !== undefined)
          input.unset = update.unset;
        if (update?.replace !== undefined)
          input.replace = update.replace;
        return call("opencodePlugin.setOptions", input);
      }
    },
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark }),
    notify: (input) => call("notifications.send", input),
    providerAccounts: {
      list: () => call("providerAccounts.list", {}).then(({ providers }) => providers),
      activate: (input) => call("providerAccounts.activate", input)
    }
  };
};
// node_modules/@openchamber/sdk/dist/waits.js
var WAITS_START_PATH = "/waits/start";
var WAITS_CHECK_PATH = "/waits/check";
var WAITS_STOP_PATH = "/waits/stop";
var WAITS_WIRE_VERSION = 1;
var WAIT_SUMMARY_MAX = 2000;
var WAIT_LABEL_MAX = 80;
var parseBody = (body) => {
  try {
    const parsed = JSON.parse(body);
    return Object(parsed) === parsed && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
var argsOf = (wire) => {
  if (Object(wire) !== wire || wire === undefined || Array.isArray(wire))
    return null;
  const args = {};
  for (const [name, entry] of Object.entries(wire)) {
    if (String(entry) !== entry && !Number.isFinite(entry) && entry !== true && entry !== false)
      return null;
    args[name] = entry;
  }
  return args;
};
var readWaitStartRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId, wait } = wire;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(wait) !== wait || wait === undefined)
    return null;
  const { id, type, session } = wait;
  if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
    return null;
  const args = argsOf(wait.args);
  if (!args)
    return null;
  if (Object(session) !== session || session === undefined)
    return null;
  const sessionId = session.id;
  if (String(sessionId) !== sessionId || sessionId.length === 0)
    return null;
  const directory = session.directory;
  if (directory !== null && (String(directory) !== directory || directory.length === 0))
    return null;
  return { v: WAITS_WIRE_VERSION, requestId, wait: { id, type, args, session: { id: sessionId, directory } } };
};
var readWaitStopRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId, wait } = wire;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(wait) !== wait || wait === undefined || wait.state === undefined)
    return null;
  const { id, type, state } = wait;
  if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
    return null;
  const args = argsOf(wait.args);
  if (!args)
    return null;
  return { v: WAITS_WIRE_VERSION, requestId, wait: { id, type, args, state } };
};
var readWaitCheckRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId } = wire;
  if (String(requestId) !== requestId || requestId.length === 0 || !Array.isArray(wire.waits))
    return null;
  const waits = [];
  for (const entry of wire.waits) {
    if (Object(entry) !== entry || entry.state === undefined)
      return null;
    const { id, type, state } = entry;
    if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
      return null;
    const args = argsOf(entry.args);
    if (!args)
      return null;
    waits.push({ id, type, args, state });
  }
  return { v: WAITS_WIRE_VERSION, requestId, waits };
};
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
// node_modules/@openchamber/sdk/dist/opencode-plugin.js
var RESERVED_OPTION_KEYS = new Set(["prototype", "constructor"]);
// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 60000;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "TOO_MANY_NOTIFICATIONS",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);
var HOST_PUSH_TYPES = new Set([
  "workspace",
  "shells",
  "knowledge",
  "workflow-runs",
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
  "opencode-plugin-options",
  "session-lifecycle",
  "item",
  "resolve",
  "action",
  "service-event",
  "status-control-event",
  "popover-closed",
  "file-open",
  "file-snapshot",
  "file-saved",
  "generate-late",
  "microphone-audio",
  "microphone-ended"
]);
// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 60000;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 60000;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 60000;
var TRACKER_PROVIDER_IDLE_MS = 10 * 60000;
var QUOTA_PROVIDER_WIRE_VERSION = 1;
var QUOTA_PROVIDER_METHODS = ["usage.read"];
var QUOTA_PROVIDER_IDLE_MS = 10 * 60000;
var isQuotaProviderMethod = (value) => QUOTA_PROVIDER_METHODS.some((method) => method === value);
var readQuotaProviderRequest = (body) => {
  let wire;
  try {
    const parsed = JSON.parse(body);
    if (Object(parsed) !== parsed || parsed === null)
      return null;
    wire = parsed;
  } catch {
    return null;
  }
  const { v, requestId, method, provider, input } = wire;
  if (v !== QUOTA_PROVIDER_WIRE_VERSION)
    return null;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (String(provider) !== provider || provider.length === 0)
    return null;
  if (String(method) !== method || !isQuotaProviderMethod(method))
    return null;
  if (Object(input) !== input || input === null || input === undefined || Array.isArray(input))
    return null;
  const { credentials } = input;
  if (Object(credentials) !== credentials || credentials === null || Array.isArray(credentials))
    return null;
  if (Object.values(Object(credentials)).some((credential) => Object(credential) !== credential || credential === null || Array.isArray(credential)))
    return null;
  return { v: QUOTA_PROVIDER_WIRE_VERSION, requestId, method, provider, input: { credentials } };
};
// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);
// src/service-runtime.ts
import { randomUUID as randomUUID5 } from "node:crypto";

// src/alerts.ts
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// src/timezone.ts
var AUTO_TIME_ZONE = "auto";
var DEFAULT_TIME_ZONE = AUTO_TIME_ZONE;
var MAX_TIME_ZONE_LENGTH = 64;
var DEFAULT_FORMAT_LOCALE = "en";
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
var IANA_TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){1,2}$/;
var HOST_TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
var COMMON_TIME_ZONES = Object.freeze([
  { value: "UTC", label: "UTC" },
  { value: "America/Los_Angeles", label: "Pacific Time (America/Los_Angeles)" },
  { value: "America/Denver", label: "Mountain Time (America/Denver)" },
  { value: "America/Chicago", label: "Central Time (America/Chicago)" },
  { value: "America/New_York", label: "Eastern Time (America/New_York)" },
  { value: "America/Sao_Paulo", label: "Sao Paulo (America/Sao_Paulo)" },
  { value: "Europe/London", label: "London (Europe/London)" },
  { value: "Europe/Berlin", label: "Central Europe (Europe/Berlin)" },
  { value: "Asia/Tokyo", label: "Tokyo (Asia/Tokyo)" },
  { value: "Australia/Sydney", label: "Sydney (Australia/Sydney)" }
]);
function safeFormatLocale(locale) {
  if (typeof locale !== "string")
    return DEFAULT_FORMAT_LOCALE;
  const trimmed = locale.trim();
  if (!isOpenChamberLocale(trimmed))
    return DEFAULT_FORMAT_LOCALE;
  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    return canonical ?? DEFAULT_FORMAT_LOCALE;
  } catch {
    return DEFAULT_FORMAT_LOCALE;
  }
}
function isRuntimeSupportedZone(zone) {
  if (zone === "UTC")
    return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
function formatUtcTime(ms) {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}
function isWellFormedIanaTimeZone(value) {
  if (typeof value !== "string")
    return false;
  if (value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH)
    return false;
  if (value !== value.trim())
    return false;
  return value === "UTC" || IANA_TIME_ZONE_RE.test(value);
}
function isWellFormedHostTimeZone(value) {
  if (typeof value !== "string")
    return false;
  if (value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH)
    return false;
  if (value !== value.trim())
    return false;
  return HOST_TIME_ZONE_RE.test(value);
}
function isWellFormedTimeZone(value) {
  return value === AUTO_TIME_ZONE || isWellFormedIanaTimeZone(value);
}
function isValidIanaTimeZone(value) {
  if (!isWellFormedIanaTimeZone(value))
    return false;
  return isRuntimeSupportedZone(value);
}
function isValidHostTimeZone(value) {
  if (!isWellFormedHostTimeZone(value))
    return false;
  return isRuntimeSupportedZone(value);
}
function isValidTimeZone(value) {
  if (value === AUTO_TIME_ZONE)
    return true;
  return isValidIanaTimeZone(value);
}
function normalizeTimeZoneSyntax(raw) {
  if (typeof raw !== "string")
    return null;
  const trimmed = raw.trim();
  if (trimmed === AUTO_TIME_ZONE)
    return AUTO_TIME_ZONE;
  if (trimmed.toUpperCase() === "UTC")
    return "UTC";
  return isWellFormedIanaTimeZone(trimmed) ? trimmed : null;
}
function normalizeTimeZoneInput(raw) {
  const syntax = normalizeTimeZoneSyntax(raw);
  if (syntax === null)
    return null;
  return isValidTimeZone(syntax) ? syntax : null;
}
function getHostTimeZone() {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidHostTimeZone(resolved))
      return resolved;
  } catch {}
  return "UTC";
}
function resolveTimeZoneInfo(setting, hostTimeZone) {
  if (!setting || setting === AUTO_TIME_ZONE) {
    if (hostTimeZone !== undefined) {
      if (isValidHostTimeZone(hostTimeZone)) {
        return { timeZone: hostTimeZone, fellBackToUtc: false, requested: hostTimeZone };
      }
      return { timeZone: "UTC", fellBackToUtc: true, requested: hostTimeZone };
    }
    const local = getHostTimeZone();
    return { timeZone: local, fellBackToUtc: false, requested: local };
  }
  if (isValidIanaTimeZone(setting)) {
    return { timeZone: setting, fellBackToUtc: false, requested: setting };
  }
  return { timeZone: "UTC", fellBackToUtc: true, requested: setting };
}
function resolveEffectiveTimeZone(setting, hostTimeZone) {
  return resolveTimeZoneInfo(setting, hostTimeZone).timeZone;
}
function formatTimestamp(ms, options) {
  const effectiveTz = resolveEffectiveTimeZone(options?.timeZone ?? "UTC", options?.hostTimeZone);
  if (effectiveTz === "UTC" || effectiveTz === "Etc/UTC") {
    return formatUtcTime(ms);
  }
  const safeLocale = safeFormatLocale(options?.locale);
  try {
    return new Intl.DateTimeFormat(safeLocale, {
      timeZone: effectiveTz,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).format(new Date(ms));
  } catch {
    return formatUtcTime(ms);
  }
}

// src/forecast.ts
var SOURCE_HOST = "codex-reset.com";
var MAX_STALE_MS = 15 * 60000;
var MAX_FUTURE_MS = 5 * 60000;
var MAX_CACHE_MS = 24 * 60 * 60000;
var MAX_EPOCH_MS = 8640000000000000;
var MAX_ID_LENGTH = 128;
var ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
var COMMITMENT_TYPES = new Set(["dated_commitment", "commitment"]);
var isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var isEpochMs = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;
var row = (valueLabel) => ({ usedPercent: null, valueLabel });
var isFresh = (ms, nowMs) => nowMs - ms <= MAX_STALE_MS && ms - nowMs <= MAX_FUTURE_MS;
var addReasonRow = (windows, reason) => {
  if (reason === "retry-unknown")
    windows.Retry = row("Time unknown");
  else if (reason === "storage")
    windows.Storage = row("Unavailable");
};
var unavailable = (reason) => {
  const windows = { Status: row("Forecast unavailable") };
  addReasonRow(windows, reason);
  windows.Source = row(SOURCE_HOST);
  return { ok: true, configured: true, usage: { windows } };
};
var readId = (v) => {
  if (typeof v !== "string")
    return null;
  const s = v.trim();
  return s.length > 0 && s.length <= MAX_ID_LENGTH ? s : null;
};
var readPct = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null;
var readResetKind = (v) => v === undefined || v === null ? "absent" : v === "global" || v === "banked" ? v : "invalid";
var parseIsoMs = (v) => {
  if (typeof v !== "string")
    return null;
  const m = ISO_RE.exec(v);
  if (!m)
    return null;
  const ms = Date.parse(v);
  if (!isEpochMs(ms))
    return null;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return day.getUTCFullYear() === Number(m[1]) && day.getUTCMonth() + 1 === Number(m[2]) && day.getUTCDate() === Number(m[3]) ? ms : null;
};
var formatUtc = formatUtcTime;
var formatAge = (ageMs) => {
  const mins = Math.floor(Math.max(0, ageMs) / 60000);
  if (mins < 1)
    return "<1m old";
  if (mins < 60)
    return `${mins}m old`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h old` : `${h}h ${m}m old`;
};
var readDeadline = (win, atMs) => {
  if (!isObj(win) || win.target_kind !== "deadline")
    return null;
  const target = parseIsoMs(win.target_at);
  return target !== null && target >= atMs ? target : null;
};
var readFreshOutlook = (outlook, nowMs) => {
  if (!outlook)
    return null;
  const ms = parseIsoMs(outlook.updated_at);
  return ms !== null && isFresh(ms, nowMs) ? outlook : null;
};
var parseCommitment = (sig, nowMs, allowMissingId) => {
  const id = readId(sig.tweet_id);
  if (id === null && !(allowMissingId && (sig.tweet_id === undefined || sig.tweet_id === null)))
    return null;
  const atMs = parseIsoMs(sig.at);
  if (atMs === null || atMs - nowMs > MAX_FUTURE_MS)
    return null;
  if (sig.kind !== undefined && sig.kind !== "signal")
    return null;
  if (sig.delivery_destination !== undefined && sig.delivery_destination !== "alerts")
    return null;
  const sigType = typeof sig.signal_type === "string" ? sig.signal_type : undefined;
  const band = isObj(sig.score) && typeof sig.score.band === "string" ? sig.score.band : undefined;
  if (sigType !== undefined) {
    if (!COMMITMENT_TYPES.has(sigType) || band !== undefined && !COMMITMENT_TYPES.has(band))
      return null;
  } else if (band === undefined || !COMMITMENT_TYPES.has(band)) {
    return null;
  }
  return { id, atMs };
};
var inspectBoundAlert = (alert, id, atMs) => {
  if (id === null || !isObj(alert) || readId(alert.id) !== id)
    return { suppressed: false, deadlineMs: null };
  if (alert.source_at !== undefined && parseIsoMs(alert.source_at) !== atMs)
    return { suppressed: false, deadlineMs: null };
  if (alert.corrected === true || typeof alert.state === "string" && alert.state !== "active") {
    return { suppressed: true, deadlineMs: null };
  }
  const activeWatch = alert.kind === "watch" && alert.state === "active";
  return { suppressed: false, deadlineMs: activeWatch ? readDeadline(alert.window, atMs) : null };
};
var isSupersededByOpportunity = (outlook, atMs, kind) => {
  if (!outlook || !isObj(outlook.last_opportunity))
    return false;
  const oppMs = parseIsoMs(outlook.last_opportunity.at);
  if (oppMs === null || oppMs < atMs)
    return false;
  const types = outlook.last_opportunity.types;
  return !Array.isArray(types) || types.length === 0 || types.includes(kind);
};
var resolveAnnouncement = (payload, lastResetAtMs, nowMs) => {
  const rawOutlook = isObj(payload.reset_outlook) ? payload.reset_outlook : null;
  const freshOutlook = readFreshOutlook(rawOutlook, nowMs);
  const outlookUsable = freshOutlook !== null && (freshOutlook.mode === undefined || freshOutlook.mode === "announced");
  const rawDisplay = rawOutlook && isObj(rawOutlook.display_signal) ? rawOutlook.display_signal : null;
  const primary = isObj(payload.official_signal) ? payload.official_signal : null;
  let signal;
  let base;
  let kind;
  let extraWindow;
  let replacesOdds;
  if (primary) {
    if (typeof payload.mode === "string" && payload.mode !== "announced")
      return null;
    base = parseCommitment(primary, nowMs, true);
    if (!base)
      return null;
    const ownKind = readResetKind(primary.reset_type);
    if (ownKind === "invalid")
      return null;
    let boundKind = "absent";
    const displayMatches = base.id !== null && rawDisplay !== null && readId(rawDisplay.tweet_id) === base.id && (rawDisplay.at === undefined || parseIsoMs(rawDisplay.at) === base.atMs);
    if (displayMatches) {
      const displayKind = readResetKind(rawDisplay.reset_type);
      if (displayKind === "invalid")
        return null;
      if (outlookUsable) {
        boundKind = displayKind;
        extraWindow = rawDisplay.window;
      } else if (displayKind === "banked" && ownKind !== "banked") {
        return null;
      }
    }
    if (ownKind !== "absent" && boundKind !== "absent" && ownKind !== boundKind)
      return null;
    signal = primary;
    kind = boundKind !== "absent" ? boundKind : ownKind !== "absent" ? ownKind : "global";
    replacesOdds = true;
  } else {
    if (!freshOutlook || freshOutlook.mode !== "announced" || !rawDisplay)
      return null;
    if (readResetKind(rawDisplay.reset_type) !== "banked")
      return null;
    signal = rawDisplay;
    base = parseCommitment(signal, nowMs, false);
    if (!base)
      return null;
    kind = "banked";
    replacesOdds = false;
  }
  if (replacesOdds && lastResetAtMs !== null && lastResetAtMs >= base.atMs)
    return null;
  if (isSupersededByOpportunity(freshOutlook, base.atMs, kind))
    return null;
  const alert = inspectBoundAlert(payload.latest_alert, base.id, base.atMs);
  if (alert.suppressed)
    return null;
  const deadlineMs = readDeadline(signal.window, base.atMs) ?? alert.deadlineMs ?? readDeadline(extraWindow, base.atMs);
  return {
    announcement: { kind, deadlineMs, replacesOdds },
    key: `${kind}:${base.atMs}:${deadlineMs ?? "none"}`
  };
};
var parseForecast = (payload, nowMs) => {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0)
    return { ok: false, error: "Forecast timestamp is invalid" };
  if (!isObj(payload))
    return { ok: false, error: "Forecast data is invalid" };
  const updatedAtMs = parseIsoMs(payload.updated_at);
  if (updatedAtMs === null)
    return { ok: false, error: "Forecast data is invalid" };
  if (nowMs - updatedAtMs > MAX_STALE_MS)
    return { ok: false, error: "Forecast data is stale" };
  if (updatedAtMs - nowMs > MAX_FUTURE_MS)
    return { ok: false, error: "Forecast timestamp is invalid" };
  if (!isObj(payload.probabilities))
    return { ok: false, error: "Forecast data is invalid" };
  const p24 = readPct(payload.probabilities.rounded_24h);
  const p48 = readPct(payload.probabilities.rounded_48h);
  if (p24 === null || p48 === null || p48 < p24)
    return { ok: false, error: "Forecast data is invalid" };
  let lastResetAtMs = null;
  if (payload.last_reset_at !== undefined && payload.last_reset_at !== null) {
    lastResetAtMs = parseIsoMs(payload.last_reset_at);
    if (lastResetAtMs === null || lastResetAtMs - nowMs > MAX_FUTURE_MS || lastResetAtMs - updatedAtMs > MAX_FUTURE_MS) {
      return { ok: false, error: "Forecast data is invalid" };
    }
  }
  if (payload.official_signal !== undefined && payload.official_signal !== null && !isObj(payload.official_signal)) {
    return { ok: false, error: "Forecast data is invalid" };
  }
  const resolved = resolveAnnouncement(payload, lastResetAtMs, nowMs);
  return {
    ok: true,
    observation: {
      snapshot: {
        updatedAtMs,
        p24,
        p48,
        announcement: resolved?.announcement ?? null
      },
      lastResetAtMs,
      announcementKey: resolved?.key ?? null
    }
  };
};
function isValidSnapshot(value) {
  if (!isObj(value))
    return false;
  if (Object.keys(value).length !== 4)
    return false;
  if (!Object.hasOwn(value, "updatedAtMs") || !Object.hasOwn(value, "p24") || !Object.hasOwn(value, "p48") || !Object.hasOwn(value, "announcement")) {
    return false;
  }
  if (!isEpochMs(value.updatedAtMs))
    return false;
  const p24 = readPct(value.p24);
  const p48 = readPct(value.p48);
  if (p24 === null || p48 === null || p48 < p24)
    return false;
  if (value.announcement === null)
    return true;
  if (!isObj(value.announcement) || Object.keys(value.announcement).length !== 3)
    return false;
  if (!Object.hasOwn(value.announcement, "kind") || !Object.hasOwn(value.announcement, "deadlineMs") || !Object.hasOwn(value.announcement, "replacesOdds")) {
    return false;
  }
  const { kind, deadlineMs, replacesOdds } = value.announcement;
  if (kind !== "global" && kind !== "banked")
    return false;
  if (typeof replacesOdds !== "boolean")
    return false;
  return deadlineMs === null || isEpochMs(deadlineMs);
}
function forecastObservation(payload, nowMs) {
  const parsed = parseForecast(payload, nowMs);
  return parsed.ok ? parsed.observation : null;
}
function renderSnapshot(snapshot, nowMs, stale, reason, formatOptions) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > MAX_EPOCH_MS) {
    return unavailable(reason);
  }
  if (snapshot === null || !isValidSnapshot(snapshot))
    return unavailable(reason);
  if (snapshot.updatedAtMs - nowMs > MAX_FUTURE_MS)
    return unavailable(reason);
  const ageMs = nowMs - snapshot.updatedAtMs;
  if (ageMs >= MAX_CACHE_MS)
    return unavailable(reason);
  const isStale = stale || ageMs > MAX_STALE_MS;
  const windows = {};
  if (isStale)
    windows.Stale = row(formatAge(ageMs));
  const formatTime = (ms) => formatOptions?.timeZone ? formatTimestamp(ms, formatOptions) : formatUtc(ms);
  const { announcement, p24, p48, updatedAtMs } = snapshot;
  if (!announcement || !announcement.replacesOdds) {
    windows[isStale ? "24h forecast" : "Next 24h"] = row(`${p24}% chance`);
    windows[isStale ? "48h forecast" : "Next 48h"] = row(`${p48}% chance`);
  }
  if (announcement) {
    const label = announcement.kind === "banked" ? "Banked grant" : "Global reset";
    if (announcement.deadlineMs !== null && nowMs > announcement.deadlineMs) {
      windows[label] = row("Awaiting confirmation");
    } else {
      windows[label] = row("Announced");
      if (announcement.deadlineMs !== null)
        windows["Expected by"] = row(formatTime(announcement.deadlineMs));
    }
  }
  windows["As of"] = row(formatTime(updatedAtMs));
  addReasonRow(windows, reason);
  windows["Source"] = row(SOURCE_HOST);
  return { ok: true, configured: true, usage: { windows } };
}

// src/alerts-contract.ts
var DEFAULT_THRESHOLD = 80;
var MIN_THRESHOLD = 1;
var MAX_THRESHOLD = 100;
var HYSTERESIS_POINTS = 10;
var FORECAST_UPDATED_TOPIC = "forecast-updated";
var DEFAULT_ALERT_SETTINGS = Object.freeze({
  enabled: true,
  threshold: DEFAULT_THRESHOLD,
  notify48h: true,
  notify24h: true,
  notifyGlobalReset: true,
  notifyBankedGrant: true,
  timeZone: DEFAULT_TIME_ZONE
});
var REQUIRED_SETTINGS_KEYS = [
  "enabled",
  "threshold",
  "notify48h",
  "notify24h",
  "notifyGlobalReset",
  "notifyBankedGrant"
];
var ALLOWED_SETTINGS_KEYS = new Set([
  ...REQUIRED_SETTINGS_KEYS,
  "timeZone"
]);
var isObj2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function isValidThreshold(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD;
}
function parseAlertSettingsWithMode(raw, mode) {
  if (!isObj2(raw))
    return null;
  const keys = Object.keys(raw);
  if (keys.some((key) => !ALLOWED_SETTINGS_KEYS.has(key)))
    return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key))
      return null;
  }
  if (typeof raw.enabled !== "boolean" || !isValidThreshold(raw.threshold) || typeof raw.notify48h !== "boolean" || typeof raw.notify24h !== "boolean" || typeof raw.notifyGlobalReset !== "boolean" || typeof raw.notifyBankedGrant !== "boolean") {
    return null;
  }
  const hasTimeZone = Object.hasOwn(raw, "timeZone");
  let timeZone = DEFAULT_TIME_ZONE;
  if (hasTimeZone) {
    if (mode === "strict") {
      if (!isValidTimeZone(raw.timeZone))
        return null;
      timeZone = raw.timeZone;
    } else if (mode === "wire") {
      if (!isWellFormedTimeZone(raw.timeZone))
        return null;
      timeZone = raw.timeZone;
    } else {
      if (!isWellFormedTimeZone(raw.timeZone))
        return null;
      timeZone = isValidTimeZone(raw.timeZone) ? raw.timeZone : DEFAULT_TIME_ZONE;
    }
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant,
    timeZone
  };
}
function parseCoreAlertSettings(raw) {
  if (!isObj2(raw))
    return null;
  const keys = Object.keys(raw);
  if (keys.length !== REQUIRED_SETTINGS_KEYS.length)
    return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key))
      return null;
  }
  if (typeof raw.enabled !== "boolean" || !isValidThreshold(raw.threshold) || typeof raw.notify48h !== "boolean" || typeof raw.notify24h !== "boolean" || typeof raw.notifyGlobalReset !== "boolean" || typeof raw.notifyBankedGrant !== "boolean") {
    return null;
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant
  };
}
function parsePersistedDisplaySettings(raw) {
  if (!isObj2(raw))
    return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !Object.hasOwn(raw, "timeZone"))
    return null;
  if (!isWellFormedTimeZone(raw.timeZone))
    return null;
  return { timeZone: isValidTimeZone(raw.timeZone) ? raw.timeZone : DEFAULT_TIME_ZONE };
}
function parseSettingsUpdate(raw) {
  if (!isObj2(raw))
    return null;
  const keys = Object.keys(raw);
  if (keys.some((key) => !ALLOWED_SETTINGS_KEYS.has(key)))
    return null;
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key))
      return null;
  }
  if (typeof raw.enabled !== "boolean" || !isValidThreshold(raw.threshold) || typeof raw.notify48h !== "boolean" || typeof raw.notify24h !== "boolean" || typeof raw.notifyGlobalReset !== "boolean" || typeof raw.notifyBankedGrant !== "boolean") {
    return null;
  }
  if (Object.hasOwn(raw, "timeZone")) {
    if (!isValidTimeZone(raw.timeZone))
      return null;
    return {
      enabled: raw.enabled,
      threshold: raw.threshold,
      notify48h: raw.notify48h,
      notify24h: raw.notify24h,
      notifyGlobalReset: raw.notifyGlobalReset,
      notifyBankedGrant: raw.notifyBankedGrant,
      timeZone: raw.timeZone
    };
  }
  return {
    enabled: raw.enabled,
    threshold: raw.threshold,
    notify48h: raw.notify48h,
    notify24h: raw.notify24h,
    notifyGlobalReset: raw.notifyGlobalReset,
    notifyBankedGrant: raw.notifyBankedGrant
  };
}
function parsePersistedAlertSettings(raw) {
  return parseAlertSettingsWithMode(raw, "persisted");
}

// src/alerts.ts
var MAX_STORE_BYTES = 4096;
var MAX_EPOCH_MS2 = 8640000000000000;
var MAX_KEY_LENGTH = 80;
var TAG_RESET_IMMINENT = "reset-imminent";
var TAG_BANKED_GRANT = "banked-grant";
var TAG_TEST = "test";
var EMPTY_ALERT_STATE = Object.freeze({
  lastResetAtMs: null,
  latched48h: false,
  latched24h: false,
  notifiedGlobalKey: null,
  notifiedBankedKey: null,
  lastNotifiedAtMs: null,
  lastDeliveryStatus: null
});
var isObj3 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var isEpochMs2 = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS2;
var isNullableEpochMs = (v) => v === null || isEpochMs2(v);
var isNullableKey = (v) => v === null || typeof v === "string" && v.length > 0 && v.length <= MAX_KEY_LENGTH;
var isDeliveryStatus = (v) => v === null || v === "delivered" || v === "muted" || v === "error";
var STATE_KEYS = [
  "lastResetAtMs",
  "latched48h",
  "latched24h",
  "notifiedGlobalKey",
  "notifiedBankedKey",
  "lastNotifiedAtMs",
  "lastDeliveryStatus"
];
function parseAlertState(raw) {
  if (!isObj3(raw))
    return null;
  const keys = Object.keys(raw);
  if (keys.length !== STATE_KEYS.length)
    return null;
  for (const key of STATE_KEYS) {
    if (!Object.hasOwn(raw, key))
      return null;
  }
  if (!isNullableEpochMs(raw.lastResetAtMs) || typeof raw.latched48h !== "boolean" || typeof raw.latched24h !== "boolean" || !isNullableKey(raw.notifiedGlobalKey) || !isNullableKey(raw.notifiedBankedKey) || !isNullableEpochMs(raw.lastNotifiedAtMs) || !isDeliveryStatus(raw.lastDeliveryStatus)) {
    return null;
  }
  return {
    lastResetAtMs: raw.lastResetAtMs,
    latched48h: raw.latched48h,
    latched24h: raw.latched24h,
    notifiedGlobalKey: raw.notifiedGlobalKey,
    notifiedBankedKey: raw.notifiedBankedKey,
    lastNotifiedAtMs: raw.lastNotifiedAtMs,
    lastDeliveryStatus: raw.lastDeliveryStatus
  };
}
function summarizeAlertState(state) {
  return {
    latched48h: state.latched48h,
    latched24h: state.latched24h,
    lastNotifiedAtMs: state.lastNotifiedAtMs,
    lastDeliveryStatus: state.lastDeliveryStatus
  };
}
function reconcileStateForSettingsChange(state, nextSettings, snapshot) {
  const next = { ...state };
  if (!snapshot || snapshot.p48 < nextSettings.threshold) {
    next.latched48h = false;
  }
  if (!snapshot || snapshot.p24 < nextSettings.threshold) {
    next.latched24h = false;
  }
  return next;
}
function planNotifications(observation, settings, state, nowMs, locale) {
  const { snapshot, lastResetAtMs, announcementKey } = observation;
  let next = { ...state };
  if (lastResetAtMs !== null) {
    if (next.lastResetAtMs !== null && lastResetAtMs > next.lastResetAtMs) {
      next = {
        ...next,
        lastResetAtMs,
        latched48h: false,
        latched24h: false,
        notifiedGlobalKey: null
      };
    } else if (next.lastResetAtMs === null) {
      next = { ...next, lastResetAtMs };
    }
  }
  const rearmFloor = Math.max(0, settings.threshold - HYSTERESIS_POINTS);
  if (next.latched48h && snapshot.p48 <= rearmFloor) {
    next.latched48h = false;
  }
  if (next.latched24h && snapshot.p24 <= rearmFloor) {
    next.latched24h = false;
  }
  if (!settings.enabled) {
    return { nextState: next, notifications: [] };
  }
  const notifications = [];
  const formatTime = (ms) => formatTimestamp(ms, { timeZone: settings.timeZone, locale });
  const asOf = formatTime(snapshot.updatedAtMs);
  const announcement = snapshot.announcement;
  const activeAnnouncement = announcement !== null && (announcement.deadlineMs === null || nowMs <= announcement.deadlineMs);
  if (activeAnnouncement && announcement.kind === "global") {
    const key = announcementKey ?? `global:${announcement.deadlineMs ?? "none"}`;
    if (settings.notifyGlobalReset && next.notifiedGlobalKey !== key) {
      const body = announcement.deadlineMs !== null ? `Expected by ${formatTime(announcement.deadlineMs)} · As of ${asOf} · codex-reset.com` : `As of ${asOf} · codex-reset.com`;
      notifications.push({
        kind: "global",
        request: {
          title: "Global reset announced",
          body,
          tag: TAG_RESET_IMMINENT
        },
        onDelivered: (current) => ({
          ...current,
          notifiedGlobalKey: key,
          latched48h: true,
          latched24h: true
        })
      });
    }
  } else if (!announcement || !announcement.replacesOdds) {
    if (settings.notify24h && !next.latched24h && snapshot.p24 >= settings.threshold) {
      notifications.push({
        kind: "24h",
        request: {
          title: `Reset likely within 24h (${snapshot.p24}%)`,
          body: `Next 24h: ${snapshot.p24}% · Next 48h: ${snapshot.p48}% · As of ${asOf} · codex-reset.com`,
          tag: TAG_RESET_IMMINENT
        },
        onDelivered: (current) => ({
          ...current,
          latched24h: true,
          latched48h: true
        })
      });
    } else if (settings.notify48h && !next.latched48h && snapshot.p48 >= settings.threshold) {
      notifications.push({
        kind: "48h",
        request: {
          title: `Reset likely within 48h (${snapshot.p48}%)`,
          body: `Next 48h: ${snapshot.p48}% · Next 24h: ${snapshot.p24}% · As of ${asOf} · codex-reset.com`,
          tag: TAG_RESET_IMMINENT
        },
        onDelivered: (current) => ({
          ...current,
          latched48h: true
        })
      });
    }
  }
  if (activeAnnouncement && announcement.kind === "banked") {
    const key = announcementKey ?? `banked:${announcement.deadlineMs ?? "none"}`;
    if (settings.notifyBankedGrant && next.notifiedBankedKey !== key) {
      const body = announcement.deadlineMs !== null ? `Expected by ${formatTime(announcement.deadlineMs)} · Eligibility varies by account · codex-reset.com` : "Eligibility varies by account · codex-reset.com";
      notifications.push({
        kind: "banked",
        request: {
          title: "Banked reset grant announced",
          body,
          tag: TAG_BANKED_GRANT
        },
        onDelivered: (current) => ({
          ...current,
          notifiedBankedKey: key
        })
      });
    }
  }
  return { nextState: next, notifications };
}
function isPlannedNotificationStillEligible(item, settings, snapshot) {
  if (!settings.enabled)
    return false;
  switch (item.kind) {
    case "global":
      return settings.notifyGlobalReset;
    case "banked":
      return settings.notifyBankedGrant;
    case "24h":
      return settings.notify24h && snapshot.p24 >= settings.threshold;
    case "48h":
      return settings.notify48h && snapshot.p48 >= settings.threshold;
  }
}
function readJsonFile(file, parse, fallback) {
  let size;
  try {
    size = statSync(file).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return { ok: true, value: { ...fallback } };
    }
    return { ok: false, value: { ...fallback } };
  }
  if (size > MAX_STORE_BYTES) {
    try {
      unlinkSync(file);
    } catch {}
    return { ok: true, value: { ...fallback } };
  }
  let rawText;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { ok: true, value: { ...fallback } };
    }
    return { ok: false, value: { ...fallback } };
  }
  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    try {
      unlinkSync(file);
    } catch {}
    return { ok: true, value: { ...fallback } };
  }
  const parsed = parse(json);
  if (parsed !== null) {
    return { ok: true, value: parsed };
  }
  try {
    unlinkSync(file);
  } catch {}
  return { ok: true, value: { ...fallback } };
}
function writeJsonFileAtomic(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 384, flag: "wx" });
    created = true;
    renameSync(temporary, file);
  } finally {
    if (created) {
      try {
        unlinkSync(temporary);
      } catch {}
    }
  }
}
function createAlertStore({
  dataDir,
  notify,
  now = Date.now,
  getLocale
}) {
  if (!isAbsolute(dataDir) || !statSync(dataDir).isDirectory()) {
    throw new Error("Service storage unavailable");
  }
  const settingsFile = join(dataDir, "alert-settings.json");
  const displayFile = join(dataDir, "display-settings.json");
  const stateFile = join(dataDir, "alert-state.json");
  const coreFallback = {
    enabled: DEFAULT_ALERT_SETTINGS.enabled,
    threshold: DEFAULT_ALERT_SETTINGS.threshold,
    notify48h: DEFAULT_ALERT_SETTINGS.notify48h,
    notify24h: DEFAULT_ALERT_SETTINGS.notify24h,
    notifyGlobalReset: DEFAULT_ALERT_SETTINGS.notifyGlobalReset,
    notifyBankedGrant: DEFAULT_ALERT_SETTINGS.notifyBankedGrant
  };
  const displayFallback = { timeZone: DEFAULT_TIME_ZONE };
  const toCoreSettings = (value) => ({
    enabled: value.enabled,
    threshold: value.threshold,
    notify48h: value.notify48h,
    notify24h: value.notify24h,
    notifyGlobalReset: value.notifyGlobalReset,
    notifyBankedGrant: value.notifyBankedGrant
  });
  const readCombinedSettings = () => {
    const coreRead = readJsonFile(settingsFile, parsePersistedAlertSettings, { ...DEFAULT_ALERT_SETTINGS });
    const displayRead = readJsonFile(displayFile, parsePersistedDisplaySettings, { ...displayFallback });
    const hasDisplayFile = (() => {
      try {
        statSync(displayFile);
        return true;
      } catch {
        return false;
      }
    })();
    const timeZone = hasDisplayFile && displayRead.ok ? displayRead.value.timeZone : coreRead.value.timeZone;
    return {
      settingsOk: coreRead.ok,
      displayOk: displayRead.ok,
      value: {
        ...coreFallback,
        enabled: coreRead.value.enabled,
        threshold: coreRead.value.threshold,
        notify48h: coreRead.value.notify48h,
        notify24h: coreRead.value.notify24h,
        notifyGlobalReset: coreRead.value.notifyGlobalReset,
        notifyBankedGrant: coreRead.value.notifyBankedGrant,
        timeZone
      }
    };
  };
  const initialCombined = readCombinedSettings();
  const initialState = readJsonFile(stateFile, parseAlertState, { ...EMPTY_ALERT_STATE });
  let settings = initialCombined.value;
  let state = initialState.value;
  let settingsUnreadable = !initialCombined.settingsOk;
  let displayUnreadable = !initialCombined.displayOk;
  let stateUnreadable = !initialState.ok;
  let settingsWriteFailed = false;
  let displayWriteFailed = false;
  let stateDirty = false;
  let settingsRevision = 0;
  let queue = Promise.resolve();
  const saveStateSafe = (next) => {
    const changed = JSON.stringify(next) !== JSON.stringify(state);
    state = next;
    if (changed)
      stateDirty = true;
    if (!stateDirty)
      return true;
    try {
      writeJsonFileAtomic(stateFile, state);
      stateDirty = false;
      stateUnreadable = false;
      return true;
    } catch {
      return false;
    }
  };
  const tryRecoverStorage = () => {
    if (settingsUnreadable) {
      const retry = readJsonFile(settingsFile, parsePersistedAlertSettings, { ...DEFAULT_ALERT_SETTINGS });
      if (retry.ok) {
        settings = {
          ...toCoreSettings(retry.value),
          timeZone: displayUnreadable ? retry.value.timeZone : settings.timeZone
        };
        settingsUnreadable = false;
      }
    }
    if (displayUnreadable) {
      const retry = readJsonFile(displayFile, parsePersistedDisplaySettings, { ...displayFallback });
      if (retry.ok) {
        settings = { ...settings, timeZone: retry.value.timeZone };
        displayUnreadable = false;
      }
    }
    if (stateUnreadable) {
      const retry = readJsonFile(stateFile, parseAlertState, { ...EMPTY_ALERT_STATE });
      if (retry.ok) {
        state = retry.value;
        stateUnreadable = false;
      }
    }
    if (settingsUnreadable || displayUnreadable || stateUnreadable)
      return false;
    if (settingsWriteFailed) {
      try {
        writeJsonFileAtomic(settingsFile, toCoreSettings(settings));
        settingsWriteFailed = false;
      } catch {
        return false;
      }
    }
    if (displayWriteFailed) {
      try {
        writeJsonFileAtomic(displayFile, { timeZone: settings.timeZone });
        displayWriteFailed = false;
      } catch {
        return false;
      }
    }
    if (stateDirty)
      return saveStateSafe(state);
    return true;
  };
  const evaluate = (observation, atMs = now()) => {
    const run = queue.catch(() => {
      return;
    }).then(async () => {
      if (!tryRecoverStorage())
        return;
      const planRevision = settingsRevision;
      const plan = planNotifications(observation, settings, state, atMs, getLocale?.());
      if (!saveStateSafe(plan.nextState))
        return;
      for (const item of plan.notifications) {
        if (stateDirty)
          break;
        if (settingsRevision !== planRevision && !isPlannedNotificationStillEligible(item, settings, observation.snapshot)) {
          continue;
        }
        const dispatchThreshold = settings.threshold;
        try {
          const result = await notify(item.request);
          if (result.delivered) {
            let nextDelivered = {
              ...item.onDelivered(state),
              lastNotifiedAtMs: atMs,
              lastDeliveryStatus: "delivered"
            };
            if (settings.threshold !== dispatchThreshold) {
              nextDelivered = reconcileStateForSettingsChange(nextDelivered, settings, observation.snapshot);
            }
            if (!saveStateSafe(nextDelivered))
              break;
          } else {
            if (!saveStateSafe({
              ...state,
              lastDeliveryStatus: "muted"
            }))
              break;
          }
        } catch {
          if (!saveStateSafe({
            ...state,
            lastDeliveryStatus: "error"
          }))
            break;
        }
      }
    });
    queue = run;
    return run;
  };
  const updateSettings = (next, currentSnapshot) => {
    const parsed = parseSettingsUpdate(next);
    if (!parsed)
      throw new Error("Invalid alert settings");
    const validated = {
      ...parsed,
      timeZone: parsed.timeZone ?? settings.timeZone
    };
    const core = parseCoreAlertSettings(toCoreSettings(validated));
    if (!core)
      throw new Error("Invalid alert settings");
    const thresholdChanged = validated.threshold !== settings.threshold;
    if (parsed.timeZone !== undefined || validated.timeZone !== DEFAULT_TIME_ZONE) {
      try {
        writeJsonFileAtomic(displayFile, { timeZone: validated.timeZone });
      } catch (error) {
        displayWriteFailed = true;
        throw error;
      }
      displayWriteFailed = false;
    }
    try {
      writeJsonFileAtomic(settingsFile, core);
    } catch (error) {
      settingsWriteFailed = true;
      throw error;
    }
    settingsWriteFailed = false;
    settings = validated;
    settingsUnreadable = false;
    displayUnreadable = false;
    settingsRevision += 1;
    if (thresholdChanged && !stateUnreadable) {
      const reconciled = reconcileStateForSettingsChange(state, validated, currentSnapshot);
      saveStateSafe(reconciled);
    }
    return { ...settings };
  };
  const sendTestNotification = async () => {
    if (!tryRecoverStorage()) {
      return {
        delivered: false,
        error: "Alert storage is currently unavailable.",
        alertState: summarizeAlertState(state)
      };
    }
    const atMs = now();
    try {
      const result = await notify({
        title: "Test notification",
        body: `Codex reset forecast alerts are active (threshold: ${settings.threshold}%). Tap to open the Forecast page on OpenChamber 2.11.1+. Data: codex-reset.com`,
        tag: TAG_TEST,
        showWhenFocused: true
      });
      if (result.delivered) {
        saveStateSafe({
          ...state,
          lastNotifiedAtMs: atMs,
          lastDeliveryStatus: "delivered"
        });
        return { delivered: true, alertState: summarizeAlertState(state) };
      }
      saveStateSafe({
        ...state,
        lastDeliveryStatus: "muted"
      });
      return {
        delivered: false,
        reason: result.reason,
        alertState: summarizeAlertState(state)
      };
    } catch (error) {
      saveStateSafe({
        ...state,
        lastDeliveryStatus: "error"
      });
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
      const message = code === "NOT_GRANTED" ? "Notification permission is not approved yet. Review the extension in Settings → Extensions." : code === "TOO_MANY_NOTIFICATIONS" ? "Rate limit reached (max 5 notifications per minute). Try again shortly." : "Could not send test notification through OpenChamber.";
      return {
        delivered: false,
        error: message,
        alertState: summarizeAlertState(state)
      };
    }
  };
  return {
    getSettings: () => {
      tryRecoverStorage();
      return { ...settings };
    },
    isStorageHealthy: () => tryRecoverStorage(),
    getState: () => {
      tryRecoverStorage();
      return { ...state };
    },
    getStateSummary: () => {
      tryRecoverStorage();
      return summarizeAlertState(state);
    },
    updateSettings,
    evaluate,
    sendTestNotification
  };
}

// src/cache.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { readFileSync as readFileSync3, renameSync as renameSync3, statSync as statSync3, unlinkSync as unlinkSync3, writeFileSync as writeFileSync3 } from "node:fs";
import { join as join3 } from "node:path";

// src/tracker.ts
import http from "node:http";
import { readFileSync as readFileSync2, renameSync as renameSync2, statSync as statSync2, unlinkSync as unlinkSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { randomUUID as randomUUID2 } from "node:crypto";
import { isAbsolute as isAbsolute2, join as join2 } from "node:path";
var API = "https://codex-reset.com/api/forecast";
var PROVIDER = "ext-codex-reset-forecast";
var USER_AGENT = "openchamber-codex-reset-forecast/0.4.1 (+https://github.com/mv2sa)";
var SCHEDULE_ID = "forecast-check";
var MAX_BODY = 16384;
var MAX_WAITS_CHECK_BODY = 262144;
var MAX_RESPONSE = 1e6;
var INTERVAL = 60000;
var DEFAULT_FETCH_TIMEOUT_MS = 1e4;
var failure = (error) => ({ configured: true, ok: false, usage: null, error });
function retryDelay(value, now) {
  if (!value)
    return 0;
  if (/^\d+$/.test(value.trim())) {
    const delay = Number(value.trim()) * 1000;
    return Number.isSafeInteger(delay) && Number.isSafeInteger(now + delay) ? delay : 0;
  }
  const date = Date.parse(value);
  return Number.isSafeInteger(date) ? Math.max(0, date - now) : 0;
}
async function readResponse(response) {
  if (!response.body)
    throw new Error;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;; ) {
      const part = await reader.read();
      if (part.done)
        break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE)
        throw new Error;
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.cancel().catch(() => {
      return;
    });
  }
}
function createTracker({
  fetch: request = fetch,
  now = Date.now,
  map,
  dataDir,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS
}) {
  let nextAttempt = -Infinity;
  let unknownDeadline = false;
  const file = dataDir === undefined ? undefined : join2(dataDir, "forecast-cooldown");
  if (dataDir !== undefined) {
    if (!isAbsolute2(dataDir) || !statSync2(dataDir).isDirectory())
      throw new Error("Service storage unavailable");
    try {
      const saved = readFileSync2(file, "utf8");
      if (saved === "pending")
        unknownDeadline = true;
      else {
        if (!/^\d{1,16}$/.test(saved))
          throw new Error;
        const value = Number(saved);
        if (!Number.isSafeInteger(value))
          throw new Error;
        nextAttempt = value;
      }
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error("Service storage unavailable");
    }
  }
  const save = (value) => {
    if (!file)
      return;
    const temporary = `${file}.${randomUUID2()}.tmp`;
    let created = false;
    try {
      writeFileSync2(temporary, String(value), { mode: 384, flag: "wx" });
      created = true;
      renameSync2(temporary, file);
    } finally {
      if (created) {
        try {
          unlinkSync2(temporary);
        } catch {}
      }
    }
  };
  let current;
  let payload;
  let hasPayload = false;
  let fetchSeq = 0;
  let lastMappedSeq = 0;
  let lastError = "Forecast retry pending";
  let storageFailed = false;
  async function update() {
    try {
      const response = await request(API, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(fetchTimeoutMs)
      });
      if (response.status === 429 || response.status === 503) {
        const at = now();
        const retryAt = Math.max(nextAttempt, at + retryDelay(response.headers.get("retry-after"), at));
        nextAttempt = retryAt;
        lastError = response.status === 429 ? "Forecast rate limited" : "Forecast unavailable";
        hasPayload = false;
        payload = undefined;
        response.body?.cancel().catch(() => {
          return;
        });
        return;
      }
      if (!response.ok) {
        lastError = "Forecast request failed";
        hasPayload = false;
        payload = undefined;
        response.body?.cancel().catch(() => {
          return;
        });
        return;
      }
      payload = await readResponse(response);
      hasPayload = true;
      fetchSeq += 1;
    } catch {
      hasPayload = false;
      payload = undefined;
      lastError = "Forecast unavailable";
    }
  }
  return async () => {
    if (unknownDeadline)
      return failure("Forecast retry time unknown");
    if (storageFailed) {
      try {
        save(nextAttempt);
        storageFailed = false;
      } catch {
        return failure("Forecast storage unavailable");
      }
    }
    if (!current && now() >= nextAttempt) {
      nextAttempt = now() + INTERVAL;
      try {
        save("pending");
      } catch {
        nextAttempt = -Infinity;
        return failure("Forecast storage unavailable");
      }
      current = update().then(() => {
        try {
          save(nextAttempt);
        } catch {
          storageFailed = true;
        }
      }).finally(() => {
        current = undefined;
      });
    }
    if (current)
      await current;
    if (storageFailed)
      return failure("Forecast storage unavailable");
    if (!hasPayload)
      return failure(lastError);
    const freshFetch = fetchSeq !== lastMappedSeq;
    lastMappedSeq = fetchSeq;
    try {
      return map(payload, now(), freshFetch);
    } catch {
      return failure("Invalid forecast data");
    }
  };
}
function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
function readBoundedBody(req, res, onBody, maxBytes = MAX_BODY) {
  let size = 0;
  const chunks = [];
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxBytes) {
      if (!res.headersSent)
        send(res, 413, { error: "request too large" });
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (size > maxBytes || res.headersSent)
      return;
    onBody(Buffer.concat(chunks).toString("utf8"));
  });
  req.on("error", () => {
    if (!res.headersSent)
      send(res, 400, { error: "invalid request" });
  });
}
function readRequestLocale(req) {
  const raw = req.headers[OPENCHAMBER_LOCALE_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  return isOpenChamberLocale(trimmed) ? trimmed : null;
}
function createService(token, dependencies) {
  if (!token)
    throw new Error("Service configuration unavailable");
  const usage = "readUsage" in dependencies ? dependencies.readUsage : createTracker(dependencies);
  return http.createServer((req, res) => {
    if (req.headers.origin !== undefined) {
      send(res, 403, { error: "forbidden" });
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: "unauthorized" });
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/health" && req.method === "GET") {
      send(res, 200, { ok: true });
      return;
    }
    const context = { locale: readRequestLocale(req) };
    if (pathname === "/quota" && req.method === "POST") {
      readBoundedBody(req, res, (raw) => {
        let parsed;
        try {
          parsed = readQuotaProviderRequest(raw);
        } catch {
          parsed = null;
        }
        if (!parsed || parsed.provider !== PROVIDER || Object.keys(parsed.input.credentials).length !== 0) {
          send(res, 400, { error: "invalid request" });
          return;
        }
        usage(context).then((data) => send(res, 200, { ok: true, data })).catch(() => send(res, 200, { ok: true, data: failure("Forecast unavailable") }));
      });
      return;
    }
    if (pathname === SERVICE_SCHEDULE_PATH && req.method === "POST" && dependencies.runSchedule) {
      const runSchedule = dependencies.runSchedule;
      readBoundedBody(req, res, (raw) => {
        let parsed;
        try {
          parsed = readServiceScheduleRequest(raw);
        } catch {
          parsed = null;
        }
        if (!parsed || parsed.id !== SCHEDULE_ID) {
          send(res, 400, { error: "invalid schedule request" });
          return;
        }
        runSchedule(parsed, context).then((result) => send(res, 200, result)).catch(() => send(res, 200, { ok: true }));
      });
      return;
    }
    if (pathname === "/state" && req.method === "GET" && dependencies.readState) {
      dependencies.readState(context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not read forecast state." }));
      return;
    }
    if (pathname === "/settings" && req.method === "PUT" && dependencies.saveSettings) {
      const saveSettings = dependencies.saveSettings;
      readBoundedBody(req, res, (raw) => {
        let json;
        try {
          json = JSON.parse(raw);
        } catch {
          send(res, 400, { error: "Invalid JSON payload." });
          return;
        }
        const parsed = parseSettingsUpdate(json);
        if (!parsed) {
          send(res, 400, { error: "Invalid settings. Threshold must be 1 to 100 and timeZone must be auto, UTC, or a valid IANA time zone." });
          return;
        }
        saveSettings(parsed, context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not save alert settings." }));
      });
      return;
    }
    if (pathname === "/refresh" && req.method === "POST" && dependencies.refreshState) {
      const refreshState = dependencies.refreshState;
      readBoundedBody(req, res, () => {
        refreshState(context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not refresh forecast." }));
      });
      return;
    }
    if (pathname === "/test-notify" && req.method === "POST" && dependencies.testNotify) {
      const testNotify = dependencies.testNotify;
      readBoundedBody(req, res, () => {
        testNotify(context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not send test notification." }));
      });
      return;
    }
    if (pathname === WAITS_START_PATH && req.method === "POST" && dependencies.waitStart) {
      const waitStart = dependencies.waitStart;
      readBoundedBody(req, res, (raw) => {
        let parsed;
        try {
          parsed = readWaitStartRequest(raw);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          send(res, 400, { error: "invalid wait start request" });
          return;
        }
        waitStart(parsed, context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not start wait." }));
      });
      return;
    }
    if (pathname === WAITS_CHECK_PATH && req.method === "POST" && dependencies.waitCheck) {
      const waitCheck = dependencies.waitCheck;
      readBoundedBody(req, res, (raw) => {
        let parsed;
        try {
          parsed = readWaitCheckRequest(raw);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          send(res, 400, { error: "invalid wait check request" });
          return;
        }
        waitCheck(parsed, context).then((data) => send(res, 200, data)).catch(() => send(res, 500, { error: "Could not check waits." }));
      }, MAX_WAITS_CHECK_BODY);
      return;
    }
    if (pathname === WAITS_STOP_PATH && req.method === "POST" && dependencies.waitStop) {
      const waitStop = dependencies.waitStop;
      readBoundedBody(req, res, (raw) => {
        let parsed;
        try {
          parsed = readWaitStopRequest(raw);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          send(res, 400, { error: "invalid wait stop request" });
          return;
        }
        waitStop(parsed, context).then(() => send(res, 200, { ok: true })).catch(() => send(res, 500, { error: "Could not stop wait." }));
      });
      return;
    }
    send(res, 404, { error: "not found" });
  });
}
function startService(portValue, token, dependencies) {
  const port = Number(portValue);
  if (!portValue || !Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error("Service configuration unavailable");
  }
  return createService(token, dependencies).listen(port, "127.0.0.1");
}

// src/cache.ts
var MAX_AGE = 24 * 60 * 60000;
var MAX_STALE = 15 * 60000;
var MAX_FUTURE = 5 * 60000;
function createForecastController({
  dataDir,
  fetch: fetch2,
  now = Date.now,
  fetchTimeoutMs,
  onFreshForecast,
  getFormatOptions
}) {
  const file = join3(dataDir, "forecast-cache.json");
  let snapshot = null;
  let dirty = false;
  let lastReason = null;
  let lastFetchStale = false;
  let lastMappedAt = 0;
  let lastObservedResetAtMs = null;
  let pendingFresh = null;
  let pendingEval = Promise.resolve();
  try {
    if (statSync3(file).size > 1024)
      throw new Error;
    const value = JSON.parse(readFileSync3(file, "utf8"));
    if (!isValidSnapshot(value) || value.updatedAtMs > now() + MAX_FUTURE)
      throw new Error;
    snapshot = value;
  } catch (error) {
    if (error.code !== "ENOENT") {
      try {
        unlinkSync3(file);
      } catch {}
    }
  }
  const save = (value) => {
    const temporary = `${file}.${randomUUID3()}.tmp`;
    let created = false;
    try {
      writeFileSync3(temporary, JSON.stringify(value), { mode: 384, flag: "wx" });
      created = true;
      renameSync3(temporary, file);
    } finally {
      if (created) {
        try {
          unlinkSync3(temporary);
        } catch {}
      }
    }
  };
  const current = () => {
    if (snapshot && (now() - snapshot.updatedAtMs >= MAX_AGE || snapshot.updatedAtMs > now() + MAX_FUTURE)) {
      snapshot = null;
      dirty = false;
      try {
        unlinkSync3(file);
      } catch (error) {
        if (error.code !== "ENOENT")
          throw error;
      }
    }
    return snapshot;
  };
  const flush = () => {
    if (!dirty || !snapshot)
      return;
    try {
      save(snapshot);
      dirty = false;
    } catch {
      try {
        unlinkSync3(file);
      } catch {}
    }
  };
  let tracker;
  try {
    tracker = createTracker({
      dataDir,
      fetch: fetch2,
      now,
      fetchTimeoutMs,
      map: (payload, at, freshFetch) => {
        const obs = forecastObservation(payload, at);
        if (!obs)
          return { ok: false, configured: true, usage: null, error: "Invalid forecast data" };
        const value = obs.snapshot;
        const previous = current();
        if (previous && value.updatedAtMs < previous.updatedAtMs) {
          return { ok: false, configured: true, usage: null, error: "Invalid forecast data" };
        }
        if (!previous || JSON.stringify(value) !== JSON.stringify(previous)) {
          snapshot = value;
          dirty = true;
        }
        flush();
        if (obs.lastResetAtMs !== null) {
          lastObservedResetAtMs = obs.lastResetAtMs;
        }
        if (freshFetch) {
          pendingFresh = { observation: obs, atMs: at };
        }
        lastFetchStale = false;
        lastMappedAt = at;
        lastReason = dirty ? "storage" : null;
        return renderSnapshot(snapshot, at, false, dirty ? "storage" : undefined, getFormatOptions?.());
      }
    });
    try {
      if (readFileSync3(join3(dataDir, "forecast-cooldown"), "utf8") === "pending") {
        lastFetchStale = true;
        lastReason = "retry-unknown";
      }
    } catch {}
  } catch {
    lastFetchStale = true;
    lastReason = "storage";
  }
  const readUsage = async (formatOptions) => {
    const activeFormat = formatOptions ?? getFormatOptions?.();
    try {
      current();
      flush();
      if (!tracker) {
        lastFetchStale = true;
        lastReason = "storage";
        return { ...renderSnapshot(current(), now(), true, "storage", activeFormat), error: "Forecast storage unavailable" };
      }
      const result = await tracker();
      const fresh = pendingFresh;
      pendingFresh = null;
      if (fresh && onFreshForecast) {
        pendingEval = pendingEval.catch(() => {
          return;
        }).then(() => Promise.resolve(onFreshForecast(fresh.observation, fresh.atMs)).catch(() => {
          return;
        }));
      }
      if (result.ok) {
        if (formatOptions) {
          return renderSnapshot(snapshot, lastMappedAt || now(), false, dirty ? "storage" : undefined, formatOptions);
        }
        return result;
      }
      lastFetchStale = true;
      if (result.error === "Forecast storage unavailable" || result.error === "Forecast retry time unknown") {
        const reason = result.error === "Forecast retry time unknown" ? "retry-unknown" : "storage";
        lastReason = reason;
        return { ...renderSnapshot(current(), now(), true, reason, activeFormat), error: result.error };
      }
      lastReason = dirty ? "storage" : null;
      return renderSnapshot(current(), now(), true, dirty ? "storage" : undefined, activeFormat);
    } catch {
      lastFetchStale = true;
      lastReason = "storage";
      return { ...renderSnapshot(snapshot, now(), true, "storage", activeFormat), error: "Forecast storage unavailable" };
    }
  };
  const getForecastView = (atMs = now()) => {
    let snap = null;
    try {
      snap = current();
    } catch {
      snap = snapshot;
    }
    if (!snap || !isValidSnapshot(snap) || snap.updatedAtMs > atMs + MAX_FUTURE) {
      return {
        snapshot: null,
        stale: true,
        expired: true,
        ageMs: null,
        reason: lastReason,
        nowMs: atMs
      };
    }
    const ageMs = Math.max(0, atMs - snap.updatedAtMs);
    if (ageMs >= MAX_AGE) {
      return {
        snapshot: null,
        stale: true,
        expired: true,
        ageMs,
        reason: lastReason,
        nowMs: atMs
      };
    }
    const stale = lastFetchStale || ageMs > MAX_STALE;
    return {
      snapshot: snap,
      stale,
      expired: false,
      ageMs,
      reason: dirty ? "storage" : lastReason,
      nowMs: atMs
    };
  };
  return {
    readUsage,
    flushAlerts: () => pendingEval,
    getForecastView,
    getLastResetAtMs: () => lastObservedResetAtMs,
    getCurrentSnapshot: () => {
      try {
        return current();
      } catch {
        return snapshot;
      }
    }
  };
}

// src/locale.ts
var DEFAULT_LOCALE = "en";
function normalizeLocale(value, fallback = DEFAULT_LOCALE) {
  if (typeof value !== "string")
    return fallback;
  const trimmed = value.trim();
  if (!isOpenChamberLocale(trimmed))
    return fallback;
  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    return canonical ?? fallback;
  } catch {
    return fallback;
  }
}

// src/native-settings.ts
import { randomUUID as randomUUID4 } from "node:crypto";
import { readFileSync as readFileSync4, renameSync as renameSync4, statSync as statSync4, unlinkSync as unlinkSync4, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join4 } from "node:path";
var NATIVE_SETTING_IDS = {
  enabled: "alerts-enabled",
  threshold: "alert-threshold",
  globalReset: "alert-global-reset",
  bankedGrant: "alert-banked-grant",
  timeZone: "time-zone"
};
var NATIVE_THRESHOLD_OPTIONS = ["60", "70", "80", "90"];
var DEFAULT_NATIVE_QUICK_SETTINGS = Object.freeze({
  enabled: true,
  threshold: 80,
  notifyGlobalReset: true,
  notifyBankedGrant: true,
  timeZone: DEFAULT_TIME_ZONE
});
var MAX_BASELINE_BYTES = 2048;
var BASELINE_FILE = "native-settings-baseline.json";
var VALID_THRESHOLDS = new Set(NATIVE_THRESHOLD_OPTIONS);
function parseWireBoolean(value) {
  if (value === "true")
    return true;
  if (value === "false")
    return false;
  return null;
}
function parseWireThreshold(value) {
  if (typeof value !== "string" || !VALID_THRESHOLDS.has(value))
    return null;
  return Number(value);
}
function parseNativeQuickSettings(raw) {
  const parsed = {};
  const enabled = parseWireBoolean(raw[NATIVE_SETTING_IDS.enabled]);
  if (enabled !== null)
    parsed.enabled = enabled;
  const threshold = parseWireThreshold(raw[NATIVE_SETTING_IDS.threshold]);
  if (threshold !== null)
    parsed.threshold = threshold;
  const globalReset = parseWireBoolean(raw[NATIVE_SETTING_IDS.globalReset]);
  if (globalReset !== null)
    parsed.notifyGlobalReset = globalReset;
  const bankedGrant = parseWireBoolean(raw[NATIVE_SETTING_IDS.bankedGrant]);
  if (bankedGrant !== null)
    parsed.notifyBankedGrant = bankedGrant;
  const timeZone = normalizeTimeZoneInput(raw[NATIVE_SETTING_IDS.timeZone]);
  if (timeZone !== null)
    parsed.timeZone = timeZone;
  return parsed;
}
function sameBaseline(a, b) {
  return a !== null && a.enabled === b.enabled && a.threshold === b.threshold && a.notifyGlobalReset === b.notifyGlobalReset && a.notifyBankedGrant === b.notifyBankedGrant && a.timeZone === b.timeZone;
}
function reconcileNativeSettings(current, previousBaseline, rawNative) {
  const parsed = parseNativeQuickSettings(rawNative);
  const reference = previousBaseline ?? { ...DEFAULT_NATIVE_QUICK_SETTINGS };
  const nextBaseline = {
    enabled: parsed.enabled ?? reference.enabled,
    threshold: parsed.threshold ?? reference.threshold,
    notifyGlobalReset: parsed.notifyGlobalReset ?? reference.notifyGlobalReset,
    notifyBankedGrant: parsed.notifyBankedGrant ?? reference.notifyBankedGrant,
    timeZone: parsed.timeZone ?? reference.timeZone
  };
  const nextSettings = { ...current };
  let changed = false;
  if (parsed.enabled !== undefined && parsed.enabled !== reference.enabled && nextSettings.enabled !== parsed.enabled) {
    nextSettings.enabled = parsed.enabled;
    changed = true;
  }
  if (parsed.threshold !== undefined && parsed.threshold !== reference.threshold && nextSettings.threshold !== parsed.threshold) {
    nextSettings.threshold = parsed.threshold;
    changed = true;
  }
  if (parsed.notifyGlobalReset !== undefined && parsed.notifyGlobalReset !== reference.notifyGlobalReset && nextSettings.notifyGlobalReset !== parsed.notifyGlobalReset) {
    nextSettings.notifyGlobalReset = parsed.notifyGlobalReset;
    changed = true;
  }
  if (parsed.notifyBankedGrant !== undefined && parsed.notifyBankedGrant !== reference.notifyBankedGrant && nextSettings.notifyBankedGrant !== parsed.notifyBankedGrant) {
    nextSettings.notifyBankedGrant = parsed.notifyBankedGrant;
    changed = true;
  }
  if (parsed.timeZone !== undefined && parsed.timeZone !== reference.timeZone && nextSettings.timeZone !== parsed.timeZone) {
    nextSettings.timeZone = parsed.timeZone;
    changed = true;
  }
  return { nextSettings, nextBaseline, changed };
}
function parseBaselineJson(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const obj = raw;
  if (typeof obj.enabled !== "boolean" || typeof obj.threshold !== "number" || !VALID_THRESHOLDS.has(String(obj.threshold)) || typeof obj.notifyGlobalReset !== "boolean" || typeof obj.notifyBankedGrant !== "boolean") {
    return null;
  }
  const timeZone = Object.hasOwn(obj, "timeZone") ? isValidTimeZone(obj.timeZone) ? obj.timeZone : null : DEFAULT_TIME_ZONE;
  if (timeZone === null)
    return null;
  return {
    enabled: obj.enabled,
    threshold: obj.threshold,
    notifyGlobalReset: obj.notifyGlobalReset,
    notifyBankedGrant: obj.notifyBankedGrant,
    timeZone
  };
}
function createNativeSettingsBaselineStore(dataDir) {
  const file = join4(dataDir, BASELINE_FILE);
  let baseline = null;
  let storageHealthy = true;
  let loadError = false;
  try {
    if (statSync4(file).size <= MAX_BASELINE_BYTES) {
      const parsed = parseBaselineJson(JSON.parse(readFileSync4(file, "utf8")));
      if (parsed === null) {
        storageHealthy = false;
        loadError = true;
      } else {
        baseline = parsed;
      }
    } else {
      storageHealthy = false;
      loadError = true;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      storageHealthy = false;
      loadError = true;
    }
  }
  const save = (next) => {
    if (sameBaseline(baseline, next) && storageHealthy && !loadError)
      return true;
    const temporary = `${file}.${randomUUID4()}.tmp`;
    let created = false;
    try {
      writeFileSync4(temporary, JSON.stringify(next), { mode: 384, flag: "wx" });
      created = true;
      renameSync4(temporary, file);
      baseline = { ...next };
      storageHealthy = true;
      loadError = false;
      return true;
    } catch {
      storageHealthy = false;
      return false;
    } finally {
      if (created) {
        try {
          unlinkSync4(temporary);
        } catch {}
      }
    }
  };
  return {
    get: () => baseline ? { ...baseline } : null,
    isStorageHealthy: () => storageHealthy,
    hasLoadError: () => loadError,
    save
  };
}

// src/waits.ts
var WAIT_RESET_WINDOW_ID = "reset-window";
var MAX_EPOCH_MS3 = 8640000000000000;
var isEpochMs3 = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS3;
function clampText(text, max) {
  const cleaned = text.replace(/[<>]/g, "").trim();
  if (cleaned.length <= max)
    return cleaned;
  return `${cleaned.slice(0, max - 3).trimEnd()}...`;
}
function parseResetWindowParams(args) {
  let minChance24h = null;
  if (args.minChance24h !== undefined) {
    if (!isValidThreshold(args.minChance24h)) {
      return { ok: false, error: "minChance24h must be an integer between 1 and 100." };
    }
    minChance24h = args.minChance24h;
  }
  let minChance48h = null;
  if (args.minChance48h !== undefined) {
    if (!isValidThreshold(args.minChance48h)) {
      return { ok: false, error: "minChance48h must be an integer between 1 and 100." };
    }
    minChance48h = args.minChance48h;
  }
  let onAnnouncement = false;
  if (args.onAnnouncement !== undefined) {
    if (typeof args.onAnnouncement !== "boolean") {
      return { ok: false, error: "onAnnouncement must be a boolean." };
    }
    onAnnouncement = args.onAnnouncement;
  }
  if (minChance24h === null && minChance48h === null && !onAnnouncement) {
    return {
      ok: false,
      error: "Specify at least one condition: minChance24h (1-100), minChance48h (1-100), or onAnnouncement: true."
    };
  }
  return { ok: true, params: { minChance24h, minChance48h, onAnnouncement } };
}
function parseWaitState(raw, fallbackNowMs) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw;
    const startedAtMs = isEpochMs3(obj.startedAtMs) ? obj.startedAtMs : fallbackNowMs;
    const baselineLastResetAtMs = obj.baselineLastResetAtMs === null || isEpochMs3(obj.baselineLastResetAtMs) ? obj.baselineLastResetAtMs : null;
    const lastCheckedAtMs = isEpochMs3(obj.lastCheckedAtMs) ? obj.lastCheckedAtMs : startedAtMs;
    return { startedAtMs, baselineLastResetAtMs, lastCheckedAtMs };
  }
  return {
    startedAtMs: fallbackNowMs,
    baselineLastResetAtMs: null,
    lastCheckedAtMs: fallbackNowMs
  };
}
function formatPendingLabel(params, view) {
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
    return clampText("Codex reset: awaiting forecast (announcements)", WAIT_LABEL_MAX);
  }
  if (snap.announcement?.replacesOdds) {
    const kindLabel = snap.announcement.kind === "banked" ? "Banked grant" : "Global reset";
    const overdue = snap.announcement.deadlineMs !== null && (view?.nowMs ?? 0) > snap.announcement.deadlineMs;
    return clampText(overdue ? `Codex ${kindLabel}: awaiting confirmation` : `Codex ${kindLabel}: announced`, WAIT_LABEL_MAX);
  }
  const staleTag = view?.stale ? " stale" : "";
  const annSuffix = params.onAnnouncement && (params.minChance24h !== null || params.minChance48h !== null) ? ", +ann" : "";
  if (params.minChance24h !== null && params.minChance48h === null) {
    return clampText(`Codex 24h: ${snap.p24}%${staleTag} (target ${params.minChance24h}%${annSuffix})`, WAIT_LABEL_MAX);
  }
  if (params.minChance48h !== null && params.minChance24h === null) {
    return clampText(`Codex 48h: ${snap.p48}%${staleTag} (target ${params.minChance48h}%${annSuffix})`, WAIT_LABEL_MAX);
  }
  if (params.minChance24h !== null && params.minChance48h !== null) {
    return clampText(`Codex 24h ${snap.p24}%/${params.minChance24h}%, 48h ${snap.p48}%/${params.minChance48h}%${staleTag}${annSuffix}`, WAIT_LABEL_MAX);
  }
  return clampText(`Codex reset: ${snap.p24}%/24h, ${snap.p48}%/48h${staleTag} (announcements)`, WAIT_LABEL_MAX);
}
function buildFiredSummary(triggers, snap, includeAnnouncement) {
  const parts = [
    `Codex reset window condition met (${triggers.join("; ")}).`
  ];
  if (includeAnnouncement && snap.announcement) {
    const label = snap.announcement.kind === "banked" ? "Banked grant" : "Global reset";
    const deadlineText = snap.announcement.deadlineMs !== null ? ` expected by ${formatUtc(snap.announcement.deadlineMs)}` : "";
    const eligibilityText = snap.announcement.kind === "banked" ? " (eligibility varies by account)" : "";
    parts.push(`Active announcement: ${label}${deadlineText}${eligibilityText}.`);
  }
  if (!snap.announcement || !snap.announcement.replacesOdds) {
    parts.push(`Current forecast: Next 24h ${snap.p24}%, Next 48h ${snap.p48}%.`);
  }
  parts.push(`As of ${formatUtc(snap.updatedAtMs)}. Source: codex-reset.com.`);
  return clampText(parts.join(" "), WAIT_SUMMARY_MAX);
}
function createResetWindowWaitHandler({
  readUsage,
  getForecastView,
  getLastResetAtMs,
  now = Date.now
}) {
  const activeWaitIds = new Set;
  const start = async (request) => {
    if (request.wait.type !== WAIT_RESET_WINDOW_ID) {
      return { ok: false, error: `Unknown wait type "${request.wait.type}".` };
    }
    const parsed = parseResetWindowParams(request.wait.args);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const atMs = now();
    const state = {
      startedAtMs: atMs,
      baselineLastResetAtMs: getLastResetAtMs(),
      lastCheckedAtMs: atMs
    };
    activeWaitIds.add(request.wait.id);
    const view = getForecastView();
    return {
      ok: true,
      state,
      label: formatPendingLabel(parsed.params, view)
    };
  };
  const check = async (request) => {
    const relevant = request.waits.filter((entry) => entry.type === WAIT_RESET_WINDOW_ID);
    if (relevant.length === 0) {
      return { results: [] };
    }
    await readUsage();
    const view = getForecastView();
    const atMs = view.nowMs;
    const currentLastResetAtMs = getLastResetAtMs();
    const results = [];
    for (const entry of relevant) {
      const parsed = parseResetWindowParams(entry.args);
      if (!parsed.ok) {
        activeWaitIds.delete(entry.id);
        results.push({ id: entry.id, complete: true });
        continue;
      }
      const params = parsed.params;
      const waitState = parseWaitState(entry.state, atMs);
      const nextState = {
        ...waitState,
        lastCheckedAtMs: atMs
      };
      const snap = view.snapshot && !view.expired ? view.snapshot : null;
      if (!snap || view.stale) {
        results.push({
          id: entry.id,
          fired: false,
          state: nextState,
          label: formatPendingLabel(params, view)
        });
        continue;
      }
      const announcement = snap.announcement;
      const activeAnnouncement = announcement !== null && (announcement.deadlineMs === null || atMs <= announcement.deadlineMs);
      const resetFloor = waitState.baselineLastResetAtMs !== null ? Math.max(waitState.baselineLastResetAtMs, waitState.startedAtMs) : waitState.startedAtMs;
      const resetOccurredAfterStart = currentLastResetAtMs !== null && currentLastResetAtMs > resetFloor;
      if (currentLastResetAtMs !== null && (nextState.baselineLastResetAtMs === null || currentLastResetAtMs > nextState.baselineLastResetAtMs)) {
        nextState.baselineLastResetAtMs = currentLastResetAtMs;
      }
      if (!params.onAnnouncement && resetOccurredAfterStart) {
        activeWaitIds.delete(entry.id);
        results.push({ id: entry.id, complete: true });
        continue;
      }
      const triggers = [];
      if (params.onAnnouncement && activeAnnouncement) {
        const label = announcement.kind === "banked" ? "Banked grant" : "Global reset";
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
          summary: buildFiredSummary(triggers, snap, activeAnnouncement)
        });
        continue;
      }
      const oddsReplacedWithoutAnnouncementTrigger = !params.onAnnouncement && announcement !== null && announcement.replacesOdds;
      if (oddsReplacedWithoutAnnouncementTrigger) {
        activeWaitIds.delete(entry.id);
        results.push({ id: entry.id, complete: true });
        continue;
      }
      results.push({
        id: entry.id,
        fired: false,
        state: nextState,
        label: formatPendingLabel(params, view)
      });
    }
    return { results };
  };
  const stop = async (request) => {
    if (request.wait.type === WAIT_RESET_WINDOW_ID) {
      activeWaitIds.delete(request.wait.id);
    }
  };
  return {
    start,
    check,
    stop,
    getActiveCount: () => activeWaitIds.size,
    hasActiveWait: (id) => activeWaitIds.has(id)
  };
}

// src/service-runtime.ts
var SCHEDULE_RECENT_WINDOW_MS = 55 * 60000;
var SCHEDULE_FETCH_TIMEOUT_MS = 8000;
var NATIVE_SETTINGS_SYNC_TIMEOUT_MS = 1500;
var STORAGE_UNAVAILABLE_MESSAGE = "Codex reset forecast cannot access its OpenChamber data folder.";
function toEmitPayload(state) {
  const snap = state.forecast.snapshot;
  const payload = {
    forecast: {
      snapshot: snap ? {
        updatedAtMs: snap.updatedAtMs,
        p24: snap.p24,
        p48: snap.p48,
        announcement: snap.announcement ? {
          kind: snap.announcement.kind,
          deadlineMs: snap.announcement.deadlineMs,
          replacesOdds: snap.announcement.replacesOdds
        } : null
      } : null,
      stale: state.forecast.stale,
      expired: state.forecast.expired,
      ageMs: state.forecast.ageMs,
      reason: state.forecast.reason,
      nowMs: state.forecast.nowMs
    },
    settings: {
      enabled: state.settings.enabled,
      threshold: state.settings.threshold,
      notify48h: state.settings.notify48h,
      notify24h: state.settings.notify24h,
      notifyGlobalReset: state.settings.notifyGlobalReset,
      notifyBankedGrant: state.settings.notifyBankedGrant,
      timeZone: state.settings.timeZone
    },
    alertState: {
      latched48h: state.alertState.latched48h,
      latched24h: state.alertState.latched24h,
      lastNotifiedAtMs: state.alertState.lastNotifiedAtMs,
      lastDeliveryStatus: state.alertState.lastDeliveryStatus
    }
  };
  if (state.locale !== undefined) {
    payload.locale = state.locale;
  }
  if (state.hostTimeZone !== undefined) {
    payload.hostTimeZone = state.hostTimeZone;
  }
  if (state.revision !== undefined) {
    payload.revision = state.revision;
  }
  if (state.generation !== undefined) {
    payload.generation = state.generation;
  }
  return payload;
}
function createServiceRuntime({
  dataDir,
  serviceHost,
  fetch: fetch2,
  now = Date.now,
  fetchTimeoutMs = SCHEDULE_FETCH_TIMEOUT_MS,
  nativeSettingsTimeoutMs = NATIVE_SETTINGS_SYNC_TIMEOUT_MS,
  initialLocale
}) {
  const generation = randomUUID5();
  const hostTimeZone = getHostTimeZone();
  let cachedLocale = normalizeLocale(initialLocale, DEFAULT_LOCALE);
  let savedLocaleSeq = 0;
  let localeRefresh = null;
  let settingsMutationSeq = 0;
  const fieldMutationSeq = {
    enabled: 0,
    threshold: 0,
    notifyGlobalReset: 0,
    notifyBankedGrant: 0,
    timeZone: 0
  };
  let pendingBaseline = null;
  let nativeSettingsRefresh = null;
  let stateRevision = 0;
  let lastDesiredConfig = undefined;
  let configQueue = Promise.resolve();
  let emitQueue = Promise.resolve();
  const alertStore = createAlertStore({
    dataDir,
    notify: (request) => serviceHost.notify(request),
    now,
    getLocale: () => cachedLocale
  });
  const nativeBaseline = createNativeSettingsBaselineStore(dataDir);
  let controller;
  const isStorageHealthy = () => {
    const alertHealthy = alertStore.isStorageHealthy();
    const cacheHealthy = controller.getForecastView().reason !== "storage";
    const baselineHealthy = nativeBaseline.isStorageHealthy() && pendingBaseline === null;
    return alertHealthy && cacheHealthy && baselineHealthy;
  };
  const syncConfigHealth = (forceUnhealthy = false) => {
    const message = !forceUnhealthy && isStorageHealthy() ? null : STORAGE_UNAVAILABLE_MESSAGE;
    if (message === lastDesiredConfig)
      return configQueue;
    lastDesiredConfig = message;
    const run = configQueue.catch(() => {
      return;
    }).then(async () => {
      try {
        await serviceHost.needsConfiguration(message);
      } catch {
        if (lastDesiredConfig === message) {
          lastDesiredConfig = undefined;
        }
      }
    });
    configQueue = run;
    return run;
  };
  const refreshSavedLocale = () => {
    if (!serviceHost.readLocale)
      return Promise.resolve();
    if (localeRefresh)
      return localeRefresh;
    const startSeq = savedLocaleSeq;
    const run = Promise.resolve().then(() => serviceHost.readLocale()).then((read) => {
      if (savedLocaleSeq === startSeq) {
        cachedLocale = normalizeLocale(read, cachedLocale);
      }
    }).catch(() => {}).finally(() => {
      if (localeRefresh === run) {
        localeRefresh = null;
      }
    });
    localeRefresh = run;
    return run;
  };
  const pickLocale = (requestLocale, persistAsSaved = false) => {
    if (requestLocale) {
      const normalized = normalizeLocale(requestLocale, cachedLocale);
      if (persistAsSaved) {
        savedLocaleSeq += 1;
        cachedLocale = normalized;
      }
      return normalized;
    }
    refreshSavedLocale();
    return cachedLocale;
  };
  const buildState = (locale = cachedLocale) => {
    stateRevision += 1;
    return {
      forecast: controller.getForecastView(),
      settings: alertStore.getSettings(),
      alertState: alertStore.getStateSummary(),
      locale,
      hostTimeZone,
      revision: stateRevision,
      generation
    };
  };
  const emitForecastUpdated = (state) => {
    if (!alertStore.isStorageHealthy()) {
      syncConfigHealth();
      return;
    }
    const payload = toEmitPayload(state ?? buildState());
    const run = emitQueue.catch(() => {
      return;
    }).then(async () => {
      try {
        await serviceHost.emit(FORECAST_UPDATED_TOPIC, payload);
      } catch {}
    });
    emitQueue = run;
  };
  const flushPendingBaseline = () => {
    if (!pendingBaseline)
      return true;
    if (nativeBaseline.save(pendingBaseline)) {
      pendingBaseline = null;
      return true;
    }
    return false;
  };
  const refreshNativeSettings = () => {
    if (!serviceHost.readSettings) {
      return Promise.resolve(true);
    }
    if (!alertStore.isStorageHealthy()) {
      return Promise.resolve(false);
    }
    if (nativeSettingsRefresh)
      return nativeSettingsRefresh;
    const startSeq = settingsMutationSeq;
    const run = Promise.resolve().then(() => serviceHost.readSettings()).then((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return true;
      if (!alertStore.isStorageHealthy())
        return false;
      const parsed = parseNativeQuickSettings(raw);
      if (Object.keys(parsed).length === 0) {
        flushPendingBaseline();
        return !nativeBaseline.hasLoadError();
      }
      if (nativeBaseline.hasLoadError() && pendingBaseline === null) {
        syncConfigHealth(true);
        return false;
      }
      const effectiveBaseline = pendingBaseline ?? nativeBaseline.get();
      const currentSettings = alertStore.getSettings();
      const { nextSettings, nextBaseline, changed } = reconcileNativeSettings(currentSettings, effectiveBaseline, raw);
      const mergedSettings = { ...nextSettings };
      let mergedChanged = changed;
      if (settingsMutationSeq !== startSeq) {
        mergedChanged = false;
        for (const key of ["enabled", "threshold", "notifyGlobalReset", "notifyBankedGrant", "timeZone"]) {
          if (fieldMutationSeq[key] > startSeq) {
            mergedSettings[key] = currentSettings[key];
          } else if (mergedSettings[key] !== currentSettings[key]) {
            mergedChanged = true;
          }
        }
      }
      if (mergedChanged) {
        try {
          alertStore.updateSettings(mergedSettings, controller.getCurrentSnapshot());
        } catch {
          syncConfigHealth(true);
          return false;
        }
        if (!nativeBaseline.save(nextBaseline)) {
          pendingBaseline = { ...nextBaseline };
          syncConfigHealth(true);
        } else {
          pendingBaseline = null;
          syncConfigHealth();
        }
        emitForecastUpdated();
        return true;
      }
      if (!nativeBaseline.save(nextBaseline)) {
        pendingBaseline = { ...nextBaseline };
        syncConfigHealth(true);
      } else {
        pendingBaseline = null;
        syncConfigHealth();
      }
      return true;
    }).catch(() => false).finally(() => {
      if (nativeSettingsRefresh === run) {
        nativeSettingsRefresh = null;
      }
    });
    nativeSettingsRefresh = run;
    return run;
  };
  const awaitNativeSettings = async (timeoutMs = nativeSettingsTimeoutMs) => {
    if (!serviceHost.readSettings)
      return true;
    if (!alertStore.isStorageHealthy())
      return false;
    const pending = refreshNativeSettings();
    if (timeoutMs <= 0)
      return false;
    let timer;
    try {
      return await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined)
        clearTimeout(timer);
    }
  };
  controller = createForecastController({
    dataDir,
    fetch: fetch2,
    now,
    fetchTimeoutMs,
    getFormatOptions: () => ({
      timeZone: alertStore.getSettings().timeZone,
      locale: cachedLocale,
      hostTimeZone
    }),
    onFreshForecast: async (observation, atMs) => {
      syncConfigHealth();
      const synced = await awaitNativeSettings();
      if (!alertStore.isStorageHealthy())
        return;
      emitForecastUpdated();
      if (!synced)
        return;
      const before = JSON.stringify(alertStore.getStateSummary());
      await alertStore.evaluate(observation, atMs);
      syncConfigHealth();
      if (!alertStore.isStorageHealthy())
        return;
      const after = JSON.stringify(alertStore.getStateSummary());
      if (after !== before) {
        emitForecastUpdated();
      }
    }
  });
  syncConfigHealth();
  refreshSavedLocale();
  refreshNativeSettings();
  const readUsage = async (context) => {
    const requestLocale = pickLocale(context?.locale);
    await awaitNativeSettings();
    const result = await controller.readUsage({
      timeZone: alertStore.getSettings().timeZone,
      locale: requestLocale,
      hostTimeZone
    });
    syncConfigHealth();
    return result;
  };
  const waitHandler = createResetWindowWaitHandler({
    readUsage,
    getForecastView: controller.getForecastView,
    getLastResetAtMs: () => controller.getLastResetAtMs() ?? alertStore.getState().lastResetAtMs,
    now
  });
  const runSchedule = async (_request, context) => {
    pickLocale(context?.locale, true);
    const synced = await awaitNativeSettings();
    if (!synced) {
      syncConfigHealth();
      return { ok: true, skipped: "settings-timeout" };
    }
    if (!alertStore.isStorageHealthy()) {
      syncConfigHealth();
      return { ok: true, skipped: "disabled" };
    }
    syncConfigHealth();
    if (!alertStore.getSettings().enabled) {
      return { ok: true, skipped: "disabled" };
    }
    const view = controller.getForecastView();
    if (view.snapshot && !view.expired && view.ageMs !== null && view.ageMs < SCHEDULE_RECENT_WINDOW_MS) {
      return { ok: true, skipped: "recent" };
    }
    await readUsage();
    return { ok: true };
  };
  const readState = async (context) => {
    const locale = pickLocale(context?.locale);
    await awaitNativeSettings();
    if (!alertStore.isStorageHealthy()) {
      syncConfigHealth();
      throw new Error("Service storage unavailable");
    }
    if (!controller.getCurrentSnapshot()) {
      await readUsage();
    } else {
      syncConfigHealth();
    }
    return buildState(locale);
  };
  const saveSettings = async (settings, context) => {
    const locale = pickLocale(context?.locale);
    if (!alertStore.isStorageHealthy()) {
      syncConfigHealth();
      throw new Error("Service storage unavailable");
    }
    if (pendingBaseline !== null && !flushPendingBaseline()) {
      syncConfigHealth(true);
      throw new Error("Service storage unavailable");
    }
    const before = alertStore.getSettings();
    let updated;
    try {
      updated = alertStore.updateSettings(settings, controller.getCurrentSnapshot());
    } catch (error) {
      syncConfigHealth();
      throw error;
    }
    settingsMutationSeq += 1;
    for (const key of ["enabled", "threshold", "notifyGlobalReset", "notifyBankedGrant", "timeZone"]) {
      if (updated[key] !== before[key]) {
        fieldMutationSeq[key] = settingsMutationSeq;
      }
    }
    syncConfigHealth();
    const state = buildState(locale);
    emitForecastUpdated(state);
    return state;
  };
  const refreshState = async (context) => {
    const locale = pickLocale(context?.locale);
    await awaitNativeSettings();
    if (!alertStore.isStorageHealthy()) {
      syncConfigHealth();
      throw new Error("Service storage unavailable");
    }
    await readUsage();
    const state = buildState(locale);
    emitForecastUpdated(state);
    return state;
  };
  const testNotify = async (context) => {
    const locale = pickLocale(context?.locale);
    const result = await alertStore.sendTestNotification();
    syncConfigHealth();
    if (alertStore.isStorageHealthy()) {
      const state = buildState(locale);
      emitForecastUpdated(state);
      return { ...result, revision: state.revision, generation };
    }
    return result;
  };
  return {
    alertStore,
    controller,
    waitHandler,
    buildState,
    syncConfigHealth,
    refreshNativeSettings,
    flushAlerts: () => controller.flushAlerts(),
    flushConfigHealth: () => configQueue,
    flushEmits: () => emitQueue,
    flushLocale: () => localeRefresh ?? Promise.resolve(),
    flushNativeSettings: () => nativeSettingsRefresh ? nativeSettingsRefresh.then(() => {
      return;
    }) : Promise.resolve(),
    handlers: {
      readUsage,
      runSchedule,
      readState,
      saveSettings,
      refreshState,
      testNotify,
      waitStart: waitHandler.start,
      waitCheck: waitHandler.check,
      waitStop: waitHandler.stop
    }
  };
}

// src/main.ts
var serviceHost = createServiceHost({ env: process.env });
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!dataDir) {
  await serviceHost.needsConfiguration(STORAGE_UNAVAILABLE_MESSAGE).catch(() => {
    return;
  });
  throw new Error("Service storage unavailable");
}
var runtime;
try {
  runtime = createServiceRuntime({
    dataDir,
    serviceHost,
    initialLocale: process.env[OPENCHAMBER_LOCALE_ENV]
  });
} catch (error) {
  await serviceHost.needsConfiguration(STORAGE_UNAVAILABLE_MESSAGE).catch(() => {
    return;
  });
  throw error;
}
startService(process.env.OPENCHAMBER_SERVICE_PORT, process.env.OPENCHAMBER_SERVICE_TOKEN, runtime.handlers);
