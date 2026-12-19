import http from 'node:http';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import {
  OPENCHAMBER_LOCALE_HEADER,
  SERVICE_SCHEDULE_PATH,
  WAITS_CHECK_PATH,
  WAITS_START_PATH,
  WAITS_STOP_PATH,
  isOpenChamberLocale,
  readQuotaProviderRequest,
  readServiceScheduleRequest,
  readWaitCheckRequest,
  readWaitStartRequest,
  readWaitStopRequest,
  type GuestWaitCheckRequest,
  type GuestWaitCheckResult,
  type GuestWaitStartRequest,
  type GuestWaitStartResult,
  type GuestWaitStopRequest,
  type QuotaProviderUsageData,
  type ServiceScheduleRequest,
} from '@openchamber/sdk';
import {
  parseSettingsUpdate,
  type AlertSettingsUpdate,
  type ServiceStateResponse,
  type TestNotifyResponse,
} from './alerts-contract';

const API = 'https://codex-reset.com/api/forecast';
const PROVIDER = 'ext-codex-reset-forecast';
const USER_AGENT = 'openchamber-codex-reset-forecast/0.3.2 (+https://github.com/mv2sa)';
const SCHEDULE_ID = 'forecast-check';
const MAX_BODY = 16_384;
const MAX_WAITS_CHECK_BODY = 262_144;
const MAX_RESPONSE = 1_000_000;
const INTERVAL = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export type ServiceRequestContext = {
  locale: string | null;
};

type Mapper = (payload: unknown, nowMs: number, freshFetch: boolean) => QuotaProviderUsageData;
type Dependencies = {
  fetch?: typeof fetch;
  now?: () => number;
  map: Mapper;
  dataDir?: string;
  fetchTimeoutMs?: number;
};
type ExtraServiceHandlers = {
  runSchedule?: (request: ServiceScheduleRequest, context?: ServiceRequestContext) => Promise<{ ok: true; skipped?: string }>;
  readState?: (context?: ServiceRequestContext) => Promise<ServiceStateResponse>;
  saveSettings?: (settings: AlertSettingsUpdate, context?: ServiceRequestContext) => Promise<ServiceStateResponse>;
  refreshState?: (context?: ServiceRequestContext) => Promise<ServiceStateResponse>;
  testNotify?: (context?: ServiceRequestContext) => Promise<TestNotifyResponse>;
  waitStart?: (request: GuestWaitStartRequest, context?: ServiceRequestContext) => Promise<GuestWaitStartResult>;
  waitCheck?: (request: GuestWaitCheckRequest, context?: ServiceRequestContext) => Promise<GuestWaitCheckResult>;
  waitStop?: (request: GuestWaitStopRequest, context?: ServiceRequestContext) => Promise<void>;
};
type ServiceDependencies = (Dependencies | { readUsage: (context?: ServiceRequestContext) => Promise<QuotaProviderUsageData> }) & ExtraServiceHandlers;

const failure = (error: string): QuotaProviderUsageData => ({ configured: true, ok: false, usage: null, error });

