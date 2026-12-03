import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  ANOMALY_METRICS,
  anomalySettingsIssues,
  buildAnomalySettings,
  DEFAULT_ANOMALY_RATE,
  type AnomalySettings,
  type AnomalySettingsInput,
} from '../monitors/anomalies.js';
import { mergeWindows, type ScenarioConfig, type TickWindow } from '../monitors/scenarioController.js';
import { isTenthsValue, MAX_TREND_NOISE, METRIC_LABELS, TREND_METRICS, type Trend, type TrendMetric } from '../monitors/trends.js';
import { isValidSeed, MAX_SEED, resolveSimulationSeed } from '../utils/seededRandom.js';
import { ConfigError, DAEMON_ID_PATTERN } from './index.js';

/**
 * Archivo de escenarios (SCENARIO_FILE), versión 1:
 *
 * {
 *   "version": 1,                          obligatorio; hoy solo existe la versión 1
 *   "description": "texto libre",          opcional; se muestra en el log al iniciar
 *   "seed": 12345,                         opcional; SIMULATION_SEED tiene prioridad
 *   "disconnections": [                    opcional; ventanas de desconexión programadas
 *     { "device": "<daemonId>", "fromTick": 5, "toTick": 10 }
 *   ],
 *   "trends": [                            opcional; tendencias graduales (EA3-D4)
 *     { "device": "<daemonId>", "metric": "cpu", "fromTick": 2, "toTick": 6,
 *       "fromValue": 40, "toValue": 80, "noise": 1.5 }
 *   ],
 *   "anomalies": {                         opcional; anomalías automáticas (EA3-D5)
 *     "rate": 0.2,                         todos los campos son opcionales (ver src/monitors/anomalies.ts)
 *     "thresholds": { "cpu": 85, "memory": 85, "disk": 90 },
 *     "openAfter": 5, "resolveAfter": 3,
 *     "episodeTicks": 6, "recoveryTicks": 4, "rampTicks": 0
 *   }
 * }
 *
 * La validación es estricta: cualquier campo no declarado es un error. Cada etapa agregó su sección
 * sin cambiar las existentes: los archivos de EA3-D3 y EA3-D4 siguen siendo válidos.
 */
export const SCENARIO_FILE_VERSION = 1;

/** Tamaño máximo del archivo: un escenario es texto breve; evita leer archivos equivocados. */
export const MAX_SCENARIO_FILE_BYTES = 1_000_000;

const TOP_LEVEL_KEYS = ['version', 'description', 'seed', 'disconnections', 'trends', 'anomalies'] as const;
const ANOMALY_KEYS = ['rate', 'thresholds', 'openAfter', 'resolveAfter', 'episodeTicks', 'recoveryTicks', 'rampTicks'] as const;
const WINDOW_KEYS = ['device', 'fromTick', 'toTick'] as const;
const TREND_KEYS = ['device', 'metric', 'fromTick', 'toTick', 'fromValue', 'toValue', 'noise'] as const;

/** Contenido validado del archivo de escenarios. */
export interface ScenarioFile {
  /** Ruta absoluta del archivo leído. */
  readonly path: string;
  readonly description: string | undefined;
  readonly seed: number | undefined;
  /** Ventanas por dispositivo, ya fusionadas (ver mergeWindows). */
  readonly disconnectionWindows: ReadonlyMap<string, readonly TickWindow[]>;
  /** Tendencias validadas (sin superposiciones por dispositivo y métrica), en el orden del archivo. */
  readonly trends: readonly Trend[];
  /**
   * Sección "anomalies" tal como se escribió (solo los campos presentes, con tipos validados).
   * undefined si no existe. Los límites y la compatibilidad se validan al combinarla con
   * ANOMALY_RATE y los valores predeterminados (resolveAnomalySettings).
   */
  readonly anomalies: AnomalySettingsInput | undefined;
  /** Avisos no bloqueantes (por ejemplo, ventanas superpuestas). */
  readonly warnings: readonly string[];
}

type FileReader = (path: string) => string;

