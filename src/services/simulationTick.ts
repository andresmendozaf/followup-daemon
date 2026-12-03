import { ANOMALY_METRICS, anomalyEpisodeAt, anomalyValueAt, type AnomalyEpisode } from '../monitors/anomalies.js';
import { profileFor } from '../monitors/deviceProfiles.js';
import type { Disconnection, ScenarioController } from '../monitors/scenarioController.js';
import { generatePlannedMetrics, type MetricSource, type MetricsPlan } from '../monitors/simulatedMetrics.js';
import { trendValueAt, type Trend, type TrendMetric } from '../monitors/trends.js';
import type { SimulatedDevice } from '../types/device.js';
import type { SystemMetrics } from '../types/metrics.js';
import type { ServerReport } from '../types/report.js';
import { createTickRandom } from '../utils/seededRandom.js';
import { buildServerReport, type SendResult } from './reportSender.js';

/** Cambio de conectividad de un dispositivo respecto del tick anterior. */
export type Transition =
  | { readonly kind: 'disconnected'; readonly reason: Disconnection }
  | { readonly kind: 'reconnected'; readonly previous: Disconnection };

/** Resultado de un dispositivo en un tick. */
export type DeviceTickResult =
  | { readonly deviceId: string; readonly status: 'offline'; readonly reason: Disconnection; readonly transition?: Transition }
  | {
      readonly deviceId: string;
      readonly status: 'sent';
      readonly metrics: SystemMetrics;
      /** Origen de cada métrica (forzada, tendencia, anomalía automática o perfil). No se envía a la API. */
      readonly origins: MetricOrigins;
      readonly result: SendResult;
      readonly transition?: Transition;
    }
  | { readonly deviceId: string; readonly status: 'error'; readonly error: unknown };

export interface TickOutcome {
  readonly tick: number;
  /** Un resultado por dispositivo, en el orden del registro. */
  readonly devices: readonly DeviceTickResult[];
}

/**
 * Avisos opcionales para registrar lo que ocurre en el tick. Si uno lanza un error, se trata
 * como un error de ese dispositivo y no afecta a los demás.
 */
export interface SimulationTickObserver {
  onTransition?(deviceId: string, transition: Transition, tick: number): void;
  onTrendEdge?(deviceId: string, edge: TrendEdge, tick: number): void;
  onAnomalyEdge?(deviceId: string, edge: AnomalyEdge, tick: number): void;
  onOffline?(deviceId: string, reason: Disconnection, tick: number): void;
  onMetrics?(deviceId: string, metrics: SystemMetrics, tick: number): void;
  onSendResult?(deviceId: string, metrics: SystemMetrics, result: SendResult, tick: number): void;
  onDeviceError?(deviceId: string, error: unknown, tick: number): void;
}

export interface SimulationTickOptions {
  readonly devices: readonly SimulatedDevice[];
  readonly scenarios: ScenarioController;
  readonly seed: number;
  /** MONITOR_INTERVAL_MS: se declara en cada reporte. */
  readonly intervalMs: number;
  /** Envío de reportes (ReportSender en producción). */
  readonly sender: { send(report: ServerReport): Promise<SendResult> };
  readonly observer?: SimulationTickObserver;
}

/**
 * Transición de conectividad en `tick`, comparando con `tick − 1`. Es una función pura de la
 * configuración: no guarda estado. En el tick 1 se compara con "conectado", así un dispositivo
 * desconectado desde el inicio registra su desconexión una vez.
 */
export function transitionAt(scenarios: ScenarioController, deviceId: string, tick: number): Transition | undefined {
  const now = scenarios.disconnectionAt(deviceId, tick);
  const before = tick > 1 ? scenarios.disconnectionAt(deviceId, tick - 1) : null;
  if (now !== null && before === null) return { kind: 'disconnected', reason: now };
  if (now === null && before !== null) return { kind: 'reconnected', previous: before };
  return undefined;
}

/** Inicio o fin de una tendencia en un tick. */
export interface TrendEdge {
  readonly kind: 'started' | 'ended';
  readonly trend: Trend;
}

/**
 * Bordes de las tendencias del dispositivo en el tick, sin estado:
 * - started: el tick es el fromTick de una tendencia.
 * - ended: el tick es el siguiente al toTick de una tendencia (desde aquí rige otra regla).
 * Se informan aunque el dispositivo esté desconectado en ese tick.
 */
export function trendEdgesAt(scenarios: ScenarioController, deviceId: string, tick: number): TrendEdge[] {
  const edges: TrendEdge[] = [];
  for (const trend of scenarios.trendsOf(deviceId)) {
    if (trend.toTick + 1 === tick) edges.push({ kind: 'ended', trend });
  }
  for (const trend of scenarios.trendsOf(deviceId)) {
    if (trend.fromTick === tick) edges.push({ kind: 'started', trend });
  }
  return edges;
}

