import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiKey } from '../src/config/index.js';
import { buildServerReport, ReportSender, REPORTS_PATH } from '../src/services/reportSender.js';
import type { SystemMetrics } from '../src/types/metrics.js';

const KEY = 'test-key_0123456789abcdefghijklmnopqrstuv';
const BASE = 'http://127.0.0.1:3001';

const METRICS: SystemMetrics = {
  cpuUsagePercent: 25.4,
  memoryUsagePercent: 89.3,
  diskUsagePercent: 9.5,
  timestamp: '2026-10-31T20:42:24.735Z',
};

interface Call {
  url: string;
  init: RequestInit;
}

// fetch simulado que registra las llamadas y responde lo indicado.
function fakeFetch(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sender(fetchImpl: typeof fetch, timeoutMs = 1000): ReportSender {
  return new ReportSender({ apiBaseUrl: BASE, apiKey: new ApiKey(KEY), timeoutMs, fetch: fetchImpl });
}

const REPORT = buildServerReport('followup-local-01', 30000, METRICS, () => new Date('2026-10-31T20:42:25.012Z'));

describe('buildServerReport', () => {
  test('arma el contrato ServerReport v1 con resources sin modificar', () => {
    assert.deepEqual(REPORT, {
      schemaVersion: 1,
      daemonId: 'followup-local-01',
      sentAt: '2026-10-31T20:42:25.012Z',
      intervalMs: 30000,
      resources: METRICS,
    });
  });

  test('sin reloj inyectado, sentAt no es anterior al timestamp de la muestra', () => {
    const metrics = { ...METRICS, timestamp: new Date().toISOString() };
    const report = buildServerReport('d', 1000, metrics);
    assert.ok(Date.parse(report.sentAt) >= Date.parse(metrics.timestamp));
    assert.match(report.sentAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});

describe('ReportSender', () => {
  test('envía POST JSON a /api/v1/reports con la clave Bearer y sin seguir redirecciones', async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(201, { daemonId: 'followup-local-01', outcome: 'created', latest: true }),
    );
    const result = await sender(fetch).send(REPORT);

    assert.deepEqual(result, { kind: 'accepted', status: 201, outcome: 'created', latest: true });
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url, `${BASE}${REPORTS_PATH}`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const headers = init.headers as Record<string, string>;
    assert.equal(headers['Authorization'], `Bearer ${KEY}`);
    assert.equal(headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(String(init.body)), REPORT);
  });

  test('200 es un duplicado aceptado', async () => {
    const { fetch } = fakeFetch(() => json(200, { outcome: 'duplicate', latest: false }));
    assert.deepEqual(await sender(fetch).send(REPORT), {
      kind: 'accepted',
      status: 200,
      outcome: 'duplicate',
      latest: false,
    });
  });

  test('los 4xx son rechazos con los mensajes de la API', async () => {
    const cases: Array<[number, unknown, string[]]> = [
      [400, { statusCode: 400, error: 'Bad Request', message: ['intervalMs debe ser un entero entre 1000 y 86400000'] }, ['intervalMs debe ser un entero entre 1000 y 86400000']],
      [401, { statusCode: 401, error: 'Unauthorized', message: ['Se requiere una clave válida'] }, ['Se requiere una clave válida']],
      [409, { statusCode: 409, message: ['Ya existe un reporte'] }, ['Ya existe un reporte']],
      [413, { statusCode: 413, message: 'request entity too large' }, ['request entity too large']],
      [422, { statusCode: 422, message: ['sentAt está más de 5 minutos en el futuro'] }, ['sentAt está más de 5 minutos en el futuro']],
    ];
    for (const [status, body, messages] of cases) {
      const { fetch } = fakeFetch(() => json(status, body));
      assert.deepEqual(await sender(fetch).send(REPORT), { kind: 'rejected', status, messages }, `HTTP ${status}`);
    }
  });

  test('acota la cantidad y el largo de los mensajes copiados de la API', async () => {
    const { fetch } = fakeFetch(() => json(400, { message: Array.from({ length: 20 }, () => 'x'.repeat(1000)) }));
    const result = await sender(fetch).send(REPORT);
    assert.equal(result.kind, 'rejected');
    if (result.kind !== 'rejected') return;
    assert.equal(result.messages.length, 5);
    for (const message of result.messages) {
      assert.ok(message.length <= 301);
    }
  });

  test('503 y 500 indican API no disponible', async () => {
    const unavailable = fakeFetch(() => json(503, { message: ['El almacenamiento no está disponible'] }));
    assert.deepEqual(await sender(unavailable.fetch).send(REPORT), {
      kind: 'unavailable',
      status: 503,
      reason: 'El almacenamiento no está disponible',
    });

    const internal = fakeFetch(() => new Response('<html>error</html>', { status: 500 }));
    assert.deepEqual(await sender(internal.fetch).send(REPORT), {
      kind: 'unavailable',
      status: 500,
      reason: 'respuesta HTTP 500 inesperada',
    });
  });

  test('un fallo de red no lanza: informa el código del error', async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    });
    assert.deepEqual(await sender(fetch).send(REPORT), {
      kind: 'unavailable',
      status: undefined,
      reason: 'ECONNREFUSED',
    });
  });

  test('una API que no responde se corta por timeout', async () => {
    const hanging = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as typeof fetch;
    assert.deepEqual(await sender(hanging, 20).send(REPORT), {
      kind: 'unavailable',
      status: undefined,
      reason: 'sin respuesta en 20 ms',
    });
  });

  test('contra un servidor HTTP real, el reporte llega con el contrato completo', async () => {
    const { createServer } = await import('node:http');
    let received: { method?: string; url?: string; auth?: string; body: string } | undefined;
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk));
      request.on('end', () => {
        received = { method: request.method, url: request.url, auth: request.headers.authorization, body };
        response.writeHead(201, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ outcome: 'created', latest: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const real = new ReportSender({ apiBaseUrl: `http://127.0.0.1:${port}`, apiKey: new ApiKey(KEY), timeoutMs: 2000 });
      const result = await real.send(REPORT);

      assert.equal(result.kind, 'accepted');
      assert.equal(received?.method, 'POST');
      assert.equal(received?.url, REPORTS_PATH);
      assert.equal(received?.auth, `Bearer ${KEY}`);
      assert.deepEqual(JSON.parse(received!.body), REPORT);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
