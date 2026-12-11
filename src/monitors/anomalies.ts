import { createTickRandom } from '../utils/seededRandom.js';
import { DEVICE_PROFILES } from './deviceProfiles.js';
import { isTenthsValue, METRIC_LABELS, TREND_METRICS, type TrendMetric } from './trends.js';

/**
 * Anomalías automáticas (EA3-D5): episodios reproducibles de CPU, RAM o disco elevados.
 *
 * MODELO
 * Para cada par (dispositivo, métrica) la línea de ticks se divide en ciclos de B ticks:
 *
 *   B = rampTicks + episodeTicks + recoveryTicks
 *
 * Cada ciclo contiene un episodio con probabilidad p (decisión propia del ciclo); si lo contiene,
 * el episodio ocupa el comienzo del ciclo:
 *
 *   [rampa: rampTicks bajo el umbral][meseta: episodeTicks ≥ umbral][recuperación: recoveryTicks normales]
 *
 * Si el ciclo no contiene episodio, sus B ticks son normales (perfil).
 *
 * TASA (proporción de tiempo en anomalía)
 * La tasa r es la proporción esperada de pares dispositivo × métrica × tick con una muestra
 * elevada planificada por el motor (ticks de meseta). Cada ciclo aporta episodeTicks muestras
 * elevadas con probabilidad p, así que a largo plazo:
 *
 *   r = p × episodeTicks / B      ⇒      p = r × B / episodeTicks
 *
 * p (probabilidad de iniciar un episodio en un ciclo) y r (proporción de tiempo) son cosas
 * distintas: con los valores predeterminados (B = 10, episodeTicks = 6) una tasa de 0,20 requiere
 * p = 1/3. Como p ≤ 1, la tasa máxima alcanzable es episodeTicks / B (0,6 con esos valores).
 * La rampa forma parte del episodio pero no del numerador: sus muestras quedan bajo el umbral.
 *
 * GARANTÍAS
 * - Meseta ≥ openAfter muestras consecutivas sobre el umbral: alcanza para abrir la alerta.
 * - Al menos recoveryTicks ≥ resolveAfter muestras normales entre dos mesetas: alcanza para resolverla.
 * - Las muestras de la meseta están en [umbral + 1, 100] y las de la rampa y la recuperación quedan
 *   por debajo del umbral (los umbrales deben superar el máximo de los perfiles): la variación
 *   aleatoria nunca interrumpe la racha elevada ni la normal.
 *
 * DETERMINISMO E INDEPENDENCIA
 * Todo depende solo de (semilla, dispositivo, métrica, tick o ciclo) mediante fuentes propias:
 * - desfase del par:     createTickRandom(seed, "<id>/anomaly/<métrica>/phase", 1)
 * - decisión del ciclo k: createTickRandom(seed, "<id>/anomaly/<métrica>/block", k + 1)
 * - valor de la meseta:  createTickRandom(seed, "<id>/anomaly/<métrica>", tick)
 * Ninguna comparte estado con la fuente principal del dispositivo ni con otros pares: activar,
 * desactivar o anular un episodio no cambia ningún otro valor. El desfase evita que todos los pares
 * comiencen sus ciclos en el mismo tick. El "/" no es válido en un daemonId, así que estas claves
 * nunca coinciden con la de un dispositivo.
 */

export type AnomalyMetric = TrendMetric;
export const ANOMALY_METRICS = TREND_METRICS;

/** Tasa predeterminada: 20 % del tiempo de cada par dispositivo × métrica en anomalía (a largo plazo). */
export const DEFAULT_ANOMALY_RATE = 0.2;

/**
 * Valores de referencia alineados con los predeterminados de followup-api (ALERT_*): son la
 * referencia del simulador para diseñar episodios, no una lectura ni una modificación de la API.
 */
