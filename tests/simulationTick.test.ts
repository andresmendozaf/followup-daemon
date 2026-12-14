import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { profileFor } from '../src/monitors/deviceProfiles.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import {
  mergeWindows,
  ScenarioController,
  type ScenarioConfig,
  type TickWindow,
} from '../src/monitors/scenarioController.js';
import { generateProfiledMetrics } from '../src/monitors/simulatedMetrics.js';
import type { SendResult } from '../src/services/reportSender.js';
import {
  createSimulationTick,
  transitionAt,
  type DeviceTickResult,
  type TickOutcome,
  type Transition,
} from '../src/services/simulationTick.js';
import type { ServerReport } from '../src/types/report.js';
import { createTickRandom } from '../src/utils/seededRandom.js';

const SEED = 12345;
const INTERVAL_MS = 5000;
const DEVICES = createDeviceRegistry('sim');
const CAM7 = 'sim-cam-07';
const PC1 = 'sim-pc-01';
const ACCEPTED: SendResult = { kind: 'accepted', status: 201, outcome: 'created', latest: true };

function scenarios(partial: Partial<ScenarioConfig> & { windows?: Record<string, TickWindow[]> } = {}): ScenarioController {
  const windows = new Map(Object.entries(partial.windows ?? {}).map(([id, list]) => [id, mergeWindows(list).windows]));
  return new ScenarioController({
    highCpuDevices: partial.highCpuDevices ?? new Set(),
    highRamDevices: partial.highRamDevices ?? new Set(),
    disconnectedDevices: partial.disconnectedDevices ?? new Set(),
    disconnectionWindows: windows,
  });
}

/** Sender que registra cada reporte y responde 201. */
function recordingSender(reports: ServerReport[] = []) {
  return {
    reports,
    async send(report: ServerReport): Promise<SendResult> {
      reports.push(report);
      return ACCEPTED;
    },
  };
}

type Values = [number, number, number];
const valuesOf = (r: DeviceTickResult): Values | null =>
  r.status === 'sent' ? [r.metrics.cpuUsagePercent, r.metrics.memoryUsagePercent, r.metrics.diskUsagePercent] : null;

/** Ejecuta los ticks 1..n con el código de producción y devuelve los valores por dispositivo (null = sin reporte). */
async function runTicks(controller: ScenarioController, ticks: number, seed = SEED) {
  const transitions: Array<[string, Transition['kind'], number]> = [];
  const run = createSimulationTick({
    devices: DEVICES,
    scenarios: controller,
    seed,
    intervalMs: INTERVAL_MS,
    sender: recordingSender(),
    observer: { onTransition: (id, t, tick) => transitions.push([id, t.kind, tick]) },
  });
  const values = new Map<string, Array<Values | null>>(DEVICES.map((d) => [d.deviceId, []]));
  const outcomes: TickOutcome[] = [];
  for (let tick = 1; tick <= ticks; tick++) {
    const outcome = await run(tick);
    outcomes.push(outcome);
    for (const result of outcome.devices) values.get(result.deviceId)!.push(valuesOf(result));
  }
  return { values, transitions, outcomes };
}

const offlineTicks = (list: Array<Values | null>) => list.flatMap((v, i) => (v === null ? [i + 1] : []));

