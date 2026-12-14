import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { DEVICE_PROFILES, profileFor, UNIFORM_PROFILE, type DeviceProfile } from '../src/monitors/deviceProfiles.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { generateDeviceMetrics, generateProfiledMetrics, HIGH_LOAD_RANGE } from '../src/monitors/simulatedMetrics.js';
import type { DeviceType, SimulatedDevice } from '../src/types/device.js';
import type { SystemMetrics } from '../src/types/metrics.js';
import { createSeededRandom, createTickRandom } from '../src/utils/seededRandom.js';

/**
 * Umbrales predeterminados de alerta de followup-api (ALERT_CPU_THRESHOLD, ALERT_MEMORY_THRESHOLD,
 * ALERT_DISK_THRESHOLD en su .env.example). Una métrica es "elevada" si es ≥ a su umbral.
 * Son una referencia local: estas pruebas no ejecutan el motor de alertas de la API.
 */
const API_DEFAULT_THRESHOLDS = { cpu: 85, memory: 85, disk: 90 } as const;

const SEED = 12345;
const TICKS = 50;
const DEVICES = createDeviceRegistry('perfil');
const METRICS = ['cpu', 'memory', 'disk'] as const;
const FIELD = { cpu: 'cpuUsagePercent', memory: 'memoryUsagePercent', disk: 'diskUsagePercent' } as const;

type Values = [number, number, number];

function valuesOf(m: SystemMetrics): Values {
  return [m.cpuUsagePercent, m.memoryUsagePercent, m.diskUsagePercent];
}

// Igual que la tarea del Daemon: perfil del tipo y fuente de (semilla, dispositivo, tick).
function sample(device: SimulatedDevice, tick: number, seed = SEED, highCpu = false, highRam = false): SystemMetrics {
  return generateProfiledMetrics(profileFor(device.deviceType), highCpu, highRam, createTickRandom(seed, device.deviceId, tick));
}

