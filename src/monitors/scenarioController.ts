/** Estado que el controlador aplica a un dispositivo durante un tick. */
export interface DeviceScenario {
  /** El dispositivo envía reportes normalmente. false → se omite el envío. */
  connected: boolean;
  /** Fuerza CPU ≥ 85% en las métricas generadas. */
  highCpu: boolean;
  /** Fuerza RAM ≥ 85% en las métricas generadas. */
  highRam: boolean;
}

/**
 * Escenarios activos, derivados de las variables de entorno al arrancar.
 * Todos los conjuntos son inmutables para evitar mutación accidental.
 */
export interface ScenarioConfig {
  readonly highCpuDevices: ReadonlySet<string>;
  readonly highRamDevices: ReadonlySet<string>;
  readonly disconnectedDevices: ReadonlySet<string>;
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
 * Determina el escenario activo para cada dispositivo en función de la configuración.
 * Sin configuración de escenario, todos los dispositivos están conectados y sin carga forzada.
 * No tiene estado mutable: cada consulta a getScenario es independiente.
 */
export class ScenarioController {
  readonly #highCpuDevices: ReadonlySet<string>;
  readonly #highRamDevices: ReadonlySet<string>;
  readonly #disconnectedDevices: ReadonlySet<string>;

  constructor(config?: ScenarioConfig) {
    const c = config ?? readScenarioConfig();
    this.#highCpuDevices = c.highCpuDevices;
    this.#highRamDevices = c.highRamDevices;
    this.#disconnectedDevices = c.disconnectedDevices;
  }

  getScenario(deviceId: string): DeviceScenario {
    return {
      connected: !this.#disconnectedDevices.has(deviceId),
      highCpu: this.#highCpuDevices.has(deviceId),
      highRam: this.#highRamDevices.has(deviceId),
    };
  }
}