describe('ScenarioController: ventanas de desconexión', () => {
  test('ventana inclusiva: conectado en 4, desconectado de 5 a 10, conectado en 11', () => {
    const ctrl = scenarios({ windows: { [CAM7]: [{ fromTick: 5, toTick: 10 }] } });
    const connected = (tick: number) => ctrl.getScenario(CAM7, tick).connected;
    assert.equal(connected(4), true);
    for (let tick = 5; tick <= 10; tick++) assert.equal(connected(tick), false, `tick ${tick}`);
    assert.equal(connected(11), true);
    assert.deepEqual(ctrl.disconnectionAt(CAM7, 7), { source: 'window', window: { fromTick: 5, toTick: 10 } });
    assert.equal(ctrl.disconnectionAt(CAM7, 11), null);
    assert.equal(ctrl.getScenario(PC1, 7).connected, true, 'los demás no se ven afectados');
  });

  test('sin tick, getScenario conserva el comportamiento anterior (solo escenarios estáticos)', () => {
    const ctrl = scenarios({ disconnectedDevices: new Set([PC1]), windows: { [CAM7]: [{ fromTick: 1, toTick: 100 }] } });
    assert.equal(ctrl.getScenario(CAM7).connected, true);
    assert.equal(ctrl.getScenario(PC1).connected, false);
  });

  test('una desconexión estática prevalece sobre cualquier ventana', () => {
    const ctrl = scenarios({ disconnectedDevices: new Set([CAM7]), windows: { [CAM7]: [{ fromTick: 2, toTick: 3 }] } });
    for (const tick of [1, 2, 3, 4, 50]) assert.deepEqual(ctrl.disconnectionAt(CAM7, tick), { source: 'static' });
  });

  test('mergeWindows: ordena, fusiona superpuestas y consecutivas, conserva las separadas', () => {
    const { windows, overlaps } = mergeWindows([
      { fromTick: 20, toTick: 22 },
      { fromTick: 8, toTick: 10 },
      { fromTick: 5, toTick: 7 },
      { fromTick: 9, toTick: 12 },
      { fromTick: 14, toTick: 14 },
    ]);
    assert.deepEqual(windows, [
      { fromTick: 5, toTick: 12 },
      { fromTick: 14, toTick: 14 },
      { fromTick: 20, toTick: 22 },
    ]);
    assert.deepEqual(overlaps, [[{ fromTick: 8, toTick: 10 }, { fromTick: 9, toTick: 12 }]]);
    assert.deepEqual(mergeWindows([]).windows, []);
    // Una ventana contenida en otra también se superpone.
    assert.equal(mergeWindows([{ fromTick: 1, toTick: 10 }, { fromTick: 3, toTick: 4 }]).overlaps.length, 1);
  });

  test('transitionAt: solo en los bordes, sin transiciones falsas entre ventanas consecutivas', () => {
    const ctrl = scenarios({ windows: { [CAM7]: [{ fromTick: 5, toTick: 7 }, { fromTick: 8, toTick: 10 }, { fromTick: 13, toTick: 13 }] } });
    const kinds = Array.from({ length: 15 }, (_, i) => transitionAt(ctrl, CAM7, i + 1)?.kind ?? '-');
    assert.deepEqual(kinds, ['-', '-', '-', '-', 'disconnected', '-', '-', '-', '-', '-', 'reconnected', '-', 'disconnected', 'reconnected', '-']);
  });

  test('transitionAt en el tick 1: un dispositivo desconectado desde el inicio registra una sola desconexión', () => {
    const ctrl = scenarios({ disconnectedDevices: new Set([PC1]), windows: { [CAM7]: [{ fromTick: 1, toTick: 2 }] } });
    assert.equal(transitionAt(ctrl, PC1, 1)?.kind, 'disconnected');
    assert.equal(transitionAt(ctrl, PC1, 2), undefined);
    assert.equal(transitionAt(ctrl, CAM7, 1)?.kind, 'disconnected');
    assert.equal(transitionAt(ctrl, CAM7, 3)?.kind, 'reconnected');
  });
});

