import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { generateSimulatedMetrics } from '../src/monitors/simulatedMetrics.js';

// Se repite la generación para cubrir varios valores aleatorios en cada ejecución.
const SAMPLES = 1000;

const PERCENT_FIELDS = ['cpuUsagePercent', 'memoryUsagePercent', 'diskUsagePercent'] as const;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('generateSimulatedMetrics', () => {
  test('los tres porcentajes están entre 0 y 100', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const metrics = generateSimulatedMetrics();
      for (const field of PERCENT_FIELDS) {
        const value = metrics[field];
        assert.equal(typeof value, 'number', `${field} debe ser numérico`);
        assert.ok(Number.isFinite(value), `${field} debe ser finito; se obtuvo ${value}`);
        assert.ok(value >= 0 && value <= 100, `${field} fuera de rango: ${value}`);
      }
    }
  });

  test('los porcentajes tienen como máximo un decimal', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const metrics = generateSimulatedMetrics();
      for (const field of PERCENT_FIELDS) {
        const value = metrics[field];
        assert.match(String(value), /^\d{1,3}(\.\d)?$/, `${field} tiene más de un decimal: ${value}`);
      }
    }
  });

  test('el timestamp es una fecha válida en formato ISO 8601 UTC', () => {
    const before = Date.now();
    const { timestamp } = generateSimulatedMetrics();
    const after = Date.now();

    assert.match(timestamp, ISO_UTC_PATTERN);
    const parsed = new Date(timestamp);
    assert.ok(!Number.isNaN(parsed.getTime()), 'el timestamp no es una fecha válida');
    assert.equal(parsed.toISOString(), timestamp);
    assert.ok(parsed.getTime() >= before && parsed.getTime() <= after, 'el timestamp no corresponde al momento de la generación');
  });

  test('cada invocación devuelve un objeto distinto', () => {
    const first = generateSimulatedMetrics();
    const second = generateSimulatedMetrics();

    assert.notEqual(first, second);

    // Modificar una muestra no debe afectar a las siguientes.
    first.cpuUsagePercent = -1;
    assert.notEqual(generateSimulatedMetrics().cpuUsagePercent, -1);
  });
});
