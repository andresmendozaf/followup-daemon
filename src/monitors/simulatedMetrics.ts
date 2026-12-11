import type { SystemMetrics } from '../types/metrics.js';
import type { RandomSource } from '../utils/seededRandom.js';
import { UNIFORM_PROFILE, type DeviceProfile, type MetricRange } from './deviceProfiles.js';

/** Rango de la alta carga forzada: siempre ≥ 85 %, igual para todos los perfiles. */
export const HIGH_LOAD_RANGE: MetricRange = Object.freeze({ min: 85, max: 100 });

// Porcentaje dentro del rango (extremos incluidos), redondeado a un decimal.
// El ancho en décimas, (max − min) × 10, es un entero exacto y se multiplica una sola vez:
// con 0–100 la operación es idéntica bit a bit a la original, Math.round(random() * 1000) / 10,
// y con 85–100 a la de alta carga, Math.round(850 + random() * 150) / 10.
function percentIn(range: MetricRange, random: RandomSource): number {
  const tenths = (range.max - range.min) * 10;
  return Math.round(range.min * 10 + random() * tenths) / 10;
}

/**
 * Genera métricas según el perfil de un dispositivo, con escenarios opcionales de alta carga.
 * Cuando highCpu o highRam son true, esa métrica se fuerza a 85–100 % sin importar el perfil;
 * las demás siguen el perfil.
 *
 * `random` permite usar una fuente con semilla (reproducible); por defecto es Math.random.
 * Orden de consumo fijo, parte del contrato de reproducibilidad: CPU, RAM y disco,
 * exactamente un valor por métrica, haya o no carga forzada. Así, activar un escenario
 * en una métrica no desplaza los valores de las otras.
 *
 * El timestamp siempre es la hora real de la muestra; no forma parte de lo reproducible.
 */
export function generateProfiledMetrics(
  profile: DeviceProfile,
  highCpu: boolean,
  highRam: boolean,
  random: RandomSource = Math.random,
): SystemMetrics {
  return generatePlannedMetrics(
    profile,
    { cpu: highCpu ? HIGH : PROFILE, memory: highRam ? HIGH : PROFILE, disk: PROFILE },
    random,
  );
}

/**
 * Origen del valor de una métrica en una muestra:
 * - profile: aleatorio dentro del rango del perfil.
 * - high: alta carga forzada (85–100 %).
 * - fixed: valor ya calculado (por ejemplo, una tendencia).
 */
export type MetricSource =
  | { readonly kind: 'profile' }
  | { readonly kind: 'high' }
  | { readonly kind: 'fixed'; readonly value: number };

export interface MetricsPlan {
  readonly cpu: MetricSource;
  readonly memory: MetricSource;
  readonly disk: MetricSource;
}

const PROFILE: MetricSource = Object.freeze({ kind: 'profile' });
const HIGH: MetricSource = Object.freeze({ kind: 'high' });

function valueFor(source: MetricSource, range: MetricRange, random: RandomSource): number {
  // Se consume el valor aleatorio en todos los casos, también con 'fixed', para que el origen
  // de una métrica nunca desplace los valores de las demás.
  const value = percentIn(source.kind === 'high' ? HIGH_LOAD_RANGE : range, random);
  return source.kind === 'fixed' ? source.value : value;
}

/**
 * Genera métricas según un plan por métrica. Mantiene el contrato de reproducibilidad:
 * exactamente un valor aleatorio por métrica, en el orden CPU, RAM y disco, sea cual sea el origen.
 */
export function generatePlannedMetrics(
  profile: DeviceProfile,
  plan: MetricsPlan,
  random: RandomSource = Math.random,
): SystemMetrics {
  const cpuUsagePercent = valueFor(plan.cpu, profile.cpu, random);
  const memoryUsagePercent = valueFor(plan.memory, profile.memory, random);
  const diskUsagePercent = valueFor(plan.disk, profile.disk, random);
  return {
    cpuUsagePercent,
    memoryUsagePercent,
    diskUsagePercent,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Genera métricas uniformes de 0 a 100 (sin perfil), con escenarios opcionales de alta carga.
 * Mantiene el comportamiento y los vectores de referencia de EA3-D1.
 */
export function generateDeviceMetrics(
  highCpu: boolean,
  highRam: boolean,
  random: RandomSource = Math.random,
): SystemMetrics {
  return generateProfiledMetrics(UNIFORM_PROFILE, highCpu, highRam, random);
}

/** Genera métricas totalmente aleatorias. Mantiene el comportamiento original. */
export function generateSimulatedMetrics(): SystemMetrics {
  return generateDeviceMetrics(false, false);
}
