import type { AnomalySettings } from './anomalies.js';
import { trendCovers, type Trend, type TrendMetric } from './trends.js';

/** Estado que el controlador aplica a un dispositivo durante un tick. */
export interface DeviceScenario {
  /** El dispositivo envía reportes normalmente. false → se omite el envío. */
  connected: boolean;
  /** Fuerza CPU ≥ 85% en las métricas generadas. */
  highCpu: boolean;
  /** Fuerza RAM ≥ 85% en las métricas generadas. */
  highRam: boolean;
}

/** Ventana de ticks, con ambos extremos incluidos (fromTick ≤ toTick, ambos ≥ 1). */
export interface TickWindow {
  readonly fromTick: number;
  readonly toTick: number;
}

/**
 * Motivo por el que un dispositivo está desconectado en un tick:
 * - static: SCENARIO_DISCONNECTED_DEVICES, durante toda la ejecución.
 * - window: una ventana programada (SCENARIO_FILE), ya fusionada con las contiguas o superpuestas.
 */
export type Disconnection =
  | { readonly source: 'static' }
  | { readonly source: 'window'; readonly window: TickWindow };

/**
 * Escenarios activos, derivados de las variables de entorno y, opcionalmente, de SCENARIO_FILE.
 * Todos los conjuntos son inmutables para evitar mutación accidental.
 */
export interface ScenarioConfig {
  readonly highCpuDevices: ReadonlySet<string>;
  readonly highRamDevices: ReadonlySet<string>;
  readonly disconnectedDevices: ReadonlySet<string>;
  /**
   * Ventanas de desconexión programadas por dispositivo. Deben estar ordenadas y sin
   * superposiciones ni contigüidades (ver mergeWindows). Opcional: sin ventanas, solo
   * se aplican los escenarios estáticos.
   */
  readonly disconnectionWindows?: ReadonlyMap<string, readonly TickWindow[]>;
  /**
   * Tendencias por dispositivo. Para un mismo dispositivo y métrica no deben superponerse
   * (SCENARIO_FILE lo valida). Opcional: sin tendencias, cada métrica sigue su perfil.
   */
  readonly trends?: ReadonlyMap<string, readonly Trend[]>;
  /**
   * Anomalías automáticas (EA3-D5), ya validadas. Opcional: sin configuración (o con rate = 0)
   * no hay episodios automáticos. El valor predeterminado de ejecución (tasa 0,20) lo resuelve
   * src/config/scenarioFile.ts (resolveAnomalySettings), no este controlador.
   */
  readonly anomalies?: AnomalySettings;
}

type Env = Record<string, string | undefined>;

function parseDeviceList(raw: string | undefined): ReadonlySet<string> {
  if (!raw || raw.trim() === '') {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );
}

/**
 * Lee la configuración de escenarios desde variables de entorno.
 *
 * Variables soportadas (listas de daemonId separadas por comas):
 *   SCENARIO_HIGH_CPU_DEVICES   — fuerza CPU ≥ 85% en los dispositivos indicados
 *   SCENARIO_HIGH_RAM_DEVICES   — fuerza RAM ≥ 85% en los dispositivos indicados
 *   SCENARIO_DISCONNECTED_DEVICES — omite el envío de reportes de esos dispositivos
 *
 * Una variable indefinida o vacía equivale a lista vacía (sin escenario activo).
 */
export function readScenarioConfig(env: Env = process.env): ScenarioConfig {
  return {
    highCpuDevices: parseDeviceList(env['SCENARIO_HIGH_CPU_DEVICES']),
    highRamDevices: parseDeviceList(env['SCENARIO_HIGH_RAM_DEVICES']),
    disconnectedDevices: parseDeviceList(env['SCENARIO_DISCONNECTED_DEVICES']),
  };
}

/**
 * Avisos por identificadores de SCENARIO_HIGH_CPU_DEVICES, SCENARIO_HIGH_RAM_DEVICES o
 * SCENARIO_DISCONNECTED_DEVICES que no corresponden a ningún dispositivo del registro.
 * No son errores (compatibilidad con versiones anteriores): esos identificadores no tienen efecto.
 */
export function unknownScenarioDeviceWarnings(config: ScenarioConfig, knownDeviceIds: ReadonlySet<string>): string[] {
  const lists = [
    ['SCENARIO_HIGH_CPU_DEVICES', config.highCpuDevices],
    ['SCENARIO_HIGH_RAM_DEVICES', config.highRamDevices],
    ['SCENARIO_DISCONNECTED_DEVICES', config.disconnectedDevices],
  ] as const;
  const warnings: string[] = [];
  for (const [name, ids] of lists) {
    const unknown = [...ids].filter((id) => !knownDeviceIds.has(id));
    if (unknown.length > 0) {
      warnings.push(
        `${name}: ${unknown.map((id) => JSON.stringify(id)).join(', ')} no corresponde a ningún dispositivo y no tiene efecto; ` +
          `los identificadores se derivan de DAEMON_ID (por ejemplo ${JSON.stringify([...knownDeviceIds][0] ?? '')})`,
      );
    }
  }
  return warnings;
}