export const DEFAULT_ANOMALY_THRESHOLDS: Readonly<Record<AnomalyMetric, number>> = Object.freeze({ cpu: 85, memory: 85, disk: 90 });
export const DEFAULT_OPEN_AFTER = 5;
export const DEFAULT_RESOLVE_AFTER = 3;

/** Las muestras de la meseta quedan al menos este número de puntos sobre el umbral. */
export const ELEVATED_MARGIN = 1;

export const ANOMALY_LIMITS = Object.freeze({
  samples: Object.freeze({ min: 1, max: 100 }),
  episodeTicks: Object.freeze({ max: 1000 }),
  recoveryTicks: Object.freeze({ max: 1000 }),
  rampTicks: Object.freeze({ min: 0, max: 100 }),
});

/** Configuración completa (ya combinada con los valores predeterminados) de las anomalías automáticas. */
export interface AnomalySettings {
  /** Proporción objetivo de tiempo en anomalía, de 0 a 1. 0 = desactivadas. */
  readonly rate: number;
  /** Umbral de referencia por métrica: las muestras de la meseta son ≥ umbral + ELEVATED_MARGIN. */
  readonly thresholds: Readonly<Record<AnomalyMetric, number>>;
  /** Muestras elevadas consecutivas que necesita la API para abrir una alerta (referencia). */
  readonly openAfter: number;
  /** Muestras normales consecutivas que necesita la API para resolverla (referencia). */
  readonly resolveAfter: number;
  /** Ticks de la meseta (muestras elevadas). Debe ser ≥ openAfter. */
  readonly episodeTicks: number;
  /** Ticks normales después de cada meseta. Debe ser ≥ resolveAfter. */
  readonly recoveryTicks: number;
  /** Ticks de rampa antes de la meseta (bajo el umbral). 0 = salto directo. */
  readonly rampTicks: number;
}

/** Valores opcionales: los que falten toman el valor predeterminado. */
export type AnomalySettingsInput = Partial<Omit<AnomalySettings, 'thresholds'>> & {
  readonly thresholds?: Partial<Record<AnomalyMetric, number>>;
};

/**
 * Completa la configuración con los valores predeterminados. Si no se indican, la meseta dura
 * openAfter + 1 ticks y la recuperación resolveAfter + 1: un tick de margen para que una muestra
 * perdida (por ejemplo, un envío fallido) no impida abrir ni resolver la alerta.
 * No valida: ver anomalySettingsIssues.
 */
export function buildAnomalySettings(input: AnomalySettingsInput = {}): AnomalySettings {
  const openAfter = input.openAfter ?? DEFAULT_OPEN_AFTER;
  const resolveAfter = input.resolveAfter ?? DEFAULT_RESOLVE_AFTER;
  return Object.freeze({
    rate: input.rate ?? DEFAULT_ANOMALY_RATE,
    thresholds: Object.freeze({ ...DEFAULT_ANOMALY_THRESHOLDS, ...input.thresholds }),
    openAfter,
    resolveAfter,
    episodeTicks: input.episodeTicks ?? openAfter + 1,
    recoveryTicks: input.recoveryTicks ?? resolveAfter + 1,
    rampTicks: input.rampTicks ?? 0,
  });
}

export const DEFAULT_ANOMALY_SETTINGS: AnomalySettings = buildAnomalySettings();

/** Duración de un ciclo: rampa + meseta + recuperación. */
export function cycleTicks(settings: AnomalySettings): number {
  return settings.rampTicks + settings.episodeTicks + settings.recoveryTicks;
}

/** Tasa máxima alcanzable con esta duración de episodios: un episodio en cada ciclo. */
export function maxAnomalyRate(settings: AnomalySettings): number {
  return settings.episodeTicks / cycleTicks(settings);
}

/** Probabilidad de que un ciclo contenga un episodio: p = r × B / episodeTicks (como máximo 1). */
export function episodeStartProbability(settings: AnomalySettings): number {
  return Math.min(1, (settings.rate * cycleTicks(settings)) / settings.episodeTicks);
}

