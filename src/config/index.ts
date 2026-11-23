import { inspect } from 'node:util';

import { LOG_LEVELS, type LogLevel } from '../utils/logger.js';

/**
 * Clave compartida con la API (DAEMON_API_KEY). El valor solo se obtiene con reveal();
 * cualquier conversión a texto (logs, JSON, util.inspect) muestra un marcador.
 */
export class ApiKey {
  static readonly REDACTED = '[clave oculta]';
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return ApiKey.REDACTED;
  }

  toJSON(): string {
    return ApiKey.REDACTED;
  }

  [inspect.custom](): string {
    return ApiKey.REDACTED;
  }
}

export interface DaemonConfig {
  readonly daemonId: string;
  readonly monitorIntervalMs: number;
  readonly apiBaseUrl: string;
  readonly apiKey: ApiKey;
  readonly simulationMode: boolean;
  readonly logLevel: LogLevel;
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: string[]) {
    super(`Configuración inválida:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

type Env = Record<string, string | undefined>;

// Resultado de un parser: el valor válido o el motivo del rechazo.
type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

// Límites del contrato ServerReport v1 de followup-api (src/reports/dto/server-report.dto.ts).
export const DAEMON_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const MIN_INTERVAL_MS = 1_000;
export const MAX_INTERVAL_MS = 86_400_000;

// DAEMON_ID actúa como prefijo de los diez daemonId de dispositivo derivados.
// El sufijo más largo es '-cam-08' (7 caracteres), por lo que el prefijo no puede
// superar los 57 caracteres para mantener los identificadores dentro de los 64 del contrato.
export const MAX_DAEMON_ID_PREFIX_LENGTH = 57;

// Reglas de DAEMON_API_KEY de followup-api (src/auth/daemon-api-key.ts).
export const MIN_API_KEY_LENGTH = 32;
export const MAX_API_KEY_LENGTH = 256;
const MIN_API_KEY_DISTINCT_CHARS = 10;
const TOKEN68 = /^[A-Za-z0-9\-._~+/]+=*$/;

// undefined: variable obligatoria, sin valor predeterminado.
const DEFAULTS: Readonly<Record<string, string | undefined>> = {
  DAEMON_ID: 'followup-local-01',
  MONITOR_INTERVAL_MS: '30000',
  // 127.0.0.1 y no localhost: en Windows, localhost puede resolverse a ::1 y la API escucha solo en IPv4.
  API_BASE_URL: 'http://127.0.0.1:3001',
  DAEMON_API_KEY: undefined,
  SIMULATION_MODE: 'true',
  LOG_LEVEL: 'info',
};

type VariableName =
  | 'DAEMON_ID'
  | 'MONITOR_INTERVAL_MS'
  | 'API_BASE_URL'
  | 'DAEMON_API_KEY'
  | 'SIMULATION_MODE'
  | 'LOG_LEVEL';

function parseDaemonId(raw: string): ParseResult<string> {
  if (!DAEMON_ID_PATTERN.test(raw)) {
    return {
      ok: false,
      reason: `debe tener entre 1 y ${MAX_DAEMON_ID_PREFIX_LENGTH} caracteres: letras sin tilde, dígitos, ".", "_" o "-"; se recibió ${JSON.stringify(raw)}`,
    };
  }
  if (raw.length > MAX_DAEMON_ID_PREFIX_LENGTH) {
    return {
      ok: false,
      reason: `debe tener como máximo ${MAX_DAEMON_ID_PREFIX_LENGTH} caracteres para que los identificadores de dispositivo derivados no superen los 64 del contrato de la API; se recibió ${JSON.stringify(raw)}`,
    };
  }
  return { ok: true, value: raw };
}

// El intervalo se declara a la API en cada reporte, y la API solo admite de 1 s a 24 h.
// Ese máximo queda muy por debajo del límite de setTimeout (unos 24,8 días).
function parseIntervalMs(raw: string): ParseResult<number> {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < MIN_INTERVAL_MS || value > MAX_INTERVAL_MS) {
    return {
      ok: false,
      reason: `debe ser un entero entre ${MIN_INTERVAL_MS} y ${MAX_INTERVAL_MS} (1 s a 24 h); se recibió ${JSON.stringify(raw)}`,
    };
  }
  return { ok: true, value };
}

// Los mensajes de error de la URL nunca incluyen el valor recibido,
// ya que podría contener credenciales o tokens.
function parseHttpUrl(raw: string): ParseResult<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'no es una URL válida' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'debe usar el protocolo http o https' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'no debe incluir credenciales (usuario o contraseña)' };
  }
  if (raw.includes('?')) {
    return { ok: false, reason: 'no debe incluir parámetros de consulta (?...)' };
  }
  if (raw.includes('#')) {
    return { ok: false, reason: 'no debe incluir fragmentos (#...)' };
  }
  return { ok: true, value: `${url.origin}${url.pathname.replace(/\/+$/, '')}` };
}

// Mismas reglas que la API. Los motivos nunca incluyen la clave ni fragmentos de ella.
function parseApiKey(raw: string): ParseResult<ApiKey> {
  if (raw.length < MIN_API_KEY_LENGTH || raw.length > MAX_API_KEY_LENGTH) {
    return { ok: false, reason: `debe tener entre ${MIN_API_KEY_LENGTH} y ${MAX_API_KEY_LENGTH} caracteres` };
  }
  if (!TOKEN68.test(raw)) {
    return { ok: false, reason: 'solo admite letras sin tilde, dígitos y los caracteres - . _ ~ + / (y = al final)' };
  }
  if (new Set(raw).size < MIN_API_KEY_DISTINCT_CHARS) {
    return {
      ok: false,
      reason: `es demasiado simple: debe tener al menos ${MIN_API_KEY_DISTINCT_CHARS} caracteres distintos`,
    };
  }
  return { ok: true, value: new ApiKey(raw) };
}

function parseBoolean(raw: string): ParseResult<boolean> {
  const normalized = raw.toLowerCase();
  if (normalized === 'true') return { ok: true, value: true };
  if (normalized === 'false') return { ok: true, value: false };
  return { ok: false, reason: `debe ser "true" o "false"; se recibió ${JSON.stringify(raw)}` };
}

function parseLogLevel(raw: string): ParseResult<LogLevel> {
  if ((LOG_LEVELS as readonly string[]).includes(raw)) {
    return { ok: true, value: raw as LogLevel };
  }
  return {
    ok: false,
    reason: `debe ser uno de: ${LOG_LEVELS.join(', ')}; se recibió ${JSON.stringify(raw)}`,
  };
}

/**
 * Lee y valida la configuración del Daemon.
 * Los valores predeterminados se aplican solo cuando la variable no está definida;
 * una variable definida pero vacía se considera inválida. DAEMON_API_KEY es obligatoria.
 * Lanza ConfigError con todos los problemas encontrados.
 */
export function loadConfig(env: Env = process.env): DaemonConfig {
  const issues: string[] = [];

  function read<T>(name: VariableName, parse: (raw: string) => ParseResult<T>): T {
    const value = env[name];
    const fallback = DEFAULTS[name];
    if (value === undefined && fallback === undefined) {
      issues.push(`${name}: es obligatoria y no está definida`);
      return undefined as T;
    }
    const raw = value === undefined ? (fallback as string) : value.trim();
    if (raw === '') {
      issues.push(`${name}: está definida pero vacía`);
      return undefined as T;
    }
    const result = parse(raw);
    if (!result.ok) {
      issues.push(`${name}: ${result.reason}`);
      return undefined as T;
    }
    return result.value;
  }

  const config: DaemonConfig = {
    daemonId: read('DAEMON_ID', parseDaemonId),
    monitorIntervalMs: read('MONITOR_INTERVAL_MS', parseIntervalMs),
    apiBaseUrl: read('API_BASE_URL', parseHttpUrl),
    apiKey: read('DAEMON_API_KEY', parseApiKey),
    simulationMode: read('SIMULATION_MODE', parseBoolean),
    logLevel: read('LOG_LEVEL', parseLogLevel),
  };

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }
  return Object.freeze(config);
}