const describe = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'un arreglo';
  if (typeof value === 'string') return JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value);
  if (typeof value === 'object') return 'un objeto';
  return String(value);
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveTick(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function unknownKeys(object: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(object).filter((key) => !allowed.includes(key));
}

const windowText = (w: TickWindow): string => `${w.fromTick}–${w.toTick}`;

/**
 * Valida el contenido (texto JSON) de un archivo de escenarios.
 * `knownDeviceIds` son los identificadores del registro: un dispositivo desconocido es un error.
 * Devuelve el escenario y la lista de problemas; si hay problemas, el escenario no debe usarse.
 */
export function parseScenarioFile(
  content: string,
  path: string,
  knownDeviceIds: ReadonlySet<string>,
): { file: ScenarioFile | undefined; issues: string[] } {
  const issues: string[] = [];
  let data: unknown;
  try {
    // Se quita la marca BOM que agregan algunos editores en Windows.
    data = JSON.parse(content.replace(/^﻿/, ''));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { file: undefined, issues: [`no contiene JSON válido: ${reason}`] };
  }

  if (!isPlainObject(data)) {
    return { file: undefined, issues: [`debe contener un objeto JSON; se encontró ${describe(data)}`] };
  }

  for (const key of unknownKeys(data, TOP_LEVEL_KEYS)) {
    issues.push(`campo no admitido ${JSON.stringify(key)} (admitidos: ${TOP_LEVEL_KEYS.join(', ')})`);
  }

  if (!('version' in data)) {
    issues.push(`version: es obligatorio y debe ser ${SCENARIO_FILE_VERSION}`);
  } else if (data['version'] !== SCENARIO_FILE_VERSION) {
    issues.push(`version: debe ser ${SCENARIO_FILE_VERSION}; se recibió ${describe(data['version'])}`);
  }

  let description: string | undefined;
  if ('description' in data) {
    if (typeof data['description'] !== 'string') {
      issues.push(`description: debe ser un texto; se recibió ${describe(data['description'])}`);
    } else {
      description = data['description'];
    }
  }

  let seed: number | undefined;
  if ('seed' in data) {
    const value = data['seed'];
    if (typeof value !== 'number' || !isValidSeed(value)) {
      issues.push(`seed: debe ser un entero entre 0 y ${MAX_SEED}; se recibió ${describe(value)}`);
    } else {
      seed = value;
    }
  }

  const byDevice = new Map<string, TickWindow[]>();
  if ('disconnections' in data) {
    const list = data['disconnections'];
    if (!Array.isArray(list)) {
      issues.push(`disconnections: debe ser un arreglo; se recibió ${describe(list)}`);
    } else {
      list.forEach((entry: unknown, index) => {
        const at = `disconnections[${index}]`;
        if (!isPlainObject(entry)) {
          issues.push(`${at}: debe ser un objeto { device, fromTick, toTick }; se recibió ${describe(entry)}`);
          return;
        }
        let valid = true;
        for (const key of unknownKeys(entry, WINDOW_KEYS)) {
          issues.push(`${at}: campo no admitido ${JSON.stringify(key)} (admitidos: ${WINDOW_KEYS.join(', ')})`);
          valid = false;
        }
        const device = entry['device'];
        if (typeof device !== 'string' || !DAEMON_ID_PATTERN.test(device)) {
          issues.push(`${at}.device: debe ser un identificador de dispositivo válido; se recibió ${describe(device)}`);
          valid = false;
        } else if (!knownDeviceIds.has(device)) {
          issues.push(
            `${at}.device: el dispositivo ${JSON.stringify(device)} no existe; los identificadores se derivan de DAEMON_ID (por ejemplo ${JSON.stringify([...knownDeviceIds][0] ?? '')})`,
          );
          valid = false;
        }
        const { fromTick, toTick } = entry;
        if (!isPositiveTick(fromTick)) {
          issues.push(`${at}.fromTick: debe ser un entero mayor o igual que 1; se recibió ${describe(fromTick)}`);
          valid = false;
        }
        if (!isPositiveTick(toTick)) {
          issues.push(`${at}.toTick: debe ser un entero mayor o igual que 1; se recibió ${describe(toTick)}`);
          valid = false;
        }
        if (isPositiveTick(fromTick) && isPositiveTick(toTick) && fromTick > toTick) {
          issues.push(`${at}: fromTick (${fromTick}) no puede ser mayor que toTick (${toTick})`);
          valid = false;
        }
        if (valid) {
          const windows = byDevice.get(device as string) ?? [];
          windows.push({ fromTick: fromTick as number, toTick: toTick as number });
          byDevice.set(device as string, windows);
        }
      });
    }
  }

  const trends = parseTrends(data, knownDeviceIds, issues);
  const anomalies = parseAnomalies(data, issues);

  if (issues.length > 0) {
    return { file: undefined, issues };
  }

  const warnings: string[] = [];
  const disconnectionWindows = new Map<string, readonly TickWindow[]>();
  for (const [device, windows] of byDevice) {
    const merged = mergeWindows(windows);
    for (const [a, b] of merged.overlaps) {
      warnings.push(
        `${device}: las ventanas ${windowText(a)} y ${windowText(b)} se superponen; se usa su unión`,
      );
    }
    disconnectionWindows.set(device, merged.windows);
  }

  return {
    file: Object.freeze({ path, description, seed, disconnectionWindows, trends, anomalies, warnings: Object.freeze(warnings) }),
    issues: [],
  };
}

function deviceIssue(at: string, device: unknown, knownDeviceIds: ReadonlySet<string>): string | undefined {
  if (typeof device !== 'string' || !DAEMON_ID_PATTERN.test(device)) {
    return `${at}.device: debe ser un identificador de dispositivo válido; se recibió ${describe(device)}`;
  }
  if (!knownDeviceIds.has(device)) {
    return `${at}.device: el dispositivo ${JSON.stringify(device)} no existe; los identificadores se derivan de DAEMON_ID (por ejemplo ${JSON.stringify([...knownDeviceIds][0] ?? '')})`;
  }
  return undefined;
}

/**
 * Sección "trends". Reglas:
 * - metric: cpu, memory o disk. fromValue / toValue: 0–100 con un decimal como máximo.
 * - noise: opcional, 0–20 con un decimal como máximo (0 = sin ruido).
 * - Ventana inclusiva con fromTick ≤ toTick. Si fromTick = toTick, fromValue debe ser igual a toValue.
 * - Dos tendencias del mismo dispositivo y métrica no pueden compartir ningún tick: se rechaza en
 *   lugar de elegir una en silencio. Las consecutivas (una termina en t y otra empieza en t + 1) sí se admiten.
 */
function parseTrends(data: Record<string, unknown>, knownDeviceIds: ReadonlySet<string>, issues: string[]): readonly Trend[] {
  if (!('trends' in data)) return Object.freeze([]);
  const list = data['trends'];
  if (!Array.isArray(list)) {
    issues.push(`trends: debe ser un arreglo; se recibió ${describe(list)}`);
    return Object.freeze([]);
  }

  const trends: Array<{ index: number; trend: Trend }> = [];
  list.forEach((entry: unknown, index) => {
    const at = `trends[${index}]`;
    if (!isPlainObject(entry)) {
      issues.push(`${at}: debe ser un objeto { device, metric, fromTick, toTick, fromValue, toValue, noise? }; se recibió ${describe(entry)}`);
      return;
    }
    const before = issues.length;
    for (const key of unknownKeys(entry, TREND_KEYS)) {
      issues.push(`${at}: campo no admitido ${JSON.stringify(key)} (admitidos: ${TREND_KEYS.join(', ')})`);
    }
    const problem = deviceIssue(at, entry['device'], knownDeviceIds);
    if (problem !== undefined) issues.push(problem);

    const metric = entry['metric'];
    if (typeof metric !== 'string' || !(TREND_METRICS as readonly string[]).includes(metric)) {
      issues.push(`${at}.metric: debe ser uno de: ${TREND_METRICS.join(', ')}; se recibió ${describe(metric)}`);
    }
    const { fromTick, toTick, fromValue, toValue } = entry;
    for (const [name, value] of [['fromTick', fromTick], ['toTick', toTick]] as const) {
      if (!isPositiveTick(value)) issues.push(`${at}.${name}: debe ser un entero mayor o igual que 1; se recibió ${describe(value)}`);
    }
    for (const [name, value] of [['fromValue', fromValue], ['toValue', toValue]] as const) {
      if (!isTenthsValue(value, 0, 100)) {
        issues.push(`${at}.${name}: debe ser un número entre 0 y 100 con un decimal como máximo; se recibió ${describe(value)}`);
      }
    }
    const noise = 'noise' in entry ? entry['noise'] : 0;
    if (!isTenthsValue(noise, 0, MAX_TREND_NOISE)) {
      issues.push(`${at}.noise: debe ser un número entre 0 y ${MAX_TREND_NOISE} con un decimal como máximo; se recibió ${describe(entry['noise'])}`);
    }
    if (isPositiveTick(fromTick) && isPositiveTick(toTick)) {
      if (fromTick > toTick) {
        issues.push(`${at}: fromTick (${fromTick}) no puede ser mayor que toTick (${toTick})`);
      } else if (fromTick === toTick && fromValue !== toValue && isTenthsValue(fromValue, 0, 100) && isTenthsValue(toValue, 0, 100)) {
        issues.push(`${at}: una tendencia de un solo tick (${fromTick}) debe tener fromValue igual a toValue; se recibió ${fromValue} y ${toValue}`);
      }
    }
    if (issues.length === before) {
      trends.push({
        index,
        trend: Object.freeze({
          device: entry['device'] as string,
          metric: metric as TrendMetric,
          fromTick: fromTick as number,
          toTick: toTick as number,
          fromValue: fromValue as number,
          toValue: toValue as number,
          noise: noise as number,
        }),
      });
    }
  });

  // Superposiciones en el mismo dispositivo y métrica: ambiguas, se rechazan.
  for (let i = 0; i < trends.length; i++) {
    for (let j = i + 1; j < trends.length; j++) {
      const a = trends[i]!;
      const b = trends[j]!;
      if (
        a.trend.device === b.trend.device &&
        a.trend.metric === b.trend.metric &&
        a.trend.fromTick <= b.trend.toTick &&
        b.trend.fromTick <= a.trend.toTick
      ) {
        issues.push(
          `trends[${a.index}] y trends[${b.index}]: se superponen en ${a.trend.device} (${METRIC_LABELS[a.trend.metric]}, ticks ` +
            `${a.trend.fromTick}–${a.trend.toTick} y ${b.trend.fromTick}–${b.trend.toTick}); una métrica solo puede tener una tendencia por tick`,
        );
      }
    }
  }
  return Object.freeze(trends.map((t) => t.trend));
}

/**
 * Sección "anomalies": un objeto con campos opcionales. Aquí se validan los campos admitidos y sus
 * tipos; los límites y la compatibilidad entre campos (umbral sobre el techo de los perfiles,
 * meseta ≥ openAfter, recuperación ≥ resolveAfter, tasa alcanzable) se validan con la
 * configuración ya combinada, porque ANOMALY_RATE puede reemplazar la tasa del archivo.
 */
function parseAnomalies(data: Record<string, unknown>, issues: string[]): AnomalySettingsInput | undefined {
  if (!('anomalies' in data)) return undefined;
  const section = data['anomalies'];
  if (!isPlainObject(section)) {
    issues.push(`anomalies: debe ser un objeto { rate?, thresholds?, openAfter?, resolveAfter?, episodeTicks?, recoveryTicks?, rampTicks? }; se recibió ${describe(section)}`);
    return undefined;
  }
  for (const key of unknownKeys(section, ANOMALY_KEYS)) {
    issues.push(`anomalies: campo no admitido ${JSON.stringify(key)} (admitidos: ${ANOMALY_KEYS.join(', ')})`);
  }
  const input: { -readonly [K in keyof AnomalySettingsInput]: AnomalySettingsInput[K] } = {};
  for (const key of ['rate', 'openAfter', 'resolveAfter', 'episodeTicks', 'recoveryTicks', 'rampTicks'] as const) {
    if (!(key in section)) continue;
    const value = section[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push(`anomalies.${key}: debe ser un número; se recibió ${describe(value)}`);
    } else {
      input[key] = value;
    }
  }
  if ('thresholds' in section) {
    const thresholds = section['thresholds'];
    if (!isPlainObject(thresholds)) {
      issues.push(`anomalies.thresholds: debe ser un objeto { cpu?, memory?, disk? }; se recibió ${describe(thresholds)}`);
    } else {
      for (const key of unknownKeys(thresholds, ANOMALY_METRICS)) {
        issues.push(`anomalies.thresholds: campo no admitido ${JSON.stringify(key)} (admitidos: ${ANOMALY_METRICS.join(', ')})`);
      }
      const parsed: Partial<Record<(typeof ANOMALY_METRICS)[number], number>> = {};
      for (const metric of ANOMALY_METRICS) {
        if (!(metric in thresholds)) continue;
        const value = thresholds[metric];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          issues.push(`anomalies.thresholds.${metric}: debe ser un número; se recibió ${describe(value)}`);
        } else {
          parsed[metric] = value;
        }
      }
      input.thresholds = Object.freeze(parsed);
    }
  }
  return Object.freeze(input);
}