function retryDelay(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) {
    const delay = Number(value.trim()) * 1000;
    return Number.isSafeInteger(delay) && Number.isSafeInteger(now + delay) ? delay : 0;
  }
  const date = Date.parse(value);
  return Number.isSafeInteger(date) ? Math.max(0, date - now) : 0;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body) throw new Error();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE) throw new Error();
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export function createTracker({
  fetch: request = fetch,
  now = Date.now,
  map,
  dataDir,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
}: Dependencies) {
  let nextAttempt = -Infinity;
  let unknownDeadline = false;
  const file = dataDir === undefined ? undefined : join(dataDir, 'forecast-cooldown');
  if (dataDir !== undefined) {
    if (!isAbsolute(dataDir) || !statSync(dataDir).isDirectory()) throw new Error('Service storage unavailable');
    try {
      const saved = readFileSync(file!, 'utf8');
      if (saved === 'pending') unknownDeadline = true;
      else {
        if (!/^\d{1,16}$/.test(saved)) throw new Error();
        const value = Number(saved);
        if (!Number.isSafeInteger(value)) throw new Error();
        nextAttempt = value;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Service storage unavailable');
    }
  }
  const save = (value: number | 'pending') => {
    if (!file) return;
    const temporary = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(temporary, String(value), { mode: 0o600, flag: 'wx' });
      created = true;
      renameSync(temporary, file);
    } finally {
      if (created) {
        try { unlinkSync(temporary); } catch { /* Already renamed. */ }
      }
    }
  };
  let current: Promise<void> | undefined;
  let payload: unknown;
  let hasPayload = false;
  let fetchSeq = 0;
  let lastMappedSeq = 0;
  let lastError = 'Forecast retry pending';
  let storageFailed = false;

  async function update(): Promise<void> {
    try {
      const response = await request(API, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        redirect: 'error',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (response.status === 429 || response.status === 503) {
        const at = now();
        const retryAt = Math.max(nextAttempt, at + retryDelay(response.headers.get('retry-after'), at));
        nextAttempt = retryAt;
        lastError = response.status === 429 ? 'Forecast rate limited' : 'Forecast unavailable';
        hasPayload = false;
        payload = undefined;
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok) {
        lastError = 'Forecast request failed';
        hasPayload = false;
        payload = undefined;
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      payload = await readResponse(response);
      hasPayload = true;
      fetchSeq += 1;
    } catch {
      hasPayload = false;
      payload = undefined;
      lastError = 'Forecast unavailable';
    }
  }

  return async (): Promise<QuotaProviderUsageData> => {
    if (unknownDeadline) return failure('Forecast retry time unknown');
    if (storageFailed) {
      try { save(nextAttempt); storageFailed = false; }
      catch { return failure('Forecast storage unavailable'); }
    }
    if (!current && now() >= nextAttempt) {
      nextAttempt = now() + INTERVAL;
      try { save('pending'); }
      catch {
        nextAttempt = -Infinity;
        return failure('Forecast storage unavailable');
      }
      current = update().then(() => {
        try { save(nextAttempt); }
        catch { storageFailed = true; }
      }).finally(() => { current = undefined; });
    }
    if (current) await current;
    if (storageFailed) return failure('Forecast storage unavailable');
    if (!hasPayload) return failure(lastError);
    const freshFetch = fetchSeq !== lastMappedSeq;
    lastMappedSeq = fetchSeq;
    try { return map(payload, now(), freshFetch); }
    catch { return failure('Invalid forecast data'); }
  };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBoundedBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  onBody: (raw: string) => void,
  maxBytes: number = MAX_BODY,
): void {
  let size = 0;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {
      if (!res.headersSent) send(res, 413, { error: 'request too large' });
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > maxBytes || res.headersSent) return;
    onBody(Buffer.concat(chunks).toString('utf8'));
  });
  req.on('error', () => { if (!res.headersSent) send(res, 400, { error: 'invalid request' }); });
}