/**
 * Origen del valor de una métrica en una muestra enviada:
 * - forced: carga forzada por variable (SCENARIO_HIGH_CPU_DEVICES / SCENARIO_HIGH_RAM_DEVICES).
 * - trend: tendencia programada explícitamente en SCENARIO_FILE.
 * - anomaly: episodio de anomalía automática (rampa o meseta).
 * - profile: operación normal según el perfil del tipo de dispositivo.
 * Solo "anomaly" cuenta como anomalía automática aplicada.
 */
export type MetricOrigin = 'forced' | 'trend' | 'anomaly' | 'profile';

export interface MetricDecision {
  readonly origin: MetricOrigin;
  readonly source: MetricSource;
  /** Episodio automático aplicado (solo con origin = anomaly). */
  readonly episode?: AnomalyEpisode;
}

const PROFILE_SOURCE: MetricSource = Object.freeze({ kind: 'profile' });
const HIGH_SOURCE: MetricSource = Object.freeze({ kind: 'high' });

/**
 * Decide el origen de una métrica del dispositivo en el tick. Precedencia definitiva (EA3-D5):
 * 1. Desconexión: se resuelve antes (sin muestra, no llega a esta función en el envío).
 * 2. Carga forzada por variable.
 * 3. Tendencia programada que cubre el tick.
 * 4. Episodio de anomalía automática planificado en el tick.
 * 5. Perfil normal.
 * Función pura de la configuración, el dispositivo, la métrica, el tick y la semilla. Cada nivel usa
 * fuentes aleatorias propias, por lo que la decisión de una métrica no altera ninguna otra.
 */
export function metricDecisionAt(
  scenarios: ScenarioController,
  deviceId: string,
  metric: TrendMetric,
  tick: number,
  seed: number,
): MetricDecision {
  if (scenarios.isForced(deviceId, metric)) return { origin: 'forced', source: HIGH_SOURCE };
  const trend = scenarios.trendAt(deviceId, metric, tick);
  if (trend !== null) return { origin: 'trend', source: { kind: 'fixed', value: trendValueAt(trend, tick, seed) } };
  const settings = scenarios.anomalies;
  const episode = anomalyEpisodeAt(settings, seed, deviceId, metric, tick);
  if (settings !== undefined && episode !== null) {
    return { origin: 'anomaly', source: { kind: 'fixed', value: anomalyValueAt(settings, seed, episode, tick) }, episode };
  }
  return { origin: 'profile', source: PROFILE_SOURCE };
}

/** Origen de cada métrica del dispositivo en el tick (ver metricDecisionAt). */
export function metricsPlanAt(scenarios: ScenarioController, deviceId: string, tick: number, seed: number): MetricsPlan {
  return {
    cpu: metricDecisionAt(scenarios, deviceId, 'cpu', tick, seed).source,
    memory: metricDecisionAt(scenarios, deviceId, 'memory', tick, seed).source,
    disk: metricDecisionAt(scenarios, deviceId, 'disk', tick, seed).source,
  };
}

/**
 * Aplicación efectiva de un episodio automático planificado, contada sobre sus ticks de meseta:
 * - applied: muestras elevadas generadas por el episodio (si el envío falla, la API no las recibe).
 * - el resto se reparte según la regla de mayor prioridad que lo anuló en cada tick.
 */
export interface EpisodeApplication {
  readonly elevatedTicks: number;
  readonly applied: number;
  readonly byDisconnection: number;
  readonly byForced: number;
  readonly byTrend: number;
}

/** Calcula la aplicación de un episodio sin ejecutarlo (función pura de la configuración). */
export function episodeApplication(scenarios: ScenarioController, episode: AnomalyEpisode, seed: number): EpisodeApplication {
  let applied = 0;
  let byDisconnection = 0;
  let byForced = 0;
  let byTrend = 0;
  for (let tick = episode.elevatedFrom; tick <= episode.endTick; tick++) {
    if (scenarios.disconnectionAt(episode.device, tick) !== null) {
      byDisconnection++;
      continue;
    }
    const { origin } = metricDecisionAt(scenarios, episode.device, episode.metric, tick, seed);
    if (origin === 'forced') byForced++;
    else if (origin === 'trend') byTrend++;
    else applied++;
  }
  return { elevatedTicks: episode.endTick - episode.elevatedFrom + 1, applied, byDisconnection, byForced, byTrend };
}

/** Inicio o fin de un episodio automático planificado, con su aplicación efectiva. */
export interface AnomalyEdge {
  readonly kind: 'started' | 'ended';
  readonly episode: AnomalyEpisode;
  readonly application: EpisodeApplication;
}

