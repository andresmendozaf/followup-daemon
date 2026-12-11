import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ConfigError, loadConfig } from '../src/config/index.js';
import {
  combineScenarios,
  loadScenarioFile,
  MAX_SCENARIO_FILE_BYTES,
  parseScenarioFile,
  resolveSeed,
} from '../src/config/scenarioFile.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { readScenarioConfig } from '../src/monitors/scenarioController.js';

const KEY = 'test-key_0123456789abcdefghijklmnopqrstuv';
const IDS = new Set(createDeviceRegistry('lab').map((d) => d.deviceId));
const CAM7 = 'lab-cam-07';
const PC1 = 'lab-pc-01';

function parse(value: unknown) {
  return parseScenarioFile(typeof value === 'string' ? value : JSON.stringify(value), '/x/escenario.json', IDS);
}

function issuesOf(value: unknown): string[] {
  const { file, issues } = parse(value);
  assert.equal(file, undefined, 'se esperaban problemas');
  return issues;
}

function valid(value: unknown) {
  const { file, issues } = parse(value);
  assert.deepEqual(issues, []);
  return file!;
}

describe('parseScenarioFile: estructura válida', () => {
  test('el archivo mínimo solo exige version', () => {
    const file = valid({ version: 1 });
    assert.equal(file.seed, undefined);
    assert.equal(file.description, undefined);
    assert.equal(file.disconnectionWindows.size, 0);
    assert.deepEqual(file.warnings, []);
  });

  test('archivo completo: descripción, semilla y ventanas', () => {
    const file = valid({
      version: 1,
      description: 'cam-07 cae 5–10',
      seed: 12345,
      disconnections: [
        { device: CAM7, fromTick: 5, toTick: 10 },
        { device: PC1, fromTick: 3, toTick: 3 },
      ],
    });
    assert.equal(file.description, 'cam-07 cae 5–10');
    assert.equal(file.seed, 12345);
    assert.deepEqual(file.disconnectionWindows.get(CAM7), [{ fromTick: 5, toTick: 10 }]);
    assert.deepEqual(file.disconnectionWindows.get(PC1), [{ fromTick: 3, toTick: 3 }]);
    assert.equal(file.path, '/x/escenario.json');
  });

  test('acepta los extremos de la semilla y ticks grandes', () => {
    assert.equal(valid({ version: 1, seed: 0 }).seed, 0);
    assert.equal(valid({ version: 1, seed: 4294967295 }).seed, 4294967295);
    const big = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(valid({ version: 1, disconnections: [{ device: CAM7, fromTick: big, toTick: big }] })
      .disconnectionWindows.get(CAM7), [{ fromTick: big, toTick: big }]);
  });

  test('ignora la marca BOM inicial (archivos guardados en Windows)', () => {
    const { file, issues } = parse(`﻿${JSON.stringify({ version: 1, seed: 7 })}`);
    assert.deepEqual(issues, []);
    assert.equal(file?.seed, 7);
  });

  test('ventanas consecutivas se fusionan sin aviso; superpuestas se fusionan con aviso', () => {
    const consecutive = valid({
      version: 1,
      disconnections: [
        { device: CAM7, fromTick: 8, toTick: 10 },
        { device: CAM7, fromTick: 5, toTick: 7 },
      ],
    });
    assert.deepEqual(consecutive.disconnectionWindows.get(CAM7), [{ fromTick: 5, toTick: 10 }]);
    assert.deepEqual(consecutive.warnings, []);

    const overlapping = valid({
      version: 1,
      disconnections: [
        { device: CAM7, fromTick: 5, toTick: 8 },
        { device: CAM7, fromTick: 7, toTick: 12 },
        { device: CAM7, fromTick: 20, toTick: 22 },
      ],
    });
    assert.deepEqual(overlapping.disconnectionWindows.get(CAM7), [
      { fromTick: 5, toTick: 12 },
      { fromTick: 20, toTick: 22 },
    ]);
    assert.equal(overlapping.warnings.length, 1);
    assert.match(overlapping.warnings[0]!, /lab-cam-07: las ventanas 5–8 y 7–12 se superponen/);
  });
});

