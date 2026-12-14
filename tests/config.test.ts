import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { ApiKey, ConfigError, loadConfig, MAX_DAEMON_ID_PREFIX_LENGTH } from '../src/config/index.js';

// Clave de prueba con el formato que exige la API (no es una clave real).
const KEY = 'test-key_0123456789abcdefghijklmnopqrstuv';

function issuesOf(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.issues;
  }
  assert.fail('se esperaba ConfigError');
}

describe('loadConfig', () => {
  test('aplica los valores predeterminados alineados con followup-api', () => {
    const config = loadConfig({ DAEMON_API_KEY: KEY });
    assert.equal(config.daemonId, 'followup-local-01');
    assert.equal(config.monitorIntervalMs, 30000);
    assert.equal(config.apiBaseUrl, 'http://127.0.0.1:3001');
    assert.equal(config.apiKey.reveal(), KEY);
    assert.equal(config.simulationMode, true);
    assert.equal(config.logLevel, 'info');
  });

  test('DAEMON_API_KEY es obligatoria', () => {
    assert.deepEqual(issuesOf({}), ['DAEMON_API_KEY: es obligatoria y no está definida']);
    assert.deepEqual(issuesOf({ DAEMON_API_KEY: '  ' }), ['DAEMON_API_KEY: está definida pero vacía']);
  });

  test('valida DAEMON_API_KEY con las reglas de la API sin revelarla en el motivo', () => {
    const invalid = ['corta-0123456789', `${KEY} con espacios`, 'a'.repeat(40), `${KEY}á`, 'x'.repeat(257)];
    for (const value of invalid) {
      const issues = issuesOf({ DAEMON_API_KEY: value });
      assert.equal(issues.length, 1, value);
      assert.match(issues[0]!, /^DAEMON_API_KEY: /);
      assert.ok(!issues[0]!.includes(value), 'el motivo no debe contener la clave');
    }
    assert.doesNotThrow(() => loadConfig({ DAEMON_API_KEY: `${KEY}+/~.==` }));
  });

  test('la clave nunca aparece al convertir la configuración en texto', () => {
    const config = loadConfig({ DAEMON_API_KEY: KEY });
    assert.equal(String(config.apiKey), ApiKey.REDACTED);
    assert.equal(`${config.apiKey}`, ApiKey.REDACTED);
    assert.ok(!JSON.stringify(config).includes(KEY));
    assert.ok(!inspect(config, { depth: 5 }).includes(KEY));
  });

  test('MONITOR_INTERVAL_MS acepta solo enteros entre 1000 y 86400000', () => {
    for (const value of ['999', '0', '-1000', '1.5', '86400001', 'abc', '1e4']) {
      const issues = issuesOf({ DAEMON_API_KEY: KEY, MONITOR_INTERVAL_MS: value });
      assert.equal(issues.length, 1, value);
      assert.match(issues[0]!, /^MONITOR_INTERVAL_MS: debe ser un entero entre 1000 y 86400000/);
    }
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, MONITOR_INTERVAL_MS: '1000' }).monitorIntervalMs, 1000);
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, MONITOR_INTERVAL_MS: '86400000' }).monitorIntervalMs, 86400000);
  });

  test('DAEMON_ID sigue el patrón del contrato de la API', () => {
    for (const value of ['con espacio', 'tildé', 'a/b', 'x'.repeat(65)]) {
      assert.equal(issuesOf({ DAEMON_API_KEY: KEY, DAEMON_ID: value }).length, 1, value);
    }
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, DAEMON_ID: 'Lab_2.pc-07' }).daemonId, 'Lab_2.pc-07');
  });

  test('normaliza API_BASE_URL y rechaza credenciales, query y fragmentos', () => {
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, API_BASE_URL: 'http://127.0.0.1:3001/' }).apiBaseUrl, 'http://127.0.0.1:3001');
    for (const value of ['ftp://host', 'http://u:p@host', 'http://host/?a=1', 'http://host/#x', 'no-url']) {
      const issues = issuesOf({ DAEMON_API_KEY: KEY, API_BASE_URL: value });
      assert.equal(issues.length, 1, value);
      assert.ok(!issues[0]!.includes(value), 'el motivo no debe contener la URL');
    }
  });

  test('informa todos los problemas a la vez', () => {
    const issues = issuesOf({ MONITOR_INTERVAL_MS: '5', LOG_LEVEL: 'verbose' });
    assert.deepEqual(
      issues.map((issue) => issue.split(':')[0]),
      ['MONITOR_INTERVAL_MS', 'DAEMON_API_KEY', 'LOG_LEVEL'],
    );
  });

  test('SIMULATION_SEED es opcional: sin definir queda undefined', () => {
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY }).simulationSeed, undefined);
  });

  test('SIMULATION_SEED acepta enteros entre 0 y 4294967295', () => {
    const cases: Array<[string, number]> = [
      ['0', 0],
      ['12345', 12345],
      ['4294967295', 4294967295],
      [' 42 ', 42],
      ['007', 7],
    ];
    for (const [raw, expected] of cases) {
      assert.equal(loadConfig({ DAEMON_API_KEY: KEY, SIMULATION_SEED: raw }).simulationSeed, expected, raw);
    }
  });

  test('SIMULATION_SEED rechaza valores vacíos, negativos, decimales y fuera de rango', () => {
    assert.deepEqual(issuesOf({ DAEMON_API_KEY: KEY, SIMULATION_SEED: '  ' }), [
      'SIMULATION_SEED: está definida pero vacía',
    ]);
    for (const value of ['-1', '1.5', 'abc', '4294967296', '1e3', '0x10', '99999999999999999999']) {
      const issues = issuesOf({ DAEMON_API_KEY: KEY, SIMULATION_SEED: value });
      assert.equal(issues.length, 1, value);
      assert.match(issues[0]!, /^SIMULATION_SEED: debe ser un entero entre 0 y 4294967295/, value);
    }
  });

  test('un error en SIMULATION_SEED se informa junto con los demás', () => {
    const issues = issuesOf({ MONITOR_INTERVAL_MS: '5', SIMULATION_SEED: '-1' });
    assert.deepEqual(
      issues.map((issue) => issue.split(':')[0]),
      ['MONITOR_INTERVAL_MS', 'DAEMON_API_KEY', 'SIMULATION_SEED'],
    );
  });

  test('DAEMON_ID como prefijo: límite de 57 caracteres para identificadores de dispositivo derivados', () => {
    // Exactamente 57 chars: válido como prefijo (57 + '-cam-08' = 64 ≤ límite del contrato de la API).
    const maxPrefix = 'a'.repeat(MAX_DAEMON_ID_PREFIX_LENGTH);
    assert.equal(maxPrefix.length, 57);
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, DAEMON_ID: maxPrefix }).daemonId, maxPrefix);

    // 58 chars: pasa el patrón de caracteres pero excede el límite de prefijo.
    const tooLong = 'a'.repeat(MAX_DAEMON_ID_PREFIX_LENGTH + 1);
    const issues58 = issuesOf({ DAEMON_API_KEY: KEY, DAEMON_ID: tooLong });
    assert.equal(issues58.length, 1, 'debe producir exactamente un error de configuración');
    assert.match(issues58[0]!, /^DAEMON_ID:/, 'el error debe identificar la variable');

    // 64 chars: dentro del patrón de la API pero supera el límite de prefijo del Daemon.
    const issues64 = issuesOf({ DAEMON_API_KEY: KEY, DAEMON_ID: 'a'.repeat(64) });
    assert.equal(issues64.length, 1);
  });
});