export interface MergedWindows {
  /** Ventanas ordenadas por fromTick, sin superposiciones ni contigüidades. */
  readonly windows: readonly TickWindow[];
  /** Pares de ventanas originales que se superponían (posible error de configuración). */
  readonly overlaps: ReadonlyArray<readonly [TickWindow, TickWindow]>;
}

/**
 * Fusiona las ventanas de un dispositivo en su unión:
 * - Superpuestas (5–8 y 7–10) → 5–10, y se informan en `overlaps`.
 * - Consecutivas (5–7 y 8–10) → 5–10, sin aviso: el dispositivo sigue desconectado sin
 *   pasar por una reconexión intermedia.
 * Así, las transiciones se calculan sobre la unión y nunca hay reconexiones falsas.
 */
export function mergeWindows(input: readonly TickWindow[]): MergedWindows {
  const sorted = [...input].sort((a, b) => a.fromTick - b.fromTick || a.toTick - b.toTick);
  const windows: TickWindow[] = [];
  const overlaps: Array<readonly [TickWindow, TickWindow]> = [];
  let previous: TickWindow | undefined;
  for (const window of sorted) {
    if (previous !== undefined && window.fromTick <= previous.toTick) {
      overlaps.push([previous, window]);
    }
    const last = windows[windows.length - 1];
    if (last !== undefined && window.fromTick <= last.toTick + 1) {
      windows[windows.length - 1] = Object.freeze({ fromTick: last.fromTick, toTick: Math.max(last.toTick, window.toTick) });
    } else {
      windows.push(Object.freeze({ fromTick: window.fromTick, toTick: window.toTick }));
    }
    previous = previous === undefined || window.toTick > previous.toTick ? window : previous;
  }
  return { windows: Object.freeze(windows), overlaps: Object.freeze(overlaps) };
}

/**
 * Determina el escenario activo para cada dispositivo en función de la configuración.
 * Sin configuración de escenario, todos los dispositivos están conectados y sin carga forzada.
 * No tiene estado mutable: cada consulta depende solo de la configuración, del dispositivo y del tick.
 *
 * Desconexión en un tick = SCENARIO_DISCONNECTED_DEVICES (toda la ejecución) o una ventana
 * programada que contenga el tick. Si un dispositivo tiene ambas, prevalece la estática.
 */
export class ScenarioController {
  readonly #highCpuDevices: ReadonlySet<string>;
  readonly #highRamDevices: ReadonlySet<string>;
  readonly #disconnectedDevices: ReadonlySet<string>;
  readonly #windows: ReadonlyMap<string, readonly TickWindow[]>;
  readonly #trends: ReadonlyMap<string, readonly Trend[]>;
  readonly #anomalies: AnomalySettings | undefined;

  constructor(config?: ScenarioConfig) {
    const c = config ?? readScenarioConfig();
    this.#highCpuDevices = c.highCpuDevices;
    this.#highRamDevices = c.highRamDevices;
    this.#disconnectedDevices = c.disconnectedDevices;
    this.#windows = c.disconnectionWindows ?? new Map();
    this.#trends = c.trends ?? new Map();
    this.#anomalies = c.anomalies;
  }

  /** Configuración de las anomalías automáticas, o undefined si no hay (equivale a desactivadas). */
  get anomalies(): AnomalySettings | undefined {
    return this.#anomalies;
  }

  /** true si una variable SCENARIO_HIGH_* fuerza la métrica del dispositivo. */
  isForced(deviceId: string, metric: TrendMetric): boolean {
    if (metric === 'cpu') return this.#highCpuDevices.has(deviceId);
    if (metric === 'memory') return this.#highRamDevices.has(deviceId);
    return false;
  }

  /** Tendencia de la métrica que cubre el tick, o null si no hay ninguna. */
  trendAt(deviceId: string, metric: TrendMetric, tick: number): Trend | null {
    return this.#trends.get(deviceId)?.find((t) => t.metric === metric && trendCovers(t, tick)) ?? null;
  }

  /** Tendencias configuradas de un dispositivo; vacía si no tiene. */
  trendsOf(deviceId: string): readonly Trend[] {
    return this.#trends.get(deviceId) ?? [];
  }

  /**
   * Escenario de un dispositivo. Con `tick`, también se aplican las ventanas programadas;
   * sin `tick` (uso anterior a EA3-D3), solo los escenarios estáticos.
   */
  getScenario(deviceId: string, tick?: number): DeviceScenario {
    return {
      connected:
        tick === undefined ? !this.#disconnectedDevices.has(deviceId) : this.disconnectionAt(deviceId, tick) === null,
      highCpu: this.#highCpuDevices.has(deviceId),
      highRam: this.#highRamDevices.has(deviceId),
    };
  }

  /** Motivo de la desconexión del dispositivo en el tick, o null si está conectado. */
  disconnectionAt(deviceId: string, tick: number): Disconnection | null {
    if (this.#disconnectedDevices.has(deviceId)) {
      return { source: 'static' };
    }
    const window = this.#windows.get(deviceId)?.find((w) => tick >= w.fromTick && tick <= w.toTick);
    return window === undefined ? null : { source: 'window', window };
  }

  /** Ventanas programadas (fusionadas) de un dispositivo; vacía si no tiene. */
  windowsOf(deviceId: string): readonly TickWindow[] {
    return this.#windows.get(deviceId) ?? [];
  }
}
