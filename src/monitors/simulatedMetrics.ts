import type { SystemMetrics } from '../types/metrics.js';

// Porcentaje aleatorio entre 0 y 100, redondeado a un decimal.
function randomPercent(): number {
  return Math.round(Math.random() * 1000) / 10;
}

// Porcentaje elevado entre 85.0 y 100.0, redondeado a un decimal.
function highPercent(): number {
  return Math.round(850 + Math.random() * 150) / 10;
}

/**
 * Genera métricas con escenarios opcionales de alta carga.
 * Cuando highCpu o highRam son true, el valor correspondiente se fuerza a ≥ 85%.
 * El disco siempre es aleatorio. Compatible con generateSimulatedMetrics().
 */
export function generateDeviceMetrics(highCpu: boolean, highRam: boolean): SystemMetrics {
  return {
    cpuUsagePercent: highCpu ? highPercent() : randomPercent(),
    memoryUsagePercent: highRam ? highPercent() : randomPercent(),
    diskUsagePercent: randomPercent(),
    timestamp: new Date().toISOString(),
  };
}

/** Genera métricas totalmente aleatorias. Mantiene el comportamiento original. */
export function generateSimulatedMetrics(): SystemMetrics {
  return generateDeviceMetrics(false, false);
}
