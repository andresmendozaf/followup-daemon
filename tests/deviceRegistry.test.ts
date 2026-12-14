import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { DAEMON_ID_PATTERN } from '../src/config/index.js';
import {
  COMPUTER_COUNT,
  createDeviceRegistry,
  DEVICE_COUNT,
  DeviceRegistryError,
  IP_CAMERA_COUNT,
  MAX_DEVICE_ID_LENGTH,
  MAX_PREFIX_LENGTH,
} from '../src/monitors/deviceRegistry.js';

const PREFIX = 'followup-local';

describe('createDeviceRegistry', () => {
  test('crea exactamente 10 dispositivos', () => {
    const devices = createDeviceRegistry(PREFIX);
    assert.equal(devices.length, DEVICE_COUNT);
    assert.equal(devices.length, 10);
  });

  test('incluye exactamente 2 computadores y 8 cámaras IP', () => {
    const devices = createDeviceRegistry(PREFIX);
    const computers = devices.filter((d) => d.deviceType === 'computer');
    const cameras = devices.filter((d) => d.deviceType === 'ip-camera');
    assert.equal(computers.length, COMPUTER_COUNT);
    assert.equal(cameras.length, IP_CAMERA_COUNT);
    assert.equal(computers.length, 2);
    assert.equal(cameras.length, 8);
  });

  test('todos los identificadores cumplen el patrón de daemonId de la API', () => {
    const devices = createDeviceRegistry(PREFIX);
    for (const device of devices) {
      assert.match(device.deviceId, DAEMON_ID_PATTERN, `ID inválido: ${device.deviceId}`);
    }
  });

  test('todos los identificadores tienen 64 caracteres o menos', () => {
    const devices = createDeviceRegistry(PREFIX);
    for (const device of devices) {
      assert.ok(
        device.deviceId.length <= MAX_DEVICE_ID_LENGTH,
        `ID demasiado largo (${device.deviceId.length} chars): ${device.deviceId}`,
      );
    }
  });

  test('todos los identificadores comienzan con el prefijo', () => {
    const devices = createDeviceRegistry(PREFIX);
    for (const device of devices) {
      assert.ok(
        device.deviceId.startsWith(PREFIX),
        `ID no comienza con el prefijo: ${device.deviceId}`,
      );
    }
  });

  test('todos los identificadores son únicos', () => {
    const devices = createDeviceRegistry(PREFIX);
    const ids = devices.map((d) => d.deviceId);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length);
  });

  test('todos los dispositivos inician conectados', () => {
    const devices = createDeviceRegistry(PREFIX);
    for (const device of devices) {
      assert.equal(device.connected, true, `Dispositivo desconectado al inicio: ${device.deviceId}`);
    }
  });

  test('los IDs generados son los esperados para el prefijo estándar', () => {
    const devices = createDeviceRegistry(PREFIX);
    const ids = devices.map((d) => d.deviceId);
    assert.deepEqual(ids, [
      'followup-local-pc-01',
      'followup-local-pc-02',
      'followup-local-cam-01',
      'followup-local-cam-02',
      'followup-local-cam-03',
      'followup-local-cam-04',
      'followup-local-cam-05',
      'followup-local-cam-06',
      'followup-local-cam-07',
      'followup-local-cam-08',
    ]);
  });

  test('prefijo de exactamente 57 caracteres produce IDs válidos (límite exacto)', () => {
    const longPrefix = 'a'.repeat(MAX_PREFIX_LENGTH);
    assert.equal(longPrefix.length, 57);
    const devices = createDeviceRegistry(longPrefix);
    // '-cam-08' es el sufijo de 7 chars: 57 + 7 = 64 exactos
    const longestId = devices.reduce((max, d) => (d.deviceId.length > max.length ? d.deviceId : max), '');
    assert.equal(longestId.length, MAX_DEVICE_ID_LENGTH);
    for (const device of devices) {
      assert.match(device.deviceId, DAEMON_ID_PATTERN);
      assert.ok(device.deviceId.length <= MAX_DEVICE_ID_LENGTH);
    }
  });

  test('rechaza prefijo de 58 caracteres (produciría IDs de 65 chars)', () => {
    const tooLong = 'a'.repeat(MAX_PREFIX_LENGTH + 1);
    assert.equal(tooLong.length, 58);
    assert.throws(() => createDeviceRegistry(tooLong), DeviceRegistryError);
  });

  test('rechaza prefijo vacío', () => {
    assert.throws(() => createDeviceRegistry(''), DeviceRegistryError);
  });

  test('rechaza prefijos con caracteres inválidos', () => {
    for (const invalid of ['con espacio', 'prefijó', 'pre/fijo', 'pre@fijo']) {
      assert.throws(
        () => createDeviceRegistry(invalid),
        DeviceRegistryError,
        `debería rechazar: ${invalid}`,
      );
    }
  });

  test('diferentes prefijos generan conjuntos de IDs sin colisiones entre sí', () => {
    const devicesA = createDeviceRegistry('site-a');
    const devicesB = createDeviceRegistry('site-b');
    const idsA = new Set(devicesA.map((d) => d.deviceId));
    for (const device of devicesB) {
      assert.ok(!idsA.has(device.deviceId), `Colisión entre prefijos distintos: ${device.deviceId}`);
    }
  });

  test('los computadores aparecen antes que las cámaras en el registro', () => {
    const devices = createDeviceRegistry(PREFIX);
    const firstCamera = devices.findIndex((d) => d.deviceType === 'ip-camera');
    // lastIndexOf sobre los tipos (ES2015) en lugar de findLastIndex, que exige la librería ES2023.
    const lastComputer = devices.map((d) => d.deviceType).lastIndexOf('computer');
    assert.ok(lastComputer < firstCamera, 'Los computadores deben preceder a todas las cámaras');
  });
});