describe('parseScenarioFile: errores', () => {
  test('JSON inválido o raíz que no es un objeto', () => {
    assert.match(issuesOf('{ version: 1 ')[0]!, /^no contiene JSON válido/);
    assert.match(issuesOf('')[0]!, /^no contiene JSON válido/);
    for (const raw of ['[]', '1', '"texto"', 'null']) {
      assert.match(issuesOf(raw)[0]!, /^debe contener un objeto JSON/, raw);
    }
  });

  test('version obligatoria y exactamente 1', () => {
    assert.deepEqual(issuesOf({}), ['version: es obligatorio y debe ser 1']);
    for (const version of [2, '1', 0, null, 1.5]) {
      assert.match(issuesOf({ version })[0]!, /^version: debe ser 1; se recibió/, String(version));
    }
  });

  test('campos no admitidos en la raíz y en las ventanas', () => {
    // "trends" es válido desde EA3-D4 y "anomalies" desde EA3-D5; "hotReload" no existe (fuera del alcance).
    assert.match(issuesOf({ version: 1, hotReload: true })[0]!, /campo no admitido "hotReload"/);
    assert.deepEqual(valid({ version: 1, trends: [] }).trends, []);
    assert.deepEqual(valid({ version: 1, anomalies: {} }).anomalies, {});
    assert.match(
      issuesOf({ version: 1, disconnections: [{ device: CAM7, fromTick: 1, toTick: 2, extra: true }] })[0]!,
      /disconnections\[0\]: campo no admitido "extra"/,
    );
  });

  test('description y seed con tipos o valores inválidos', () => {
    assert.match(issuesOf({ version: 1, description: 3 })[0]!, /^description: debe ser un texto/);
    for (const seed of [-1, 1.5, 4294967296, '12', null]) {
      assert.match(issuesOf({ version: 1, seed })[0]!, /^seed: debe ser un entero entre 0 y 4294967295/, String(seed));
    }
  });

  test('disconnections debe ser un arreglo de objetos', () => {
    assert.match(issuesOf({ version: 1, disconnections: {} })[0]!, /^disconnections: debe ser un arreglo/);
    assert.match(issuesOf({ version: 1, disconnections: [5] })[0]!, /^disconnections\[0\]: debe ser un objeto/);
  });

  test('dispositivo ausente, con formato inválido o inexistente en el registro', () => {
    assert.match(issuesOf({ version: 1, disconnections: [{ fromTick: 1, toTick: 2 }] })[0]!, /\.device: debe ser un identificador/);
    assert.match(
      issuesOf({ version: 1, disconnections: [{ device: 'con espacio', fromTick: 1, toTick: 2 }] })[0]!,
      /\.device: debe ser un identificador/,
    );
    const unknown = issuesOf({ version: 1, disconnections: [{ device: 'lab-cam-09', fromTick: 1, toTick: 2 }] });
    assert.match(unknown[0]!, /\.device: el dispositivo "lab-cam-09" no existe/);
    const otherPrefix = issuesOf({ version: 1, disconnections: [{ device: 'followup-local-01-cam-07', fromTick: 1, toTick: 2 }] });
    assert.match(otherPrefix[0]!, /no existe; los identificadores se derivan de DAEMON_ID/);
  });

  test('ticks: enteros positivos y fromTick ≤ toTick', () => {
    for (const tick of [0, -1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1]) {
      const issues = issuesOf({ version: 1, disconnections: [{ device: CAM7, fromTick: tick, toTick: 10 }] });
      assert.match(issues[0]!, /\.fromTick: debe ser un entero mayor o igual que 1/, String(tick));
    }
    assert.match(
      issuesOf({ version: 1, disconnections: [{ device: CAM7, fromTick: 5 }] })[0]!,
      /\.toTick: debe ser un entero mayor o igual que 1; se recibió undefined/,
    );
    assert.deepEqual(issuesOf({ version: 1, disconnections: [{ device: CAM7, fromTick: 11, toTick: 10 }] }), [
      'disconnections[0]: fromTick (11) no puede ser mayor que toTick (10)',
    ]);
  });

  test('informa todos los problemas a la vez', () => {
    const issues = issuesOf({
      version: 2,
      seed: -1,
      extra: 1,
      disconnections: [
        { device: 'nadie', fromTick: 0, toTick: 1 },
        { device: CAM7, fromTick: 3, toTick: 2 },
      ],
    });
    assert.equal(issues.length, 6);
  });
});

