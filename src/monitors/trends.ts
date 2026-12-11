import { createTickRandom } from '../utils/seededRandom.js';

/** Métricas que admiten tendencias, con los mismos nombres que los umbrales de la API. */
export const TREND_METRICS = ['cpu', 'memory', 'disk'] as const;
export type TrendMetric = (typeof TREND_METRICS)[number];

/** Ruido máximo admitido, en puntos porcentuales (±). */
export const MAX_TREND_NOISE = 20;

/**
 * Tendencia de una métrica de un dispositivo entre dos ticks (ambos incluidos).
 * Los valores son porcentajes de 0 a 100 con un decimal como máximo.
 */
export interface Trend {
  readonly device: string;
  readonly metric: TrendMetric;
  readonly fromTick: number;
  readonly toTick: number;
  readonly fromValue: number;
  readonly toValue: number;
  /** Amplitud del ruido en puntos porcentuales: el valor varía en ±noise. 0 = sin ruido. */
  readonly noise: number;
}

const toTenths = (value: number): number => Math.round(value * 10);

/** true si el número es un porcentaje entre `min` y `max` con un decimal como máximo. */
export function isTenthsValue(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max &&
    Math.abs(value * 10 - toTenths(value)) < 1e-9
  );
}

/** true si el tick está dentro de la ventana de la tendencia (extremos incluidos). */
export function trendCovers(trend: Trend, tick: number): boolean {
  return tick >= trend.fromTick && tick <= trend.toTick;
}

/**
 * Valor base (sin ruido) de la tendencia en el tick, en décimas de punto porcentual.
 *
 * Interpolación lineal en décimas enteras:
 *   base(t) = from + redondeo((to − from) × (t − fromTick) / (toTick − fromTick))
 * - En fromTick vale exactamente fromValue y en toTick exactamente toValue.
 * - Ventana de un solo tick (fromTick = toTick): vale fromValue (la validación exige fromValue = toValue).
 * - fromValue = toValue: valor sostenido durante toda la ventana.
 * El redondeo es a la décima más cercana (Math.round: las mitades hacia +∞).
 */
export function trendBaseTenths(trend: Trend, tick: number): number {
  if (!trendCovers(trend, tick)) {
    throw new RangeError(`El tick ${tick} está fuera de la tendencia ${trend.fromTick}–${trend.toTick}`);
  }
  const from = toTenths(trend.fromValue);
  const to = toTenths(trend.toValue);
  const span = trend.toTick - trend.fromTick;
  if (span === 0) return from;
  return from + Math.round(((to - from) * (tick - trend.fromTick)) / span);
}

/**
 * Fuente del ruido de una tendencia: propia de (semilla, dispositivo, métrica, tick).
 * Es independiente de la fuente principal del dispositivo, por lo que activar o cambiar el ruido
 * no altera ninguna otra métrica ni ningún otro dispositivo. El "/" no es válido en un daemonId,
 * así que esta clave nunca coincide con la de un dispositivo real.
 */
export function trendNoiseSource(seed: number, deviceId: string, metric: TrendMetric, tick: number) {
  return createTickRandom(seed, `${deviceId}/trend/${metric}`, tick);
}

/**
 * Valor de la tendencia en el tick: base + ruido, acotado a 0–100 y con un decimal.
 *   ruido(t) = redondeo((2u − 1) × noise × 10) décimas, con u de trendNoiseSource → uniforme en ±noise.
 * Sin ruido (noise = 0) el resultado es exactamente la base.
 */
export function trendValueAt(trend: Trend, tick: number, seed: number): number {
  const base = trendBaseTenths(trend, tick);
  let tenths = base;
  if (trend.noise > 0) {
    const u = trendNoiseSource(seed, trend.device, trend.metric, tick)();
    tenths += Math.round((2 * u - 1) * toTenths(trend.noise));
  }
  return Math.min(1000, Math.max(0, tenths)) / 10;
}

/** Texto breve de una tendencia para los logs: "CPU 2–6: 40 → 80 (ruido ±1.5)". */
export function describeTrend(trend: Trend): string {
  const label = METRIC_LABELS[trend.metric];
  const ticks = trend.fromTick === trend.toTick ? `${trend.fromTick}` : `${trend.fromTick}–${trend.toTick}`;
  const values = trend.fromValue === trend.toValue ? `${trend.fromValue} % sostenido` : `${trend.fromValue} → ${trend.toValue} %`;
  const noise = trend.noise > 0 ? ` (ruido ±${trend.noise})` : '';
  return `${label} en los ticks ${ticks}: ${values}${noise}`;
}

export const METRIC_LABELS: Readonly<Record<TrendMetric, string>> = Object.freeze({
  cpu: 'CPU',
  memory: 'RAM',
  disk: 'Disco',
});
