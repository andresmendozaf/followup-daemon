import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readScenarioConfig,
  ScenarioController,
} from '../src/monitors/scenarioController.js';

const PC1 = 'followup-local-pc-01';
const PC2 = 'followup-local-pc-02';
const CAM1 = 'followup-local-cam-01';
const CAM2 = 'followup-local-cam-02';
const OTHER = 'other-device';

describe('readScenarioConfig', () => {
  test('sin variables de entorno: todos los conjuntos están vacíos', () => {
    const config = readScenarioConfig({});
    assert.equal(config.highCpuDevices.size, 0);
    assert.equal(config.highRamDevices.size, 0);
    assert.equal(config.disconnectedDevices.size, 0);
  });

  test('variable vacía o solo espacios equivale a lista vacía', () => {
    const config = readScenarioConfig({
      SCENARIO_HIGH_CPU_DEVICES: '',
      SCENARIO_HIGH_RAM_DEVICES: '   ',
      SCENARIO_DISCONNECTED_DEVICES: '',
    });
    assert.equal(config.highCpuDevices.size, 0);
    assert.equal(config.highRamDevices.size, 0);
    assert.equal(config.disconnectedDevices.size, 0);
  });

  test('un solo dispositivo en cada variable', () => {
    const config = readScenarioConfig({
      SCENARIO_HIGH_CPU_DEVICES: PC1,
      SCENARIO_HIGH_RAM_DEVICES: CAM1,
      SCENARIO_DISCONNECTED_DEVICES: PC2,
    });
    assert.ok(config.highCpuDevices.has(PC1));
    assert.equal(config.highCpuDevices.size, 1);
    assert.ok(config.highRamDevices.has(CAM1));
    assert.ok(config.disconnectedDevices.has(PC2));
  });

  test('lista separada por comas: todos los IDs se incluyen y se recortan', () => {
    const config = readScenarioConfig({
      SCENARIO_HIGH_CPU_DEVICES: `${PC1}, ${PC2} , ${CAM1}`,
    });
    assert.ok(config.highCpuDevices.has(PC1));
    assert.ok(config.highCpuDevices.has(PC2));
    assert.ok(config.highCpuDevices.has(CAM1));
    assert.equal(config.highCpuDevices.size, 3);
  });

  test('comas extra (vacíos entre comas) se ignoran', () => {
    const config = readScenarioConfig({
      SCENARIO_DISCONNECTED_DEVICES: `,${PC1},,${PC2},`,
    });
    assert.ok(config.disconnectedDevices.has(PC1));
    assert.ok(config.disconnectedDevices.has(PC2));
    assert.equal(config.disconnectedDevices.size, 2);
  });
});

describe('ScenarioController', () => {
  test('sin config: todos los dispositivos conectados, sin alta carga', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set(),
    });
    for (const id of [PC1, PC2, CAM1, CAM2, OTHER]) {
      const s = ctrl.getScenario(id);
      assert.equal(s.connected, true, `${id} debería estar conectado`);
      assert.equal(s.highCpu, false, `${id} no debería tener highCpu`);
      assert.equal(s.highRam, false, `${id} no debería tener highRam`);
    }
  });

  test('escenario highCpu solo aplica al dispositivo configurado', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set(),
      disconnectedDevices: new Set(),
    });
    assert.equal(ctrl.getScenario(PC1).highCpu, true);
    assert.equal(ctrl.getScenario(PC2).highCpu, false);
    assert.equal(ctrl.getScenario(CAM1).highCpu, false);
  });

  test('escenario highRam solo aplica al dispositivo configurado', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set([CAM2]),
      disconnectedDevices: new Set(),
    });
    assert.equal(ctrl.getScenario(CAM2).highRam, true);
    assert.equal(ctrl.getScenario(CAM2).connected, true);
    assert.equal(ctrl.getScenario(PC1).highRam, false);
  });

  test('dispositivo desconectado: connected = false, otros siguen conectados', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([PC2]),
    });
    assert.equal(ctrl.getScenario(PC2).connected, false);
    assert.equal(ctrl.getScenario(PC1).connected, true);
    assert.equal(ctrl.getScenario(CAM1).connected, true);
  });

  test('un dispositivo puede tener alta carga y seguir conectado simultáneamente', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set([PC1]),
      disconnectedDevices: new Set(),
    });
    const s = ctrl.getScenario(PC1);
    assert.equal(s.connected, true);
    assert.equal(s.highCpu, true);
    assert.equal(s.highRam, true);
  });

  test('escenarios diferentes en dispositivos distintos de forma simultánea', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set([CAM1]),
      disconnectedDevices: new Set([PC2]),
    });
    const pc1 = ctrl.getScenario(PC1);
    assert.equal(pc1.connected, true);
    assert.equal(pc1.highCpu, true);
    assert.equal(pc1.highRam, false);

    const cam1 = ctrl.getScenario(CAM1);
    assert.equal(cam1.connected, true);
    assert.equal(cam1.highCpu, false);
    assert.equal(cam1.highRam, true);

    const pc2 = ctrl.getScenario(PC2);
    assert.equal(pc2.connected, false);
    assert.equal(pc2.highCpu, false);
    assert.equal(pc2.highRam, false);
  });

  test('dispositivo no listado en ningún escenario obtiene valores por defecto', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set([CAM1]),
      disconnectedDevices: new Set([PC2]),
    });
    const s = ctrl.getScenario(OTHER);
    assert.equal(s.connected, true);
    assert.equal(s.highCpu, false);
    assert.equal(s.highRam, false);
  });

  test('getScenario es idempotente: mismos resultados en llamadas sucesivas', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([PC2]),
    });
    for (let i = 0; i < 5; i++) {
      assert.equal(ctrl.getScenario(PC1).highCpu, true);
      assert.equal(ctrl.getScenario(PC2).connected, false);
      assert.equal(ctrl.getScenario(CAM1).connected, true);
    }
  });

  test('escenario de alta carga persiste en tres consultas consecutivas (RF_05)', () => {
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([PC1]),
      highRamDevices: new Set([PC1]),
      disconnectedDevices: new Set(),
    });
    for (let tick = 0; tick < 3; tick++) {
      const s = ctrl.getScenario(PC1);
      assert.equal(s.highCpu, true, `tick ${tick}: highCpu debería ser true`);
      assert.equal(s.highRam, true, `tick ${tick}: highRam debería ser true`);
    }
  });

  test('integración: readScenarioConfig + ScenarioController con variables de entorno', () => {
    const config = readScenarioConfig({
      SCENARIO_HIGH_CPU_DEVICES: PC1,
      SCENARIO_DISCONNECTED_DEVICES: PC2,
    });
    const ctrl = new ScenarioController(config);

    assert.equal(ctrl.getScenario(PC1).highCpu, true);
    assert.equal(ctrl.getScenario(PC1).connected, true);
    assert.equal(ctrl.getScenario(PC2).connected, false);
    assert.equal(ctrl.getScenario(CAM1).highCpu, false);
    assert.equal(ctrl.getScenario(CAM1).connected, true);
  });
});