// Simulación normal (sin escenarios) de los dispositivos indicados durante TICKS ticks.
function simulate(devices: readonly SimulatedDevice[], skip: (id: string, tick: number) => boolean = () => false) {
  const result = new Map<string, Array<Values | null>>(devices.map((d) => [d.deviceId, []]));
  for (let tick = 1; tick <= TICKS; tick++) {
    for (const device of devices) {
      result.get(device.deviceId)!.push(skip(device.deviceId, tick) ? null : valuesOf(sample(device, tick)));
    }
  }
  return result;
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

// Fuente que devuelve los valores indicados en orden y falla si se le piden más.
function sequence(...values: number[]): () => number {
  let index = 0;
  return () => {
    assert.ok(index < values.length, 'se consumieron más valores aleatorios de los esperados');
    return values[index++]!;
  };
}

describe('perfiles por tipo de dispositivo', () => {
  test('perfiles definitivos de computador y cámara IP', () => {
    assert.deepEqual(DEVICE_PROFILES.computer, {
      cpu: { min: 15, max: 75 },
      memory: { min: 30, max: 80 },
      disk: { min: 25, max: 75 },
    });
    assert.deepEqual(DEVICE_PROFILES['ip-camera'], {
      cpu: { min: 10, max: 40 },
      memory: { min: 20, max: 45 },
      disk: { min: 40, max: 80 },
    });
    assert.equal(profileFor('computer'), DEVICE_PROFILES.computer);
    assert.equal(profileFor('ip-camera'), DEVICE_PROFILES['ip-camera']);
    assert.ok(Object.isFrozen(DEVICE_PROFILES) && Object.isFrozen(DEVICE_PROFILES.computer.cpu));
  });

  test('cada rango es válido y su máximo queda bajo el umbral predeterminado de la API', () => {
    for (const [type, profile] of Object.entries(DEVICE_PROFILES) as Array<[DeviceType, DeviceProfile]>) {
      for (const metric of METRICS) {
        const { min, max } = profile[metric];
        assert.ok(Number.isInteger(min) && Number.isInteger(max), `${type}.${metric}: extremos enteros`);
        assert.ok(min >= 0 && min < max && max <= 100, `${type}.${metric}: rango inválido ${min}–${max}`);
        assert.ok(max < API_DEFAULT_THRESHOLDS[metric], `${type}.${metric}: ${max} alcanza el umbral`);
      }
    }
  });

  test('extremos de la fórmula: 0 → mínimo, 0,5 → punto medio, 0,9999 → máximo', () => {
    const pc = DEVICE_PROFILES.computer;
    const cam = DEVICE_PROFILES['ip-camera'];
    assert.deepEqual(valuesOf(generateProfiledMetrics(pc, false, false, sequence(0, 0, 0))), [15, 30, 25]);
    assert.deepEqual(valuesOf(generateProfiledMetrics(pc, false, false, sequence(0.5, 0.5, 0.5))), [45, 55, 50]);
    assert.deepEqual(valuesOf(generateProfiledMetrics(pc, false, false, sequence(0.9999, 0.9999, 0.9999))), [75, 80, 75]);
    assert.deepEqual(valuesOf(generateProfiledMetrics(cam, false, false, sequence(0, 0, 0))), [10, 20, 40]);
    assert.deepEqual(valuesOf(generateProfiledMetrics(cam, false, false, sequence(0.5, 0.5, 0.5))), [25, 32.5, 60]);
    assert.deepEqual(valuesOf(generateProfiledMetrics(cam, false, false, sequence(0.9999, 0.9999, 0.9999))), [40, 45, 80]);
  });

  test('vectores de referencia por tipo (semilla 12345): si cambian, las demos dejan de ser reproducibles', () => {
    const pc = DEVICE_PROFILES.computer;
    const cam = DEVICE_PROFILES['ip-camera'];
    const at = (profile: DeviceProfile, id: string, tick: number, high = false) =>
      valuesOf(generateProfiledMetrics(profile, high, high, createTickRandom(SEED, id, tick)));

    assert.deepEqual(at(pc, 'x-pc-01', 1), [15.8, 60.5, 46.7]);
    assert.deepEqual(at(pc, 'x-pc-01', 2), [73.1, 72, 59.5]);
    assert.deepEqual(at(cam, 'x-cam-07', 1), [23.1, 28.4, 69.8]);
    assert.deepEqual(at(cam, 'x-cam-07', 2), [35.6, 23.6, 41.9]);
    // Alta carga en CPU y RAM: el disco conserva el valor del perfil.
    assert.deepEqual(at(pc, 'x-pc-01', 1, true), [85.2, 94.1, 46.7]);
    assert.deepEqual(at(cam, 'x-cam-07', 1, true), [91.5, 90, 69.8]);
  });

  test('con la misma fuente, el perfil uniforme es idéntico a generateDeviceMetrics (EA3-D1)', () => {
    for (let tick = 1; tick <= 200; tick++) {
      for (const [highCpu, highRam] of [[false, false], [true, false], [false, true], [true, true]] as const) {
        const a = generateProfiledMetrics(UNIFORM_PROFILE, highCpu, highRam, createTickRandom(SEED, 'u', tick));
        const b = generateDeviceMetrics(highCpu, highRam, createTickRandom(SEED, 'u', tick));
        assert.deepEqual(valuesOf(a), valuesOf(b), `tick ${tick}`);
      }
    }
  });

  test('2000 muestras por tipo: todos los valores dentro del rango y con un decimal como máximo', () => {
    for (const [type, profile] of Object.entries(DEVICE_PROFILES) as Array<[DeviceType, DeviceProfile]>) {
      const random = createSeededRandom(SEED);
      for (let i = 0; i < 2000; i++) {
        const m = generateProfiledMetrics(profile, false, false, random);
        for (const metric of METRICS) {
          const value = m[FIELD[metric]];
          const { min, max } = profile[metric];
          assert.ok(value >= min && value <= max, `${type}.${metric}: ${value} fuera de ${min}–${max}`);
          assert.match(String(value), /^\d{1,3}(\.\d)?$/, `${type}.${metric}: ${value}`);
        }
      }
    }
  });

  test('los perfiles son distinguibles: PC con más CPU y RAM, cámara con más disco', () => {
    const run = simulate(DEVICES);
    const byType = (type: DeviceType, index: number) =>
      DEVICES.filter((d) => d.deviceType === type).flatMap((d) => run.get(d.deviceId)!.map((v) => v![index]!));

    const pcCpu = mean(byType('computer', 0));
    const camCpu = mean(byType('ip-camera', 0));
    const pcRam = mean(byType('computer', 1));
    const camRam = mean(byType('ip-camera', 1));
    const pcDisk = mean(byType('computer', 2));
    const camDisk = mean(byType('ip-camera', 2));

    // Medias teóricas: PC 45 / 55 / 50 y cámara 25 / 32,5 / 60.
    assert.ok(pcCpu - camCpu > 10, `CPU: PC ${pcCpu} vs cámara ${camCpu}`);
    assert.ok(pcRam - camRam > 10, `RAM: PC ${pcRam} vs cámara ${camRam}`);
    assert.ok(camDisk - pcDisk > 5, `Disco: cámara ${camDisk} vs PC ${pcDisk}`);
  });
});

describe('simulación normal de 50 ticks con semilla fija', () => {
  test('ninguna de las 1500 métricas de los 10 dispositivos alcanza los umbrales predeterminados de la API', () => {
    const run = simulate(DEVICES);
    let count = 0;
    for (const device of DEVICES) {
      const profile = profileFor(device.deviceType);
      const values = run.get(device.deviceId)!;
      assert.equal(values.length, TICKS);
      for (const [tickIndex, v] of values.entries()) {
        METRICS.forEach((metric, i) => {
          const value = v![i]!;
          count++;
          assert.ok(value < API_DEFAULT_THRESHOLDS[metric], `${device.deviceId} tick ${tickIndex + 1} ${metric}: ${value}`);
          assert.ok(value >= profile[metric].min && value <= profile[metric].max, `${device.deviceId} ${metric}: ${value}`);
        });
      }
    }
    assert.equal(count, DEVICES.length * TICKS * 3);
  });

  test('dos simulaciones con la misma semilla son idénticas; otra semilla produce valores distintos', () => {
    assert.deepEqual(simulate(DEVICES), simulate(DEVICES));
    const other = DEVICES.map((d) => valuesOf(sample(d, 1, SEED + 1)));
    const base = DEVICES.map((d) => valuesOf(sample(d, 1, SEED)));
    assert.notDeepEqual(other, base);
  });

  test('independencia: sin cam-07 (o en otro orden), los otros 9 dispositivos no cambian', () => {
    const cam07 = DEVICES.find((d) => d.deviceId.endsWith('-cam-07'))!.deviceId;
    const full = simulate(DEVICES);
    const without = simulate(DEVICES, (id) => id === cam07);
    const reversed = simulate([...DEVICES].reverse());
    for (const device of DEVICES) {
      assert.deepEqual(reversed.get(device.deviceId), full.get(device.deviceId));
      if (device.deviceId !== cam07) {
        assert.deepEqual(without.get(device.deviceId), full.get(device.deviceId));
      }
    }
  });
});

describe('alta carga forzada con perfiles', () => {
  test('CPU y RAM forzadas quedan en 85–100 % aunque el perfil sea bajo; el disco sigue el perfil', () => {
    for (const device of DEVICES) {
      const profile = profileFor(device.deviceType);
      for (let tick = 1; tick <= TICKS; tick++) {
        const both = sample(device, tick, SEED, true, true);
        assert.ok(both.cpuUsagePercent >= HIGH_LOAD_RANGE.min && both.cpuUsagePercent <= HIGH_LOAD_RANGE.max);
        assert.ok(both.memoryUsagePercent >= HIGH_LOAD_RANGE.min && both.memoryUsagePercent <= HIGH_LOAD_RANGE.max);
        assert.ok(both.diskUsagePercent >= profile.disk.min && both.diskUsagePercent <= profile.disk.max);

        const cpuOnly = sample(device, tick, SEED, true, false);
        assert.ok(cpuOnly.cpuUsagePercent >= 85);
        assert.ok(cpuOnly.memoryUsagePercent <= profile.memory.max, 'la RAM sigue el perfil');
      }
    }
  });

  test('forzar una métrica no desplaza los valores de las otras', () => {
    for (const device of DEVICES) {
      for (let tick = 1; tick <= 10; tick++) {
        const normal = sample(device, tick);
        const cpu = sample(device, tick, SEED, true, false);
        const ram = sample(device, tick, SEED, false, true);
        assert.equal(cpu.memoryUsagePercent, normal.memoryUsagePercent);
        assert.equal(cpu.diskUsagePercent, normal.diskUsagePercent);
        assert.equal(ram.cpuUsagePercent, normal.cpuUsagePercent);
        assert.equal(ram.diskUsagePercent, normal.diskUsagePercent);
      }
    }
  });

  test('consume exactamente un valor aleatorio por métrica con cualquier perfil', () => {
    for (const profile of [UNIFORM_PROFILE, DEVICE_PROFILES.computer, DEVICE_PROFILES['ip-camera']]) {
      for (const [highCpu, highRam] of [[false, false], [true, true]] as const) {
        let calls = 0;
        generateProfiledMetrics(profile, highCpu, highRam, () => {
          calls++;
          return 0.5;
        });
        assert.equal(calls, 3);
      }
    }
  });
});