/** Máximo valor normal que puede generar algún perfil para la métrica (techo de operación normal). */
export function normalCeiling(metric: AnomalyMetric): number {
  return Math.max(...Object.values(DEVICE_PROFILES).map((profile) => profile[metric].max));
}

const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * Problemas de la configuración. Además de los límites de cada campo, comprueba que la
 * configuración permita generar episodios válidos:
 * - umbral > techo de los perfiles: si no, la operación normal podría alcanzar el umbral y los
 *   períodos normales no garantizarían la resolución de la alerta;
 * - umbral ≤ 100 − ELEVATED_MARGIN: si no, no hay valores elevados posibles;
 * - episodeTicks ≥ openAfter y recoveryTicks ≥ resolveAfter;
 * - rate ≤ tasa máxima alcanzable con esa duración de episodios.
 * Una configuración incompatible es un error (el Daemon no inicia); nunca se corrige en silencio.
 */
export function anomalySettingsIssues(settings: AnomalySettings): string[] {
  const issues: string[] = [];
  const { rate, thresholds, openAfter, resolveAfter, episodeTicks, recoveryTicks, rampTicks } = settings;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    issues.push(`rate: debe ser un número entre 0 y 1; se recibió ${String(rate)}`);
  }
  for (const metric of ANOMALY_METRICS) {
    const value = thresholds[metric];
    const ceiling = normalCeiling(metric);
    const label = `thresholds.${metric}`;
    if (!isTenthsValue(value, 0, 100)) {
      issues.push(`${label}: debe ser un número entre 0 y 100 con un decimal como máximo; se recibió ${String(value)}`);
    } else if (value <= ceiling) {
      issues.push(
        `${label}: ${value} no es compatible con los perfiles: la operación normal de ${METRIC_LABELS[metric]} llega hasta ${ceiling} %, ` +
          `por lo que los períodos normales podrían alcanzar el umbral; debe ser mayor que ${ceiling}`,
      );
    } else if (value > 100 - ELEVATED_MARGIN) {
      issues.push(`${label}: ${value} no deja valores elevados posibles: debe ser como máximo ${100 - ELEVATED_MARGIN}`);
    }
  }
  const { samples } = ANOMALY_LIMITS;
  if (!isIntIn(openAfter, samples.min, samples.max)) {
    issues.push(`openAfter: debe ser un entero entre ${samples.min} y ${samples.max}; se recibió ${String(openAfter)}`);
  }
  if (!isIntIn(resolveAfter, samples.min, samples.max)) {
    issues.push(`resolveAfter: debe ser un entero entre ${samples.min} y ${samples.max}; se recibió ${String(resolveAfter)}`);
  }
  if (!isIntIn(episodeTicks, 1, ANOMALY_LIMITS.episodeTicks.max)) {
    issues.push(`episodeTicks: debe ser un entero entre 1 y ${ANOMALY_LIMITS.episodeTicks.max}; se recibió ${String(episodeTicks)}`);
  } else if (isIntIn(openAfter, samples.min, samples.max) && episodeTicks < openAfter) {
    issues.push(
      `episodeTicks: ${episodeTicks} ticks elevados no alcanzan para abrir una alerta, que requiere ${openAfter} muestras consecutivas (openAfter); debe ser ≥ ${openAfter}`,
    );
  }
  if (!isIntIn(recoveryTicks, 1, ANOMALY_LIMITS.recoveryTicks.max)) {
    issues.push(`recoveryTicks: debe ser un entero entre 1 y ${ANOMALY_LIMITS.recoveryTicks.max}; se recibió ${String(recoveryTicks)}`);
  } else if (isIntIn(resolveAfter, samples.min, samples.max) && recoveryTicks < resolveAfter) {
    issues.push(
      `recoveryTicks: ${recoveryTicks} ticks normales no alcanzan para resolver una alerta, que requiere ${resolveAfter} muestras consecutivas (resolveAfter); debe ser ≥ ${resolveAfter}`,
    );
  }
  if (!isIntIn(rampTicks, ANOMALY_LIMITS.rampTicks.min, ANOMALY_LIMITS.rampTicks.max)) {
    issues.push(`rampTicks: debe ser un entero entre ${ANOMALY_LIMITS.rampTicks.min} y ${ANOMALY_LIMITS.rampTicks.max}; se recibió ${String(rampTicks)}`);
  }
  if (issues.length === 0 && rate > maxAnomalyRate(settings) + 1e-12) {
    issues.push(
      `rate: ${rate} no es alcanzable: con episodios de ${episodeTicks} ticks en ciclos de ${cycleTicks(settings)} ` +
        `(rampa ${rampTicks} + meseta ${episodeTicks} + recuperación ${recoveryTicks}) la tasa máxima es ${formatRate(maxAnomalyRate(settings))}`,
    );
  }
  return issues;
}

