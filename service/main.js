// src/cache.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { readFileSync as readFileSync2, renameSync as renameSync2, statSync as statSync2, unlinkSync as unlinkSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join2 } from "node:path";

// src/forecast.ts
var SOURCE_HOST = "codex-reset.com";
var MAX_STALE_MS = 15 * 60000;
var MAX_FUTURE_MS = 5 * 60000;
var MAX_CACHE_MS = 24 * 60 * 60000;
var MAX_EPOCH_MS = 8640000000000000;
var MAX_ID_LENGTH = 128;
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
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
var formatUtc = (ms) => {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};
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
  return { kind, deadlineMs, replacesOdds };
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
  return {
    ok: true,
    snapshot: {
      updatedAtMs,
      p24,
      p48,
      announcement: resolveAnnouncement(payload, lastResetAtMs, nowMs)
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
function forecastSnapshot(payload, nowMs) {
  const parsed = parseForecast(payload, nowMs);
  return parsed.ok ? parsed.snapshot : null;
}
function renderSnapshot(snapshot, nowMs, stale, reason) {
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
        windows["Expected by"] = row(formatUtc(announcement.deadlineMs));
    }
  }
  windows["As of"] = row(formatUtc(updatedAtMs));
  addReasonRow(windows, reason);
  windows["Source"] = row(SOURCE_HOST);
  return { ok: true, configured: true, usage: { windows } };
}

// src/tracker.ts
import http from "node:http";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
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
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var MENTIONS_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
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
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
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
// src/tracker.ts
var API = "https://codex-reset.com/api/forecast";
var PROVIDER = "ext-codex-reset-forecast";
var MAX_BODY = 16384;
var MAX_RESPONSE = 1e6;
var INTERVAL = 60000;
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
function createTracker({ fetch: request = fetch, now = Date.now, map, dataDir }) {
  let nextAttempt = -Infinity;
  let unknownDeadline = false;
  const file = dataDir === undefined ? undefined : join(dataDir, "forecast-cooldown");
  if (dataDir !== undefined) {
    if (!isAbsolute(dataDir) || !statSync(dataDir).isDirectory())
      throw new Error("Service storage unavailable");
    try {
      const saved = readFileSync(file, "utf8");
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
    const temporary = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(temporary, String(value), { mode: 384, flag: "wx" });
      created = true;
      renameSync(temporary, file);
    } finally {
      if (created) {
        try {
          unlinkSync(temporary);
        } catch {}
      }
    }
  };
  let current;
  let payload;
  let hasPayload = false;
  let lastError = "Forecast retry pending";
  let storageFailed = false;
  async function update() {
    try {
      const response = await request(API, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": "openchamber-codex-reset-forecast/0.2.0 (+https://github.com/mv2sa)" },
        redirect: "error",
        signal: AbortSignal.timeout(1e4)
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
    try {
      return map(payload, now());
    } catch {
      return failure("Invalid forecast data");
    }
  };
}
function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
function createService(token, dependencies) {
  if (!token)
    throw new Error("Service configuration unavailable");
  const usage = "readUsage" in dependencies ? dependencies.readUsage : createTracker(dependencies);
  return http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.url === "/health" && req.method === "GET") {
      send(res, 200, { ok: true });
      return;
    }
    if (req.url !== "/quota" || req.method !== "POST") {
      send(res, 404, { error: "not found" });
      return;
    }
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!res.headersSent)
          send(res, 413, { error: "request too large" });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY)
        return;
      let parsed;
      try {
        parsed = readQuotaProviderRequest(Buffer.concat(chunks).toString("utf8"));
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.provider !== PROVIDER || Object.keys(parsed.input.credentials).length !== 0) {
        send(res, 400, { error: "invalid request" });
        return;
      }
      usage().then((data) => send(res, 200, { ok: true, data })).catch(() => send(res, 200, { ok: true, data: failure("Forecast unavailable") }));
    });
    req.on("error", () => {
      if (!res.headersSent)
        send(res, 400, { error: "invalid request" });
    });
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
var MAX_FUTURE = 5 * 60000;
function createForecastReader({ dataDir, fetch: fetch2, now = Date.now }) {
  const file = join2(dataDir, "forecast-cache.json");
  let snapshot = null;
  let dirty = false;
  try {
    if (statSync2(file).size > 1024)
      throw new Error;
    const value = JSON.parse(readFileSync2(file, "utf8"));
    if (!isValidSnapshot(value) || value.updatedAtMs > now() + MAX_FUTURE)
      throw new Error;
    snapshot = value;
  } catch (error) {
    if (error.code !== "ENOENT") {
      try {
        unlinkSync2(file);
      } catch {}
    }
  }
  const save = (value) => {
    const temporary = `${file}.${randomUUID2()}.tmp`;
    let created = false;
    try {
      writeFileSync2(temporary, JSON.stringify(value), { mode: 384, flag: "wx" });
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
  const current = () => {
    if (snapshot && (now() - snapshot.updatedAtMs >= MAX_AGE || snapshot.updatedAtMs > now() + MAX_FUTURE)) {
      snapshot = null;
      dirty = false;
      try {
        unlinkSync2(file);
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
        unlinkSync2(file);
      } catch {}
    }
  };
  let tracker;
  try {
    tracker = createTracker({
      dataDir,
      fetch: fetch2,
      now,
      map: (payload, at) => {
        const value = forecastSnapshot(payload, at);
        if (!value)
          return { ok: false, configured: true, usage: null, error: "Invalid forecast data" };
        const previous = current();
        if (previous && value.updatedAtMs < previous.updatedAtMs) {
          return { ok: false, configured: true, usage: null, error: "Invalid forecast data" };
        }
        if (!previous || JSON.stringify(value) !== JSON.stringify(previous)) {
          snapshot = value;
          dirty = true;
        }
        flush();
        return renderSnapshot(snapshot, at, false, dirty ? "storage" : undefined);
      }
    });
  } catch {}
  return async () => {
    try {
      current();
      flush();
      if (!tracker)
        return { ...renderSnapshot(current(), now(), true, "storage"), error: "Forecast storage unavailable" };
      const result = await tracker();
      if (result.ok)
        return result;
      if (result.error === "Forecast storage unavailable" || result.error === "Forecast retry time unknown") {
        return { ...renderSnapshot(current(), now(), true, result.error === "Forecast retry time unknown" ? "retry-unknown" : "storage"), error: result.error };
      }
      return renderSnapshot(current(), now(), true, dirty ? "storage" : undefined);
    } catch {
      return { ...renderSnapshot(snapshot, now(), true, "storage"), error: "Forecast storage unavailable" };
    }
  };
}

// src/main.ts
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!dataDir)
  throw new Error("Service storage unavailable");
startService(process.env.OPENCHAMBER_SERVICE_PORT, process.env.OPENCHAMBER_SERVICE_TOKEN, { readUsage: createForecastReader({ dataDir }) });
