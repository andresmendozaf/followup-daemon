import { DAEMON_ID_PATTERN } from '../config/index.js';
import type { DeviceType, SimulatedDevice } from '../types/device.js';

export const DEVICE_COUNT = 10;
export const COMPUTER_COUNT = 2;
export const IP_CAMERA_COUNT = 8;
export const MAX_DEVICE_ID_LENGTH = 64;
// El sufijo más largo es '-cam-08' (7 caracteres).
export const MAX_PREFIX_LENGTH = MAX_DEVICE_ID_LENGTH - 7;

export class DeviceRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceRegistryError';
  }
}

const DEVICE_SPECS: ReadonlyArray<{ readonly suffix: string; readonly deviceType: DeviceType }> = [
  { suffix: '-pc-01', deviceType: 'computer' },
  { suffix: '-pc-02', deviceType: 'computer' },
  { suffix: '-cam-01', deviceType: 'ip-camera' },
  { suffix: '-cam-02', deviceType: 'ip-camera' },
  { suffix: '-cam-03', deviceType: 'ip-camera' },
  { suffix: '-cam-04', deviceType: 'ip-camera' },
  { suffix: '-cam-05', deviceType: 'ip-camera' },
  { suffix: '-cam-06', deviceType: 'ip-camera' },
  { suffix: '-cam-07', deviceType: 'ip-camera' },
  { suffix: '-cam-08', deviceType: 'ip-camera' },
];

/**
 * Crea los diez dispositivos simulados derivando sus daemonId desde el prefijo indicado.
 * El prefijo debe cumplir el patrón de daemonId de la API y tener como máximo
 * MAX_PREFIX_LENGTH caracteres para que los identificadores derivados no superen los 64.
 * Todos los dispositivos inician conectados.
 */
export function createDeviceRegistry(prefix: string): SimulatedDevice[] {
  if (!DAEMON_ID_PATTERN.test(prefix)) {
    throw new DeviceRegistryError(
      `El prefijo ${JSON.stringify(prefix)} no cumple el patrón de daemonId` +
        ' (letras sin tilde, dígitos, ".", "_" o "-", entre 1 y 64 caracteres)',
    );
  }
  if (prefix.length > MAX_PREFIX_LENGTH) {
    throw new DeviceRegistryError(
      `El prefijo tiene ${prefix.length} caracteres; el máximo es ${MAX_PREFIX_LENGTH}` +
        ` para que los identificadores derivados no superen los ${MAX_DEVICE_ID_LENGTH} caracteres`,
    );
  }

  const devices: SimulatedDevice[] = DEVICE_SPECS.map(({ suffix, deviceType }) => ({
    deviceId: `${prefix}${suffix}`,
    deviceType,
    connected: true,
  }));

  // Verificación defensiva: los sufijos son únicos por construcción, pero se confirma explícitamente.
  const ids = new Set(devices.map((d) => d.deviceId));
  if (ids.size !== devices.length) {
    throw new DeviceRegistryError('Se generaron identificadores de dispositivo duplicados');
  }

  return devices;
}