/**
 * Bordes de los episodios automáticos del dispositivo en el tick, sin estado:
 * - started: el tick es el primero del episodio (rampa o meseta).
 * - ended: el tick es el siguiente al último de la meseta (comienza la recuperación).
 * Se informan aunque el dispositivo esté desconectado o una regla de mayor prioridad anule el
 * episodio: `application` indica cuántas muestras elevadas se aplican realmente.
 */
export function anomalyEdgesAt(scenarios: ScenarioController, deviceId: string, tick: number, seed: number): AnomalyEdge[] {
  const settings = scenarios.anomalies;
  if (settings === undefined || settings.rate <= 0) return [];
  const edges: AnomalyEdge[] = [];
  for (const metric of ANOMALY_METRICS) {
    const previous = tick > 1 ? anomalyEpisodeAt(settings, seed, deviceId, metric, tick - 1) : null;
    if (previous !== null && previous.endTick === tick - 1) {
      edges.push({ kind: 'ended', episode: previous, application: episodeApplication(scenarios, previous, seed) });
    }
  }
  for (const metric of ANOMALY_METRICS) {
    const current = anomalyEpisodeAt(settings, seed, deviceId, metric, tick);
    if (current !== null && current.startTick === tick) {
      edges.push({ kind: 'started', episode: current, application: episodeApplication(scenarios, current, seed) });
    }
  }
  return edges;
}

/** Origen de las tres métricas de una muestra (para diagnóstico y pruebas; no viaja en el payload). */
export type MetricOrigins = Readonly<Record<TrendMetric, MetricOrigin>>;

/**
 * Crea la tarea de un tick de simulación: la que ejecuta MonitoringLoop en cada ciclo.
 *
 * En cada tick, para cada dispositivo y en paralelo:
 * 1. Consulta su escenario en ese tick. Si está desconectado, no genera métricas ni envía.
 * 2. Genera métricas según metricDecisionAt (carga forzada > tendencia > anomalía automática > perfil) y la fuente
 *    aleatoria de (semilla, dispositivo, tick).
 * 3. Arma el ServerReport v1 y lo envía.
 * Un fallo de un dispositivo (envío, generación u observador) no afecta a los demás.
 * La tarea no guarda estado entre ticks: el resultado depende solo de las opciones y del tick.
 */
export function createSimulationTick(options: SimulationTickOptions): (tick: number) => Promise<TickOutcome> {
  const { devices, scenarios, seed, intervalMs, sender, observer = {} } = options;

  async function runDevice(device: SimulatedDevice, tick: number): Promise<DeviceTickResult> {
    const { deviceId } = device;
    const transition = transitionAt(scenarios, deviceId, tick);
    if (transition !== undefined) observer.onTransition?.(deviceId, transition, tick);
    for (const edge of trendEdgesAt(scenarios, deviceId, tick)) observer.onTrendEdge?.(deviceId, edge, tick);
    for (const edge of anomalyEdgesAt(scenarios, deviceId, tick, seed)) observer.onAnomalyEdge?.(deviceId, edge, tick);

    const reason = scenarios.disconnectionAt(deviceId, tick);
    if (reason !== null) {
      observer.onOffline?.(deviceId, reason, tick);
      return { deviceId, status: 'offline', reason, ...(transition && { transition }) };
    }

    // Fuente propia de (semilla, dispositivo, tick): no comparte estado con los demás dispositivos.
    const random = createTickRandom(seed, deviceId, tick);
    const decisions = {
      cpu: metricDecisionAt(scenarios, deviceId, 'cpu', tick, seed),
      memory: metricDecisionAt(scenarios, deviceId, 'memory', tick, seed),
      disk: metricDecisionAt(scenarios, deviceId, 'disk', tick, seed),
    };
    const plan: MetricsPlan = { cpu: decisions.cpu.source, memory: decisions.memory.source, disk: decisions.disk.source };
    const origins: MetricOrigins = { cpu: decisions.cpu.origin, memory: decisions.memory.origin, disk: decisions.disk.origin };
    const metrics = generatePlannedMetrics(profileFor(device.deviceType), plan, random);
    observer.onMetrics?.(deviceId, metrics, tick);
    const result = await sender.send(buildServerReport(deviceId, intervalMs, metrics));
    observer.onSendResult?.(deviceId, metrics, result, tick);
    return { deviceId, status: 'sent', metrics, origins, result, ...(transition && { transition }) };
  }

  return async (tick: number): Promise<TickOutcome> => {
    const settled = await Promise.allSettled(devices.map((device) => runDevice(device, tick)));
    const results = settled.map((entry, index): DeviceTickResult => {
      if (entry.status === 'fulfilled') return entry.value;
      const deviceId = devices[index]!.deviceId;
      try {
        observer.onDeviceError?.(deviceId, entry.reason, tick);
      } catch {
        // Sin otro canal para informarlo; no debe interrumpir el resto del tick.
      }
      return { deviceId, status: 'error', error: entry.reason };
    });
    return { tick, devices: results };
  };
}
