import http from 'node:http';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { readQuotaProviderRequest, type QuotaProviderUsageData } from '@openchamber/sdk';

const API = 'https://codex-reset.com/api/forecast';
const PROVIDER = 'ext-codex-reset-forecast';
const MAX_BODY = 16_384;
const MAX_RESPONSE = 1_000_000;
const INTERVAL = 60_000;

type Mapper = (payload: unknown, nowMs: number) => QuotaProviderUsageData;
type Dependencies = { fetch?: typeof fetch; now?: () => number; map: Mapper; dataDir?: string };
type ServiceDependencies = Dependencies | { readUsage: () => Promise<QuotaProviderUsageData> };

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

export function createTracker({ fetch: request = fetch, now = Date.now, map, dataDir }: Dependencies) {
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
  let lastError = 'Forecast retry pending';
  let storageFailed = false;

  async function update(): Promise<void> {
    try {
      const response = await request(API, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'openchamber-codex-reset-forecast/0.2.0 (+https://github.com/mv2sa)' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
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
    try { return map(payload, now()); }
    catch { return failure('Invalid forecast data'); }
  };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function createService(token: string, dependencies: ServiceDependencies): http.Server {
  if (!token) throw new Error('Service configuration unavailable');
  const usage = 'readUsage' in dependencies ? dependencies.readUsage : createTracker(dependencies);
  return http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: 'unauthorized' }); return;
    }
    if (req.url === '/health' && req.method === 'GET') {
      send(res, 200, { ok: true }); return;
    }
    if (req.url !== '/quota' || req.method !== 'POST') {
      send(res, 404, { error: 'not found' }); return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!res.headersSent) send(res, 413, { error: 'request too large' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      let parsed: ReturnType<typeof readQuotaProviderRequest>;
      try { parsed = readQuotaProviderRequest(Buffer.concat(chunks).toString('utf8')); }
      catch { parsed = null; }
      if (!parsed || parsed.provider !== PROVIDER || Object.keys(parsed.input.credentials).length !== 0) {
        send(res, 400, { error: 'invalid request' }); return;
      }
      void usage().then((data) => send(res, 200, { ok: true, data }))
        .catch(() => send(res, 200, { ok: true, data: failure('Forecast unavailable') }));
    });
    req.on('error', () => { if (!res.headersSent) send(res, 400, { error: 'invalid request' }); });
  });
}

export function startService(portValue: string | undefined, token: string | undefined, dependencies: ServiceDependencies): http.Server {
  const port = Number(portValue);
  if (!portValue || !Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('Service configuration unavailable');
  }
  return createService(token, dependencies).listen(port, '127.0.0.1');
}