export type AnomalyRateOrigin = 'ANOMALY_RATE' | 'SCENARIO_FILE' | 'default';

/**
 * Configuración efectiva de las anomalías automáticas.
 * Tasa: ANOMALY_RATE > "anomalies.rate" de SCENARIO_FILE > 0,20 (predeterminada).
 * Los demás campos: los de la sección "anomalies" o, si faltan, los predeterminados (alineados con
 * los valores predeterminados de alertas de followup-api; ver buildAnomalySettings).
 * Devuelve los problemas de validación; si hay alguno, la configuración no debe usarse.
 */
export function resolveAnomalySettings(
  envRate: number | undefined,
  fileSection: AnomalySettingsInput | undefined,
): { settings: AnomalySettings; rateOrigin: AnomalyRateOrigin; warning: string | undefined; issues: string[] } {
  const fileRate = fileSection?.rate;
  const rateOrigin: AnomalyRateOrigin = envRate !== undefined ? 'ANOMALY_RATE' : fileRate !== undefined ? 'SCENARIO_FILE' : 'default';
  const settings = buildAnomalySettings({ ...fileSection, rate: envRate ?? fileRate ?? DEFAULT_ANOMALY_RATE });
  const issues = anomalySettingsIssues(settings).map((issue) =>
    issue.startsWith('rate:') && rateOrigin === 'ANOMALY_RATE' ? `ANOMALY_RATE${issue.slice('rate'.length)}` : `anomalies.${issue}`,
  );
  const warning =
    envRate !== undefined && fileRate !== undefined && envRate !== fileRate
      ? `ANOMALY_RATE=${envRate} tiene prioridad sobre "anomalies.rate": ${fileRate} de SCENARIO_FILE`
      : undefined;
  return { settings, rateOrigin, warning, issues };
}