/** Episodio automático planificado de un par (dispositivo, métrica). */
export interface AnomalyEpisode {
  readonly device: string;
  readonly metric: AnomalyMetric;
  /** Primer tick del episodio (comienzo de la rampa, o de la meseta si no hay rampa). */
  readonly startTick: number;
  /** Primer tick de la meseta (muestras elevadas). */
  readonly elevatedFrom: number;
  /** Último tick de la meseta; desde endTick + 1 comienza la recuperación. */
  readonly endTick: number;
  readonly threshold: number;
}

/** Desfase del par, de 0 a B − 1: el ciclo k comienza en el tick k × B − desfase + 1. */
function phaseOf(seed: number, device: string, metric: AnomalyMetric, cycle: number): number {
  return Math.floor(createTickRandom(seed, `${device}/anomaly/${metric}/phase`, 1)() * cycle);
}

function episodeInCycle(settings: AnomalySettings, seed: number, device: string, metric: AnomalyMetric, k: number, phase: number): AnomalyEpisode | null {
  const cycle = cycleTicks(settings);
  const startTick = k * cycle - phase + 1;
  // El ciclo parcial anterior al tick 1 nunca tiene episodio: un episodio truncado no tendría las
  // muestras necesarias para abrir la alerta.
  if (startTick < 1) return null;
  const u = createTickRandom(seed, `${device}/anomaly/${metric}/block`, k + 1)();
  if (u >= episodeStartProbability(settings)) return null;
  const elevatedFrom = startTick + settings.rampTicks;
  return Object.freeze({
    device,
    metric,
    startTick,
    elevatedFrom,
    endTick: elevatedFrom + settings.episodeTicks - 1,
    threshold: settings.thresholds[metric],
  });
}

/**
 * Episodio planificado que cubre el tick (rampa o meseta), o null. Sin estado: depende solo de la
 * configuración, la semilla, el dispositivo, la métrica y el tick. Con rate = 0 siempre es null.
 */
export function anomalyEpisodeAt(
  settings: AnomalySettings | undefined,
  seed: number,
  device: string,
  metric: AnomalyMetric,
  tick: number,
): AnomalyEpisode | null {
  if (settings === undefined || settings.rate <= 0) return null;
  const cycle = cycleTicks(settings);
  const phase = phaseOf(seed, device, metric, cycle);
  const k = Math.floor((tick - 1 + phase) / cycle);
  const episode = episodeInCycle(settings, seed, device, metric, k, phase);
  return episode !== null && tick >= episode.startTick && tick <= episode.endTick ? episode : null;
}

