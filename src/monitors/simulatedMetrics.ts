import type { SystemMetrics } from '../types/metrics.js';

// Porcentaje aleatorio entre 0 y 100, redondeado a un decimal.
function randomPercent(): number {
  return Math.round(Math.random() * 1000) / 10;
}

export function generateSimulatedMetrics(): SystemMetrics {
  return {
    cpuUsagePercent: randomPercent(),
    memoryUsagePercent: randomPercent(),
    diskUsagePercent: randomPercent(),
    timestamp: new Date().toISOString(),
  };
}