function readError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'ENOENT':
      return 'el archivo no existe';
    case 'EISDIR':
      return 'la ruta corresponde a un directorio, no a un archivo';
    case 'EACCES':
    case 'EPERM':
      return 'no se puede leer el archivo (permiso denegado)';
    default:
      return `no se puede leer el archivo (${code ?? (error instanceof Error ? error.message : String(error))})`;
  }
}

/**
 * Lee y valida SCENARIO_FILE. La ruta relativa se resuelve desde el directorio de trabajo.
 * Lanza ConfigError con todos los problemas, cada uno con el prefijo "SCENARIO_FILE".
 */
export function loadScenarioFile(
  rawPath: string,
  knownDeviceIds: ReadonlySet<string>,
  readFile: FileReader = (p) => readFileSync(p, 'utf8'),
): ScenarioFile {
  const path = resolve(rawPath);
  let content: string;
  try {
    content = readFile(path);
  } catch (error) {
    throw new ConfigError([`SCENARIO_FILE: ${readError(error)}: ${path}`]);
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_SCENARIO_FILE_BYTES) {
    throw new ConfigError([`SCENARIO_FILE: el archivo supera ${MAX_SCENARIO_FILE_BYTES} bytes: ${path}`]);
  }
  const { file, issues } = parseScenarioFile(content, path, knownDeviceIds);
  if (file === undefined) {
    throw new ConfigError(issues.map((issue) => `SCENARIO_FILE (${path}): ${issue}`));
  }
  return file;
}