describe('createSimulationTick: código de producción del tick', () => {
  test('sin escenarios: los 10 dispositivos envían un ServerReport v1 con su perfil y su fuente determinista', async () => {
    const sender = recordingSender();
    const run = createSimulationTick({ devices: DEVICES, scenarios: scenarios(), seed: SEED, intervalMs: INTERVAL_MS, sender });
    const outcome = await run(3);

    assert.equal(outcome.tick, 3);
    assert.deepEqual(outcome.devices.map((d) => d.deviceId), DEVICES.map((d) => d.deviceId), 'orden del registro');
    assert.equal(sender.reports.length, 10);
    for (const device of DEVICES) {
      const report = sender.reports.find((r) => r.daemonId === device.deviceId)!;
      assert.deepEqual(Object.keys(report).sort(), ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt']);
      assert.equal(report.schemaVersion, 1);
      assert.equal(report.intervalMs, INTERVAL_MS);
      const expected = generateProfiledMetrics(profileFor(device.deviceType), false, false, createTickRandom(SEED, device.deviceId, 3));
      assert.deepEqual(
        [report.resources.cpuUsagePercent, report.resources.memoryUsagePercent, report.resources.diskUsagePercent],
        [expected.cpuUsagePercent, expected.memoryUsagePercent, expected.diskUsagePercent],
      );
    }
  });

  test('los envíos de los dispositivos son concurrentes', async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sender = {
      async send(): Promise<SendResult> {
        started++;
        await gate;
        return ACCEPTED;
      },
    };
    const run = createSimulationTick({ devices: DEVICES, scenarios: scenarios(), seed: SEED, intervalMs: INTERVAL_MS, sender });
    const pending = run(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, 10, 'los 10 envíos comienzan antes de que termine ninguno');
    release();
    assert.equal((await pending).devices.filter((d) => d.status === 'sent').length, 10);
  });

  test('desconexión programada 5–10: cam-07 no envía, vuelve sola en el 11 y los demás no se alteran', async () => {
    const withWindow = await runTicks(scenarios({ windows: { [CAM7]: [{ fromTick: 5, toTick: 10 }] } }), 14);
    const without = await runTicks(scenarios(), 14);

    assert.deepEqual(offlineTicks(withWindow.values.get(CAM7)!), [5, 6, 7, 8, 9, 10]);
    for (const device of DEVICES) {
      if (device.deviceId === CAM7) continue;
      assert.deepEqual(offlineTicks(withWindow.values.get(device.deviceId)!), [], `${device.deviceId} siempre envía`);
      assert.deepEqual(withWindow.values.get(device.deviceId), without.values.get(device.deviceId), `${device.deviceId}: mismos valores`);
    }
    // Reproducibilidad después de la desconexión: los ticks 11–14 de cam-07 son los mismos que sin ventana.
    assert.deepEqual(withWindow.values.get(CAM7)!.slice(10), without.values.get(CAM7)!.slice(10));
    assert.deepEqual(withWindow.values.get(CAM7)!.slice(0, 4), without.values.get(CAM7)!.slice(0, 4));
    assert.deepEqual(withWindow.transitions, [
      [CAM7, 'disconnected', 5],
      [CAM7, 'reconnected', 11],
    ]);
  });

  test('el resultado del tick informa la transición y el motivo de la desconexión', async () => {
    const { outcomes } = await runTicks(scenarios({ windows: { [CAM7]: [{ fromTick: 2, toTick: 3 }] } }), 4);
    const cam = (tick: number) => outcomes[tick - 1]!.devices.find((d) => d.deviceId === CAM7)!;
    assert.equal(cam(1).status, 'sent');
    const second = cam(2);
    assert.ok(second.status === 'offline');
    assert.deepEqual(second.reason, { source: 'window', window: { fromTick: 2, toTick: 3 } });
    assert.equal(second.transition?.kind, 'disconnected');
    const third = cam(3);
    assert.ok(third.status === 'offline' && third.transition === undefined);
    const fourth = cam(4);
    assert.ok(fourth.status === 'sent' && fourth.transition?.kind === 'reconnected');
  });

  test('ventanas múltiples, consecutivas y superpuestas: sin reconexiones intermedias falsas', async () => {
    const ctrl = scenarios({
      windows: {
        [CAM7]: [
          { fromTick: 2, toTick: 3 },
          { fromTick: 4, toTick: 5 },
          { fromTick: 9, toTick: 10 },
        ],
        [PC1]: [
          { fromTick: 3, toTick: 6 },
          { fromTick: 5, toTick: 8 },
        ],
      },
    });
    const { values, transitions } = await runTicks(ctrl, 12);
    assert.deepEqual(offlineTicks(values.get(CAM7)!), [2, 3, 4, 5, 9, 10]);
    assert.deepEqual(offlineTicks(values.get(PC1)!), [3, 4, 5, 6, 7, 8]);
    assert.deepEqual(transitions.filter(([id]) => id === CAM7), [
      [CAM7, 'disconnected', 2],
      [CAM7, 'reconnected', 6],
      [CAM7, 'disconnected', 9],
      [CAM7, 'reconnected', 11],
    ]);
    assert.deepEqual(transitions.filter(([id]) => id === PC1), [
      [PC1, 'disconnected', 3],
      [PC1, 'reconnected', 9],
    ]);
  });

  test('compatibilidad: desconexión estática durante toda la ejecución, con una sola transición', async () => {
    const { values, transitions } = await runTicks(scenarios({ disconnectedDevices: new Set([CAM7]) }), 6);
    assert.deepEqual(offlineTicks(values.get(CAM7)!), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(transitions, [[CAM7, 'disconnected', 1]]);
  });

  test('la alta carga estática sigue aplicándose con ventanas activas en otros dispositivos', async () => {
    const ctrl = scenarios({ highCpuDevices: new Set([PC1]), windows: { [CAM7]: [{ fromTick: 1, toTick: 3 }] } });
    const { values } = await runTicks(ctrl, 5);
    for (const v of values.get(PC1)!) assert.ok(v![0] >= 85, `CPU ${v![0]}`);
  });

  test('aislamiento: un rechazo o una excepción en un envío no afecta a los demás', async () => {
    const errors: string[] = [];
    const sender = {
      async send(report: ServerReport): Promise<SendResult> {
        if (report.daemonId === CAM7) throw new Error('fallo inesperado del envío');
        if (report.daemonId === PC1) return { kind: 'unavailable', status: undefined, reason: 'ECONNREFUSED' };
        return ACCEPTED;
      },
    };
    const run = createSimulationTick({
      devices: DEVICES,
      scenarios: scenarios(),
      seed: SEED,
      intervalMs: INTERVAL_MS,
      sender,
      observer: { onDeviceError: (id, error) => errors.push(`${id}: ${(error as Error).message}`) },
    });
    const outcome = await run(1);
    const byId = new Map(outcome.devices.map((d) => [d.deviceId, d]));
    assert.equal(byId.get(CAM7)!.status, 'error');
    const pc1 = byId.get(PC1)!;
    assert.ok(pc1.status === 'sent' && pc1.result.kind === 'unavailable');
    assert.equal(outcome.devices.filter((d) => d.status === 'sent' && d.result.kind === 'accepted').length, 8);
    assert.deepEqual(errors, [`${CAM7}: fallo inesperado del envío`]);
  });

  test('aislamiento: un observador que falla solo afecta a su dispositivo y onDeviceError puede fallar sin romper el tick', async () => {
    const run = createSimulationTick({
      devices: DEVICES,
      scenarios: scenarios(),
      seed: SEED,
      intervalMs: INTERVAL_MS,
      sender: recordingSender(),
      observer: {
        onMetrics: (id) => {
          if (id === PC1) throw new Error('fallo del log');
        },
        onDeviceError: () => {
          throw new Error('fallo del manejador');
        },
      },
    });
    const outcome = await run(1);
    assert.equal(outcome.devices.find((d) => d.deviceId === PC1)!.status, 'error');
    assert.equal(outcome.devices.filter((d) => d.status === 'sent').length, 9);
  });

  test('reproducibilidad: dos ejecuciones con la misma semilla y ventanas son idénticas; otra semilla cambia los valores', async () => {
    const ctrl = scenarios({ windows: { [CAM7]: [{ fromTick: 5, toTick: 10 }] } });
    const a = await runTicks(ctrl, 14);
    const b = await runTicks(ctrl, 14);
    assert.deepEqual(a.values, b.values);
    const c = await runTicks(ctrl, 14, SEED + 1);
    assert.notDeepEqual(c.values.get(PC1), a.values.get(PC1));
  });
});