function readRequestLocale(req: http.IncomingMessage): string | null {
  const raw = req.headers[OPENCHAMBER_LOCALE_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return isOpenChamberLocale(trimmed) ? trimmed : null;
}

export function createService(token: string, dependencies: ServiceDependencies): http.Server {
  if (!token) throw new Error('Service configuration unavailable');
  const usage = 'readUsage' in dependencies ? dependencies.readUsage : createTracker(dependencies);
  return http.createServer((req, res) => {
    if (req.headers.origin !== undefined) {
      send(res, 403, { error: 'forbidden' }); return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: 'unauthorized' }); return;
    }
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname === '/health' && req.method === 'GET') {
      send(res, 200, { ok: true }); return;
    }
    const context: ServiceRequestContext = { locale: readRequestLocale(req) };
    if (pathname === '/quota' && req.method === 'POST') {
      readBoundedBody(req, res, (raw) => {
        let parsed: ReturnType<typeof readQuotaProviderRequest>;
        try { parsed = readQuotaProviderRequest(raw); }
        catch { parsed = null; }
        if (!parsed || parsed.provider !== PROVIDER || Object.keys(parsed.input.credentials).length !== 0) {
          send(res, 400, { error: 'invalid request' }); return;
        }
        void usage(context).then((data) => send(res, 200, { ok: true, data }))
          .catch(() => send(res, 200, { ok: true, data: failure('Forecast unavailable') }));
      });
      return;
    }
    if (pathname === SERVICE_SCHEDULE_PATH && req.method === 'POST' && dependencies.runSchedule) {
      const runSchedule = dependencies.runSchedule;
      readBoundedBody(req, res, (raw) => {
        let parsed: ReturnType<typeof readServiceScheduleRequest>;
        try { parsed = readServiceScheduleRequest(raw); }
        catch { parsed = null; }
        if (!parsed || parsed.id !== SCHEDULE_ID) {
          send(res, 400, { error: 'invalid schedule request' }); return;
        }
        void runSchedule(parsed, context)
          .then((result) => send(res, 200, result))
          .catch(() => send(res, 200, { ok: true }));
      });
      return;
    }
    if (pathname === '/state' && req.method === 'GET' && dependencies.readState) {
      void dependencies.readState(context)
        .then((data) => send(res, 200, data))
        .catch(() => send(res, 500, { error: 'Could not read forecast state.' }));
      return;
    }
    if (pathname === '/settings' && req.method === 'PUT' && dependencies.saveSettings) {
      const saveSettings = dependencies.saveSettings;
      readBoundedBody(req, res, (raw) => {
        let json: unknown;
        try { json = JSON.parse(raw); }
        catch { send(res, 400, { error: 'Invalid JSON payload.' }); return; }
        const parsed = parseSettingsUpdate(json);
        if (!parsed) {
          send(res, 400, { error: 'Invalid settings. Threshold must be 1 to 100 and timeZone must be auto, UTC, or a valid IANA time zone.' });
          return;
        }
        void saveSettings(parsed, context)
          .then((data) => send(res, 200, data))
          .catch(() => send(res, 500, { error: 'Could not save alert settings.' }));
      });
      return;
    }
    if (pathname === '/refresh' && req.method === 'POST' && dependencies.refreshState) {
      const refreshState = dependencies.refreshState;
      readBoundedBody(req, res, () => {
        void refreshState(context)
          .then((data) => send(res, 200, data))
          .catch(() => send(res, 500, { error: 'Could not refresh forecast.' }));
      });
      return;
    }
    if (pathname === '/test-notify' && req.method === 'POST' && dependencies.testNotify) {
      const testNotify = dependencies.testNotify;
      readBoundedBody(req, res, () => {
        void testNotify(context)
          .then((data) => send(res, 200, data))
          .catch(() => send(res, 500, { error: 'Could not send test notification.' }));
      });
      return;
    }
    if (pathname === WAITS_START_PATH && req.method === 'POST' && dependencies.waitStart) {
      const waitStart = dependencies.waitStart;
      readBoundedBody(req, res, (raw) => {
        let parsed: ReturnType<typeof readWaitStartRequest>;
        try { parsed = readWaitStartRequest(raw); }
        catch { parsed = null; }
        if (!parsed) {
          send(res, 400, { error: 'invalid wait start request' }); return;
        }
        void waitStart(parsed, context)
          .then((data) => send(res, 200, data))
          .catch(() => send(res, 500, { error: 'Could not start wait.' }));
      });
      return;
    }
    if (pathname === WAITS_CHECK_PATH && req.method === 'POST' && dependencies.waitCheck) {
      const waitCheck = dependencies.waitCheck;
      readBoundedBody(req, res, (raw) => {
        let parsed: ReturnType<typeof readWaitCheckRequest>;
        try { parsed = readWaitCheckRequest(raw); }
        catch { parsed = null; }
        if (!parsed) {
          send(res, 400, { error: 'invalid wait check request' }); return;
        }
        void waitCheck(parsed, context)
          .then((data) => send(res, 200, data))
          .catch(() => send(res, 500, { error: 'Could not check waits.' }));
      }, MAX_WAITS_CHECK_BODY);
      return;
    }
    if (pathname === WAITS_STOP_PATH && req.method === 'POST' && dependencies.waitStop) {
      const waitStop = dependencies.waitStop;
      readBoundedBody(req, res, (raw) => {
        let parsed: ReturnType<typeof readWaitStopRequest>;
        try { parsed = readWaitStopRequest(raw); }
        catch { parsed = null; }
        if (!parsed) {
          send(res, 400, { error: 'invalid wait stop request' }); return;
        }
        void waitStop(parsed, context)
          .then(() => send(res, 200, { ok: true }))
          .catch(() => send(res, 500, { error: 'Could not stop wait.' }));
      });
      return;
    }
    send(res, 404, { error: 'not found' });
  });
}

export function startService(portValue: string | undefined, token: string | undefined, dependencies: ServiceDependencies): http.Server {
  const port = Number(portValue);
  if (!portValue || !Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('Service configuration unavailable');
  }
  return createService(token, dependencies).listen(port, '127.0.0.1');
}
