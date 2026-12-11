import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { generateDeviceMetrics } from '../src/monitors/simulatedMetrics.js';
import {
  createSeededRandom,
  createTickRandom,
  hashDeviceId,
  MAX_SEED,
  mix32,
  resolveSimulationSeed,
  type RandomSource,
} from '../src/utils/seededRandom.js';

const SEED = 12345;
const TICKS = 20;
const DEVICE_IDS = createDeviceRegistry('repro').map((d) => d.deviceId);
const CAM_07 = 'repro-cam-07';

function take(random: RandomSource, count: number): number[] {
  return Array.from({ length: count }, () => random());
}

// Valores reproducibles de un dispositivo en un tick (sin timestamp, que siempre es la hora real).
function valuesAt(seed: number, deviceId: string, tick: number): [number, number, number] {
  const m = generateDeviceMetrics(false, false, createTickRandom(seed, deviceId, tick));
  return [m.cpuUsagePercent, m.memoryUsagePercent, m.diskUsagePercent];
}

// Simula una ejecución: en cada tick recorre los dispositivos en el orden indicado y omite los "desconectados".
function simulate(
  order: readonly string[],
  isOffline: (deviceId: string, tick: number) => boolean = () => false,
): Map<string, Array<[number, number, number] | null>> {
  const result = new Map<string, Array<[number, number, number] | null>>(order.map((id) => [id, []]));
  for (let tick = 1; tick <= TICKS; tick++) {
    for (const id of order) {
      result.get(id)!.push(isOffline(id, tick) ? null : valuesAt(SEED, id, tick));
    }
  }
  return result;
}

describe('generador con semilla', () => {
  test('vectores de referencia: mulberry32 y mix32 coinciden con las implementaciones publicadas', () => {
    assert.deepEqual(take(createSeededRandom(0), 3), [
      0.26642920868471265, 0.0003297457005828619, 0.2232720274478197,
    ]);
    assert.equal(mix32(0), 0);
    assert.equal(mix32(1), 0x514e_28b7);
  });

  test('vector de referencia del Daemon: si cambia, las demostraciones dejan de ser reproducibles', () => {
    assert.equal(hashDeviceId('x-cam-07'), 2524567909);
    assert.deepEqual(take(createTickRandom(SEED, 'x-cam-07', 1), 3), [
      0.4363312239293009, 0.3344370487611741, 0.7453280291520059,
    ]);
    assert.deepEqual(valuesAt(SEED, 'x-cam-07', 1), [43.6, 33.4, 74.5]);
  });

  test('misma (semilla, dispositivo, tick) produce la misma secuencia', () => {
    for (const id of DEVICE_IDS) {
      for (let tick = 1; tick <= 5; tick++) {
        assert.deepEqual(take(createTickRandom(SEED, id, tick), 10), take(createTickRandom(SEED, id, tick), 10));
      }
    }
  });

  test('cambiar la semilla, el dispositivo o el tick cambia la secuencia', () => {
    const base = take(createTickRandom(SEED, CAM_07, 3), 3);
    assert.notDeepEqual(take(createTickRandom(SEED + 1, CAM_07, 3), 3), base);
    assert.notDeepEqual(take(createTickRandom(SEED, 'repro-cam-08', 3), 3), base);
    assert.notDeepEqual(take(createTickRandom(SEED, CAM_07, 4), 3), base);

    // Las 10 × 20 combinaciones de una ejecución producen secuencias distintas entre sí.
    const seen = new Set<string>();
    for (const id of DEVICE_IDS) {
      for (let tick = 1; tick <= TICKS; tick++) {
        seen.add(take(createTickRandom(SEED, id, tick), 3).join(','));
      }
    }
    assert.equal(seen.size, DEVICE_IDS.length * TICKS);
  });

  test('todos los valores están en [0, 1) y la media es cercana a 0,5', () => {
    const random = createSeededRandom(SEED);
    let sum = 0;
    const samples = 10_000;
    for (let i = 0; i < samples; i++) {
      const value = random();
      assert.ok(value >= 0 && value < 1, `fuera de rango: ${value}`);
      sum += value;
    }
    // Con semilla fija el resultado es siempre el mismo: la prueba no puede fallar al azar.
    assert.ok(Math.abs(sum / samples - 0.5) < 0.02, `media ${sum / samples}`);
  });

  test('independencia: los demás dispositivos no dependen de que cam-07 esté conectada ni del orden', () => {
    const full = simulate(DEVICE_IDS);
    const withoutCam07 = simulate(DEVICE_IDS, (id) => id === CAM_07);
    const reversed = simulate([...DEVICE_IDS].reverse());

    for (const id of DEVICE_IDS) {
      assert.deepEqual(reversed.get(id), full.get(id), `${id}: el orden de ejecución no debe influir`);
      if (id !== CAM_07) {
        assert.deepEqual(withoutCam07.get(id), full.get(id), `${id}: no debe depender de cam-07`);
      }
    }
    assert.ok(withoutCam07.get(CAM_07)!.every((v) => v === null));
  });

  test('independencia del propio historial: cam-07 en el tick 13 no depende de haber estado offline en 5–12', () => {
    const always = simulate(DEVICE_IDS);
    const interrupted = simulate(DEVICE_IDS, (id, tick) => id === CAM_07 && tick >= 5 && tick <= 12);

    const cam07 = interrupted.get(CAM_07)!;
    assert.ok(cam07.slice(4, 12).every((v) => v === null), 'offline en los ticks 5–12');
    assert.deepEqual(cam07.slice(12), always.get(CAM_07)!.slice(12), 'mismos valores desde el tick 13');
    assert.deepEqual(cam07.slice(0, 4), always.get(CAM_07)!.slice(0, 4), 'mismos valores en los ticks 1–4');
  });

  test('rechaza semillas y ticks inválidos', () => {
    for (const seed of [-1, 1.5, MAX_SEED + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createSeededRandom(seed), RangeError, `semilla ${seed}`);
      assert.throws(() => createTickRandom(seed, CAM_07, 1), RangeError, `semilla ${seed}`);
    }
    for (const tick of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => createTickRandom(SEED, CAM_07, tick), RangeError, `tick ${tick}`);
    }
    assert.doesNotThrow(() => createTickRandom(0, CAM_07, 1));
    assert.doesNotThrow(() => createTickRandom(MAX_SEED, CAM_07, Number.MAX_SAFE_INTEGER));
  });
});

describe('resolveSimulationSeed', () => {
  test('usa la semilla configurada sin generar otra', () => {
    let generated = false;
    const resolved = resolveSimulationSeed(42, () => {
      generated = true;
      return 7;
    });
    assert.deepEqual(resolved, { seed: 42, source: 'configured' });
    assert.equal(generated, false);
    assert.deepEqual(resolveSimulationSeed(0), { seed: 0, source: 'configured' });
  });

  test('sin semilla configurada genera una válida e indica su origen', () => {
    assert.deepEqual(resolveSimulationSeed(undefined, () => 99), { seed: 99, source: 'generated' });
    for (let i = 0; i < 100; i++) {
      const { seed, source } = resolveSimulationSeed(undefined);
      assert.equal(source, 'generated');
      assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= MAX_SEED, `semilla ${seed}`);
    }
    assert.throws(() => resolveSimulationSeed(undefined, () => -1), RangeError);
  });
});
