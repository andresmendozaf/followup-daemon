import type { ApiKey } from '../config/index.js';
import type { SystemMetrics } from '../types/metrics.js';
import { REPORT_SCHEMA_VERSION, type ServerReport } from '../types/report.js';

/** Ruta del endpoint de recepción de reportes de followup-api. */
export const REPORTS_PATH = '/api/v1/reports';

/** Tiempo máximo de espera de una petición, acotado además por el intervalo de monitoreo. */
export const MAX_REQUEST_TIMEOUT_MS = 10_000;

const USER_AGENT = 'followup-daemon/0.1.0';

// Cota de lo que se copia a los logs desde la respuesta de la API.
const MAX_ERROR_MESSAGES = 5;
const MAX_ERROR_MESSAGE_LENGTH = 300;

/**
 * Resultado de un envío:
 * - accepted: la API guardó el reporte (201 created) o ya lo tenía (200 duplicate).
 * - rejected: la API rechazó el reporte (4xx); reenviarlo sin cambios no lo resolvería.
 * - unavailable: la API no respondió, tardó demasiado o respondió 5xx (por ejemplo, 503).
 */
export type SendResult =
  | { kind: 'accepted'; status: number; outcome: 'created' | 'duplicate'; latest: boolean | undefined }
  | { kind: 'rejected'; status: number; messages: string[] }
  | { kind: 'unavailable'; status: number | undefined; reason: string };

export function buildServerReport(
  daemonId: string,
  intervalMs: number,
  resources: SystemMetrics,
  now: () => Date = () => new Date(),
): ServerReport {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    daemonId,
    // Se toma después de generar la muestra: la API exige timestamp ≤ sentAt.
    sentAt: now().toISOString(),
    intervalMs,
    resources,
  };
}

export interface ReportSenderOptions {
  /** URL base ya validada por la configuración (sin barra final). */
  apiBaseUrl: string;
  apiKey: ApiKey;
  timeoutMs: number;
  /** Implementación de fetch; inyectable para pruebas. */
  fetch?: typeof fetch;
}

function truncate(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${singleLine.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : singleLine;
}

// Las respuestas de error de la API tienen message: string[] (400, 401, 409, 422, 503)
// o message: string (413, 500).
function errorMessages(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) {
    return [];
  }
  const { message } = body as { message?: unknown };
  const list = Array.isArray(message) ? message : [message];
  return list
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .slice(0, MAX_ERROR_MESSAGES)
    .map(truncate);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Motivo breve de un fallo de red. fetch informa "fetch failed" y deja el detalle en cause.
function describeNetworkError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `sin respuesta en ${timeoutMs} ms`;
  }
  if (error instanceof Error) {
    const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
    if (typeof cause?.code === 'string') {
      return cause.code;
    }
    if (typeof cause?.message === 'string') {
      return truncate(cause.message);
    }
    return truncate(error.message);
  }
  return truncate(String(error));
}

/**
 * Envía cada reporte a POST /api/v1/reports con la clave en Authorization: Bearer.
 * Nunca lanza por fallos de red o de la API: siempre devuelve un SendResult.
 * No reintenta: la siguiente muestra del ciclo es la que vuelve a intentar el contacto.
 */
export class ReportSender {
  readonly url: string;
  readonly #apiKey: ApiKey;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor({ apiBaseUrl, apiKey, timeoutMs, fetch: fetchImpl = globalThis.fetch }: ReportSenderOptions) {
    this.url = `${apiBaseUrl}${REPORTS_PATH}`;
    this.#apiKey = apiKey;
    this.#timeoutMs = timeoutMs;
    this.#fetch = fetchImpl;
  }

  async send(report: ServerReport): Promise<SendResult> {
    let status: number;
    let text: string;
    try {
      const response = await this.#fetch(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${this.#apiKey.reveal()}`,
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify(report),
        // La API nunca redirige; seguir una redirección podría enviar la clave a otro destino.
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      return { kind: 'unavailable', status: undefined, reason: describeNetworkError(error, this.#timeoutMs) };
    }

    const body = parseJson(text);
    if (status === 201 || status === 200) {
      const latest = (body as { latest?: unknown } | undefined)?.latest;
      return {
        kind: 'accepted',
        status,
        outcome: status === 201 ? 'created' : 'duplicate',
        latest: typeof latest === 'boolean' ? latest : undefined,
      };
    }
    const messages = errorMessages(body);
    if (status >= 400 && status < 500) {
      return { kind: 'rejected', status, messages };
    }
    return {
      kind: 'unavailable',
      status,
      reason: messages.length > 0 ? messages.join('; ') : `respuesta HTTP ${status} inesperada`,
    };
  }
}
