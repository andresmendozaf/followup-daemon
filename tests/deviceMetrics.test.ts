import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { generateDeviceMetrics } from '../src/monitors/simulatedMetrics.js';

const SAMPLES = 1000;
const HIGH_LOAD_THRESHOLD = 85;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('generateDeviceMetrics', () => {
  test('sin escenario activo: los tres porcentajes están entre 0 y 100', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const m = generateDeviceMetrics(false, false);
      assert.ok(m.cpuUsagePercent >= 0 && m.cpuUsagePercent <= 100, `cpu: ${m.cpuUsagePercent}`);
      assert.ok(m.memoryUsagePercent >= 0 && m.memoryUsagePercent <= 100, `ram: ${m.memoryUsagePercent}`);
      assert.ok(m.diskUsagePercent >= 0 && m.diskUsagePercent <= 100, `disco: ${m.diskUsagePercent}`);
    }
  });

  test('sin escenario activo: los porcentajes tienen como máximo un decimal', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const m = generateDeviceMetrics(false, false);
      assert.match(String(m.cpuUsagePercent), /^\d{1,3}(\.\d)?$/, `cpu: ${m.cpuUsagePercent}`);
      assert.match(String(m.memoryUsagePercent), /^\d{1,3}(\.\d)?$/, `ram: ${m.memoryUsagePercent}`);
      assert.match(String(m.diskUsagePercent), /^\d{1,3}(\.\d)?$/, `disco: ${m.diskUsagePercent}`);
    }
  });

  test('escenario highCpu: CPU siempre ≥ 85%, RAM y disco sin restricción', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const m = generateDeviceMetrics(true, false);
      assert.ok(
        m.cpuUsagePercent >= HIGH_LOAD_THRESHOLD,
        `CPU debería ser ≥ ${HIGH_LOAD_THRESHOLD}%; se obtuvo ${m.cpuUsagePercent}`,
      );
      assert.ok(m.cpuUsagePercent <= 100, `CPU supera 100%: ${m.cpuUsagePercent}`);
      assert.ok(m.memoryUsagePercent >= 0 && m.memoryUsagePercent <= 100, `ram fuera de rango: ${m.memoryUsagePercent}`);
    }
  });

  test('escenario highRam: RAM siempre ≥ 85%, CPU y disco sin restricción', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const m = generateDeviceMetrics(false, true);
      assert.ok(
        m.memoryUsagePercent >= HIGH_LOAD_THRESHOLD,
        `RAM debería ser ≥ ${HIGH_LOAD_THRESHOLD}%; se obtuvo ${m.memoryUsagePercent}`,
      );
      assert.ok(m.memoryUsagePercent <= 100, `RAM supera 100%: ${m.memoryUsagePercent}`);
      assert.ok(m.cpuUsagePercent >= 0 && m.cpuUsagePercent <= 100, `cpu fuera de rango: ${m.cpuUsagePercent}`);
    }
  });

  test('escenario highCpu + highRam: ambos siempre ≥ 85%', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const m = generateDeviceMetrics(true, true);
      assert.ok(m.cpuUsagePercent >= HIGH_LOAD_THRESHOLD, `CPU: ${m.cpuUsagePercent}`);
      assert.ok(m.memoryUsagePercent >= HIGH_LOAD_THRESHOLD, `RAM: ${m.memoryUsagePercent}`);
      assert.ok(m.cpuUsagePercent <= 100, `CPU supera 100: ${m.cpuUsagePercent}`);
      assert.ok(m.memoryUsagePercent <= 100, `RAM supera 100: ${m.memoryUsagePercent}`);
    }
  });

  test('el disco siempre es aleatorio independientemente del escenario', () => {
    // Con escenario de alta carga, el disco sigue entre 0 y 100 sin restricción de mínimo.
    const diskValues = Array.from({ length: SAMPLES }, () => generateDeviceMetrics(true, true).diskUsagePercent);
    const hasLowDisk = diskValues.some((v) => v < HIGH_LOAD_THRESHOLD);
    assert.ok(hasLowDisk, 'el disco nunca debería estar forzado por encima del umbral de alta carga');
    for (const v of diskValues) {
      assert.ok(v >= 0 && v <= 100, `disco fuera de rango: ${v}`);
    }
  });

  test('el timestamp es una fecha válida en formato ISO 8601 UTC', () => {
    const before = Date.now();
    const m = generateDeviceMetrics(false, false);
    const after = Date.now();
    assert.match(m.timestamp, ISO_UTC_PATTERN);
    const parsed = new Date(m.timestamp);
    assert.ok(!Number.isNaN(parsed.getTime()));
    assert.ok(parsed.getTime() >= before && parsed.getTime() <= after);
  });

  test('cada invocación devuelve un objeto distinto', () => {
    const a = generateDeviceMetrics(false, false);
    const b = generateDeviceMetrics(false, false);
    assert.notEqual(a, b);
  });

  test('métricas de dispositivos distintos son independientes (mismos argumentos, objetos separados)', () => {
    const m1 = generateDeviceMetrics(true, false);
    const m2 = generateDeviceMetrics(true, false);
    assert.notEqual(m1, m2);
    // Modificar m1 no afecta a m2
    m1.cpuUsagePercent = -999;
    assert.ok(m2.cpuUsagePercent >= HIGH_LOAD_THRESHOLD, `m2 fue afectado por mutación de m1: ${m2.cpuUsagePercent}`);
  });

  test('escenario de alta carga se mantiene en tres mediciones consecutivas (RF_05)', () => {
    // Verifica que el escenario no se "apaga" automáticamente tras el primer uso.
    for (let tick = 0; tick < 3; tick++) {
      const m = generateDeviceMetrics(true, true);
      assert.ok(m.cpuUsagePercent >= HIGH_LOAD_THRESHOLD, `tick ${tick}: CPU por debajo del umbral`);
      assert.ok(m.memoryUsagePercent >= HIGH_LOAD_THRESHOLD, `tick ${tick}: RAM por debajo del umbral`);
    }
  });
});
