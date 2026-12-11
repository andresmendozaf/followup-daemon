import type { DeviceType } from '../types/device.js';

/** Rango de una métrica en porcentaje, con extremos enteros e incluidos. */
export interface MetricRange {
  readonly min: number;
  readonly max: number;
}

/** Rangos de operación normal de un tipo de dispositivo. */
export interface DeviceProfile {
  readonly cpu: MetricRange;
  readonly memory: MetricRange;
  readonly disk: MetricRange;
}

/**
 * Perfil uniforme de 0 a 100 en las tres métricas: el comportamiento original del simulador.
 * Lo usa generateDeviceMetrics() para mantener su contrato y sus vectores de referencia.
 */
export const UNIFORM_PROFILE: DeviceProfile = Object.freeze({
  cpu: Object.freeze({ min: 0, max: 100 }),
  memory: Object.freeze({ min: 0, max: 100 }),
  disk: Object.freeze({ min: 0, max: 100 }),
});

/**
 * Perfiles de operación normal por tipo de dispositivo.
 *
 * Todos los máximos quedan por debajo de los umbrales predeterminados de alerta de followup-api
 * (CPU 85, RAM 85, disco 90), con al menos 5 puntos de margen: en operación normal ninguna
 * muestra debería contar como "elevada". Los valores elevados provienen solo de la carga forzada
 * (SCENARIO_HIGH_*), de las tendencias programadas o de los episodios de anomalías automáticas
 * (src/monitors/anomalies.ts), que exigen umbrales mayores que estos máximos.
 *
 * - computer: carga variable de usuario y aplicaciones; rangos amplios.
 * - ip-camera: codificación de video en hardware con carga estable y baja (CPU y RAM acotadas);
 *   el disco es mayor porque guarda grabaciones.
 */
export const DEVICE_PROFILES: Readonly<Record<DeviceType, DeviceProfile>> = Object.freeze({
  computer: Object.freeze({
    cpu: Object.freeze({ min: 15, max: 75 }),
    memory: Object.freeze({ min: 30, max: 80 }),
    disk: Object.freeze({ min: 25, max: 75 }),
  }),
  'ip-camera': Object.freeze({
    cpu: Object.freeze({ min: 10, max: 40 }),
    memory: Object.freeze({ min: 20, max: 45 }),
    disk: Object.freeze({ min: 40, max: 80 }),
  }),
});

/** Perfil de operación normal de un tipo de dispositivo. */
export function profileFor(deviceType: DeviceType): DeviceProfile {
  return DEVICE_PROFILES[deviceType];
}