describe('loadScenarioFile: lectura del archivo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'followup-scenario-'));
  const write = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  };

  test('lee un archivo válido y resuelve la ruta a absoluta', () => {
    const path = write('ok.json', JSON.stringify({ version: 1, seed: 9 }));
    const file = loadScenarioFile(path, IDS);
    assert.equal(file.seed, 9);
    assert.equal(file.path, resolve(path));
  });

  test('ruta inexistente o directorio: error claro con la ruta', () => {
    const missing = join(dir, 'no-existe.json');
    assert.throws(
      () => loadScenarioFile(missing, IDS),
      (error: unknown) =>
        error instanceof ConfigError && /^SCENARIO_FILE: el archivo no existe: /.test(error.issues[0]!) && error.issues[0]!.includes(missing),
    );
    assert.throws(
      () => loadScenarioFile(dir, IDS),
      (error: unknown) => error instanceof ConfigError && /SCENARIO_FILE: (la ruta corresponde a un directorio|no se puede leer)/.test(error.issues[0]!),
    );
  });

  test('contenido inválido: cada problema con el prefijo SCENARIO_FILE y la ruta', () => {
    const path = write('bad.json', JSON.stringify({ version: 1, seed: -1, disconnections: [{ device: 'x', fromTick: 1, toTick: 1 }] }));
    assert.throws(
      () => loadScenarioFile(path, IDS),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.issues.length === 2 &&
        error.issues.every((issue) => issue.startsWith(`SCENARIO_FILE (${resolve(path)}): `)),
    );
  });

  test('archivo demasiado grande', () => {
    assert.throws(
      () => loadScenarioFile('grande.json', IDS, () => ' '.repeat(MAX_SCENARIO_FILE_BYTES + 1)),
      (error: unknown) => error instanceof ConfigError && /supera 1000000 bytes/.test(error.issues[0]!),
    );
  });

  test('el ejemplo scenarios/desconexion-cam-07.json es válido con el DAEMON_ID predeterminado', () => {
    const defaultIds = new Set(createDeviceRegistry('followup-local-01').map((d) => d.deviceId));
    const file = loadScenarioFile('scenarios/desconexion-cam-07.json', defaultIds);
    assert.equal(file.seed, 12345);
    assert.deepEqual(file.disconnectionWindows.get('followup-local-01-cam-07'), [{ fromTick: 5, toTick: 10 }]);
    assert.deepEqual(file.warnings, []);
  });

  test('limpieza del directorio temporal', () => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('SCENARIO_FILE en la configuración', () => {
  test('sin definir es undefined; definida conserva la ruta recortada', () => {
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY }).scenarioFile, undefined);
    assert.equal(loadConfig({ DAEMON_API_KEY: KEY, SCENARIO_FILE: ' escenarios/a.json ' }).scenarioFile, 'escenarios/a.json');
  });

  test('definida pero vacía es un error (distinto de no definirla)', () => {
    assert.throws(
      () => loadConfig({ DAEMON_API_KEY: KEY, SCENARIO_FILE: '  ' }),
      (error: unknown) => error instanceof ConfigError && error.issues[0] === 'SCENARIO_FILE: está definida pero vacía',
    );
  });
});

describe('precedencia entre variables de entorno y SCENARIO_FILE', () => {
  test('semilla: SIMULATION_SEED > seed del archivo > generada', () => {
    assert.deepEqual(resolveSeed(1, 2, () => 3), {
      seed: 1,
      origin: 'SIMULATION_SEED',
      warning: 'SIMULATION_SEED=1 tiene prioridad sobre "seed": 2 de SCENARIO_FILE',
    });
    assert.deepEqual(resolveSeed(5, 5, () => 3), { seed: 5, origin: 'SIMULATION_SEED', warning: undefined });
    assert.deepEqual(resolveSeed(undefined, 2, () => 3), { seed: 2, origin: 'SCENARIO_FILE', warning: undefined });
    assert.deepEqual(resolveSeed(1, undefined, () => 3), { seed: 1, origin: 'SIMULATION_SEED', warning: undefined });
    assert.deepEqual(resolveSeed(undefined, undefined, () => 3), { seed: 3, origin: 'generated', warning: undefined });
    assert.equal(resolveSeed(undefined, 0, () => 3).seed, 0, 'la semilla 0 del archivo es válida');
  });

  test('sin archivo, los escenarios son los de las variables y sin ventanas', () => {
    const env = readScenarioConfig({ SCENARIO_HIGH_CPU_DEVICES: PC1, SCENARIO_DISCONNECTED_DEVICES: CAM7 });
    const { config, warnings } = combineScenarios(env, undefined);
    assert.deepEqual([...config.highCpuDevices], [PC1]);
    assert.deepEqual([...config.disconnectedDevices], [CAM7]);
    assert.equal(config.disconnectionWindows?.size, 0);
    assert.deepEqual(warnings, []);
  });

  test('SCENARIO_DISCONNECTED_DEVICES prevalece: las ventanas de ese dispositivo se ignoran con aviso', () => {
    const file = valid({
      version: 1,
      disconnections: [
        { device: CAM7, fromTick: 5, toTick: 10 },
        { device: PC1, fromTick: 2, toTick: 3 },
      ],
    });
    const env = readScenarioConfig({ SCENARIO_DISCONNECTED_DEVICES: CAM7 });
    const { config, warnings } = combineScenarios(env, file);
    assert.equal(config.disconnectionWindows?.has(CAM7), false);
    assert.deepEqual(config.disconnectionWindows?.get(PC1), [{ fromTick: 2, toTick: 3 }]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /lab-cam-07: SCENARIO_DISCONNECTED_DEVICES .* tiene prioridad; se ignoran sus ventanas de SCENARIO_FILE \(5–10\)/);
  });

  test('los avisos del archivo (superposiciones) se conservan al combinar', () => {
    const file = valid({
      version: 1,
      disconnections: [
        { device: CAM7, fromTick: 1, toTick: 4 },
        { device: CAM7, fromTick: 3, toTick: 6 },
      ],
    });
    const { warnings } = combineScenarios(readScenarioConfig({}), file);
    assert.equal(warnings.length, 1);
  });
});