/**
 * Combina los escenarios de las variables de entorno con los del archivo.
 * Precedencia: SCENARIO_DISCONNECTED_DEVICES desconecta durante toda la ejecución, por lo que
 * las ventanas del archivo para ese dispositivo se ignoran (con un aviso).
 */
export function combineScenarios(
  env: ScenarioConfig,
  file: ScenarioFile | undefined,
  anomalies?: AnomalySettings,
): { config: ScenarioConfig; warnings: string[] } {
  const warnings = [...(file?.warnings ?? [])];
  const windows = new Map<string, readonly TickWindow[]>();
  for (const [device, list] of file?.disconnectionWindows ?? []) {
    if (env.disconnectedDevices.has(device)) {
      warnings.push(
        `${device}: SCENARIO_DISCONNECTED_DEVICES lo desconecta durante toda la ejecución y tiene prioridad; se ignoran sus ventanas de SCENARIO_FILE (${list.map(windowText).join(', ')})`,
      );
      continue;
    }
    windows.set(device, list);
  }

  // Tendencias. Una alta carga forzada por variable prevalece sobre la tendencia de esa métrica, y un
  // dispositivo desconectado durante toda la ejecución nunca envía: en ambos casos la tendencia se
  // ignora con un aviso. Las demás métricas del dispositivo conservan sus tendencias.
  const trends = new Map<string, Trend[]>();
  for (const trend of file?.trends ?? []) {
    const label = `${trend.device}: tendencia de ${METRIC_LABELS[trend.metric]} ${trend.fromTick}–${trend.toTick}`;
    if (env.disconnectedDevices.has(trend.device)) {
      warnings.push(`${label} ignorada: SCENARIO_DISCONNECTED_DEVICES lo desconecta durante toda la ejecución`);
      continue;
    }
    if (trend.metric === 'cpu' && env.highCpuDevices.has(trend.device)) {
      warnings.push(`${label} ignorada: SCENARIO_HIGH_CPU_DEVICES fuerza la CPU y tiene prioridad`);
      continue;
    }
    if (trend.metric === 'memory' && env.highRamDevices.has(trend.device)) {
      warnings.push(`${label} ignorada: SCENARIO_HIGH_RAM_DEVICES fuerza la RAM y tiene prioridad`);
      continue;
    }
    trends.set(trend.device, [...(trends.get(trend.device) ?? []), trend]);
  }

  return {
    config: {
      highCpuDevices: env.highCpuDevices,
      highRamDevices: env.highRamDevices,
      disconnectedDevices: env.disconnectedDevices,
      disconnectionWindows: windows,
      trends,
      // Las anomalías automáticas no se descartan por dispositivo: la precedencia se aplica por tick
      // (metricDecisionAt), así se distingue entre episodios planificados y efectivamente aplicados.
      ...(anomalies !== undefined && { anomalies }),
    },
    warnings,
  };
}

export type SeedOrigin = 'SIMULATION_SEED' | 'SCENARIO_FILE' | 'generated';

/**
 * Semilla según la precedencia: SIMULATION_SEED > seed de SCENARIO_FILE > generada.
 * Si ambas fuentes están definidas con valores distintos, devuelve un aviso.
 */
export function resolveSeed(
  envSeed: number | undefined,
  fileSeed: number | undefined,
  generate?: () => number,
): { seed: number; origin: SeedOrigin; warning: string | undefined } {
  const { seed, source } = resolveSimulationSeed(envSeed ?? fileSeed, generate);
  const origin: SeedOrigin = source === 'generated' ? 'generated' : envSeed !== undefined ? 'SIMULATION_SEED' : 'SCENARIO_FILE';
  const warning =
    envSeed !== undefined && fileSeed !== undefined && envSeed !== fileSeed
      ? `SIMULATION_SEED=${envSeed} tiene prioridad sobre "seed": ${fileSeed} de SCENARIO_FILE`
      : undefined;
  return { seed, origin, warning };
}