/** Episodios planificados del par que comienzan entre fromTick y toTick (ambos incluidos), en orden. */
export function anomalyEpisodesBetween(
  settings: AnomalySettings | undefined,
  seed: number,
  device: string,
  metric: AnomalyMetric,
  fromTick: number,
  toTick: number,
): AnomalyEpisode[] {
  if (settings === undefined || settings.rate <= 0 || toTick < fromTick) return [];
  const cycle = cycleTicks(settings);
  const phase = phaseOf(seed, device, metric, cycle);
  const episodes: AnomalyEpisode[] = [];
  for (let k = Math.floor((fromTick - 1 + phase) / cycle); k * cycle - phase + 1 <= toTick; k++) {
    const episode = episodeInCycle(settings, seed, device, metric, k, phase);
    if (episode !== null && episode.startTick >= fromTick) episodes.push(episode);
  }
  return episodes;
}

/**
 * Valor de la métrica en un tick del episodio, con un decimal:
 * - rampa (tick i de rampTicks): techo + ⌊(umbral − techo) × i / (rampTicks + 1)⌋ en décimas,
 *   donde techo = normalCeiling(métrica). Sube hacia el umbral y siempre queda por debajo.
 * - meseta: uniforme en [umbral + ELEVATED_MARGIN, 100], con la fuente propia del tick.
 */
export function anomalyValueAt(settings: AnomalySettings, seed: number, episode: AnomalyEpisode, tick: number): number {
  if (tick < episode.startTick || tick > episode.endTick) {
    throw new RangeError(`El tick ${tick} está fuera del episodio ${episode.startTick}–${episode.endTick}`);
  }
  const threshold = Math.round(episode.threshold * 10);
  if (tick < episode.elevatedFrom) {
    const ceiling = normalCeiling(episode.metric) * 10;
    const step = tick - episode.startTick + 1;
    return (ceiling + Math.floor(((threshold - ceiling) * step) / (settings.rampTicks + 1))) / 10;
  }
  const low = threshold + ELEVATED_MARGIN * 10;
  const u = createTickRandom(seed, `${episode.device}/anomaly/${episode.metric}`, tick)();
  return (low + Math.floor(u * (1000 - low + 1))) / 10;
}

/** true si el tick pertenece a la meseta del episodio (muestra elevada planificada). */
export function isElevatedTick(episode: AnomalyEpisode, tick: number): boolean {
  return tick >= episode.elevatedFrom && tick <= episode.endTick;
}

export function formatRate(rate: number): string {
  return `${Number((rate * 100).toFixed(2))} %`;
}

/** Resumen de la configuración efectiva para el log de inicio. */
export function describeAnomalySettings(settings: AnomalySettings): string {
  if (settings.rate <= 0) return 'desactivadas (tasa 0)';
  const { thresholds: t } = settings;
  return [
    `tasa ${settings.rate} (${formatRate(settings.rate)} del tiempo de cada dispositivo y métrica)`,
    `umbrales CPU ${t.cpu} / RAM ${t.memory} / Disco ${t.disk} %`,
    `episodio: ${settings.rampTicks > 0 ? `rampa de ${settings.rampTicks} ticks + ` : 'salto + '}${settings.episodeTicks} ticks elevados`,
    `recuperación ${settings.recoveryTicks} ticks`,
    `ciclo ${cycleTicks(settings)} ticks`,
    `probabilidad de episodio por ciclo ${Number(episodeStartProbability(settings).toFixed(4))}`,
    `tasa máxima ${formatRate(maxAnomalyRate(settings))}`,
    `referencia de alertas: abrir tras ${settings.openAfter}, resolver tras ${settings.resolveAfter} muestras`,
  ].join(' · ');
}

/** Texto breve de un episodio: "CPU en los ticks 12–17 (≥ 86 %)", con la rampa si la hay. */
export function describeEpisode(episode: AnomalyEpisode): string {
  const ramp = episode.elevatedFrom > episode.startTick ? `rampa ${episode.startTick}–${episode.elevatedFrom - 1}, ` : '';
  return `${METRIC_LABELS[episode.metric]} en los ticks ${ramp}${episode.elevatedFrom}–${episode.endTick} (≥ ${episode.threshold + ELEVATED_MARGIN} %)`;
}
