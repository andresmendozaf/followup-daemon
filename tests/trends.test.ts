import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { combineScenarios, loadScenarioFile, parseScenarioFile } from '../src/config/scenarioFile.js';
import { DEVICE_PROFILES } from '../src/monitors/deviceProfiles.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { mergeWindows, readScenarioConfig, ScenarioController, type ScenarioConfig } from '../src/monitors/scenarioController.js';
import { generatePlannedMetrics, generateProfiledMetrics } from '../src/monitors/simulatedMetrics.js';
import { trendBaseTenths, trendNoiseSource, trendValueAt, type Trend } from '../src/monitors/trends.js';
import type { SendResult } from '../src/services/reportSender.js';
import { createSimulationTick, metricsPlanAt, trendEdgesAt } from '../src/services/simulationTick.js';
import type { ServerReport } from '../src/types/report.js';
import { createTickRandom } from '../src/utils/seededRandom.js';

const SEED = 12345;
const DEVICES = createDeviceRegistry('tr');
const IDS = new Set(DEVICES.map((d) => d.deviceId));
const PC1 = 'tr-pc-01';
const CAM3 = 'tr-cam-03';
const CAM7 = 'tr-cam-07';
const ACCEPTED: SendResult = { kind: 'accepted', status: 201, outcome: 'created', latest: true };

function trend(partial: Partial<Trend> & Pick<Trend, 'fromTick' | 'toTick' | 'fromValue' | 'toValue'>): Trend {
  return { device: PC1, metric: 'cpu', noise: 0, ...partial };
}

const bases = (t: Trend) => Array.from({ length: t.toTick - t.fromTick + 1 }, (_, i) => trendBaseTenths(t, t.fromTick + i) / 10);

function controller(trends: Trend[], extra: Partial<ScenarioConfig> & { windows?: Record<string, Array<{ fromTick: number; toTick: number }>> } = {}) {
  const byDevice = new Map<string, Trend[]>();
  for (const t of trends) byDevice.set(t.device, [...(byDevice.get(t.device) ?? []), t]);
  return new ScenarioController({
    highCpuDevices: extra.highCpuDevices ?? new Set(),
    highRamDevices: extra.highRamDevices ?? new Set(),
    disconnectedDevices: extra.disconnectedDevices ?? new Set(),
    disconnectionWindows: new Map(Object.entries(extra.windows ?? {}).map(([id, w]) => [id, mergeWindows(w).windows])),
    trends: byDevice,
  });
}

type Values = [number, number, number];

/** Ejecuta los ticks 1..n con el código de producción; null = sin reporte en ese tick. */
async function run(ctrl: ScenarioController, ticks: number, seed = SEED) {
  const edges: string[] = [];
  const reports: ServerReport[] = [];
  const tick = createSimulationTick({
    devices: DEVICES,
    scenarios: ctrl,
    seed,
    intervalMs: 5000,
    sender: { send: async (r: ServerReport) => (reports.push(r), ACCEPTED) },
    observer: { onTrendEdge: (id, e, t) => edges.push(`${id} ${e.trend.metric} ${e.kind} ${t}`) },
  });
  const values = new Map<string, Array<Values | null>>(DEVICES.map((d) => [d.deviceId, []]));
  for (let t = 1; t <= ticks; t++) {
    for (const r of (await tick(t)).devices) {
      values.get(r.deviceId)!.push(r.status === 'sent' ? [r.metrics.cpuUsagePercent, r.metrics.memoryUsagePercent, r.metrics.diskUsagePercent] : null);
    }
  }
  return { values, edges, reports };
}

const column = (list: Array<Values | null>, index: 0 | 1 | 2) => list.map((v) => (v === null ? null : v[index]));

describe('motor de tendencias: interpolación', () => {
  test('ascendente, descendente y sostenida, con valores exactos en los extremos', () => {
    assert.deepEqual(bases(trend({ fromTick: 2, toTick: 6, fromValue: 40, toValue: 80 })), [40, 50, 60, 70, 80]);
    assert.deepEqual(bases(trend({ fromTick: 13, toTick: 17, fromValue: 80, toValue: 40 })), [80, 70, 60, 50, 40]);
    assert.deepEqual(bases(trend({ fromTick: 7, toTick: 10, fromValue: 92.5, toValue: 92.5 })), [92.5, 92.5, 92.5, 92.5]);
  });

  test('redondeo a la décima más cercana con pasos no exactos', () => {
    assert.deepEqual(bases(trend({ fromTick: 1, toTick: 4, fromValue: 0, toValue: 10 })), [0, 3.3, 6.7, 10]);
    assert.deepEqual(bases(trend({ fromTick: 2, toTick: 8, fromValue: 60, toValue: 95 })), [60, 65.8, 71.7, 77.5, 83.3, 89.2, 95]);
    assert.deepEqual(bases(trend({ fromTick: 1, toTick: 3, fromValue: 0.1, toValue: 0 })), [0.1, 0.1, 0]);
  });

  test('ventana de un solo tick y extremos 0 y 100', () => {
    assert.deepEqual(bases(trend({ fromTick: 9, toTick: 9, fromValue: 55.5, toValue: 55.5 })), [55.5]);
    assert.deepEqual(bases(trend({ fromTick: 1, toTick: 2, fromValue: 0, toValue: 100 })), [0, 100]);
  });

  test('fuera de la ventana no hay valor (RangeError)', () => {
    const t = trend({ fromTick: 5, toTick: 6, fromValue: 1, toValue: 2 });
    assert.throws(() => trendBaseTenths(t, 4), RangeError);
    assert.throws(() => trendBaseTenths(t, 7), RangeError);
  });
});

describe('motor de tendencias: ruido', () => {
  test('sin ruido, el valor es exactamente la base', () => {
    const t = trend({ fromTick: 1, toTick: 11, fromValue: 10, toValue: 60 });
    for (let tick = 1; tick <= 11; tick++) assert.equal(trendValueAt(t, tick, SEED), trendBaseTenths(t, tick) / 10);
  });

  test('ruido determinista, dentro de ±noise, con un decimal y que varía entre ticks', () => {
    const t = trend({ fromTick: 1, toTick: 500, fromValue: 50, toValue: 50, noise: 2.5 });
    const values = Array.from({ length: 500 }, (_, i) => trendValueAt(t, i + 1, SEED));
    assert.deepEqual(values, Array.from({ length: 500 }, (_, i) => trendValueAt(t, i + 1, SEED)), 'misma semilla, mismos valores');
    for (const v of values) {
      assert.ok(v >= 47.5 && v <= 52.5, `fuera de ±2.5: ${v}`);
      assert.match(String(v), /^\d{1,3}(\.\d)?$/);
    }
    assert.ok(new Set(values).size > 20, 'el ruido produce valores distintos');
    assert.ok(Math.abs(values.reduce((a, b) => a + b, 0) / values.length - 50) < 0.5, 'centrado en la base');
    assert.notDeepEqual(values.slice(0, 20), Array.from({ length: 20 }, (_, i) => trendValueAt(t, i + 1, SEED + 1)), 'otra semilla, otro ruido');
  });

  test('el ruido usa una fuente propia por (dispositivo, métrica, tick), distinta de la principal', () => {
    const a = trendNoiseSource(SEED, PC1, 'cpu', 3)();
    assert.notEqual(a, trendNoiseSource(SEED, PC1, 'memory', 3)());
    assert.notEqual(a, trendNoiseSource(SEED, 'tr-pc-02', 'cpu', 3)());
    assert.notEqual(a, createTickRandom(SEED, PC1, 3)());
  });

  test('el resultado siempre queda entre 0 y 100', () => {
    const high = trend({ fromTick: 1, toTick: 300, fromValue: 99.5, toValue: 99.5, noise: 20 });
    const low = trend({ fromTick: 1, toTick: 300, fromValue: 0.5, toValue: 0.5, noise: 20 });
    for (let tick = 1; tick <= 300; tick++) {
      const h = trendValueAt(high, tick, SEED);
      const l = trendValueAt(low, tick, SEED);
      assert.ok(h >= 79.5 && h <= 100, `alto: ${h}`);
      assert.ok(l >= 0 && l <= 20.5, `bajo: ${l}`);
    }
  });
});

describe('plan de métricas y precedencia', () => {
  test('un valor fijo consume su valor aleatorio: las otras métricas no cambian', () => {
    const profile = DEVICE_PROFILES.computer;
    for (let tick = 1; tick <= 50; tick++) {
      const normal = generateProfiledMetrics(profile, false, false, createTickRandom(SEED, PC1, tick));
      const fixedCpu = generatePlannedMetrics(profile, { cpu: { kind: 'fixed', value: 99 }, memory: { kind: 'profile' }, disk: { kind: 'profile' } }, createTickRandom(SEED, PC1, tick));
      const fixedDisk = generatePlannedMetrics(profile, { cpu: { kind: 'profile' }, memory: { kind: 'profile' }, disk: { kind: 'fixed', value: 1 } }, createTickRandom(SEED, PC1, tick));
      assert.equal(fixedCpu.cpuUsagePercent, 99);
      assert.equal(fixedCpu.memoryUsagePercent, normal.memoryUsagePercent);
      assert.equal(fixedCpu.diskUsagePercent, normal.diskUsagePercent);
      assert.equal(fixedDisk.diskUsagePercent, 1);
      assert.equal(fixedDisk.cpuUsagePercent, normal.cpuUsagePercent);
    }
  });

  test('carga forzada > tendencia > perfil, por métrica', () => {
    const ctrl = controller(
      [
        trend({ metric: 'cpu', fromTick: 1, toTick: 10, fromValue: 30, toValue: 30 }),
        trend({ metric: 'disk', fromTick: 5, toTick: 6, fromValue: 70, toValue: 70 }),
      ],
      { highCpuDevices: new Set([PC1]) },
    );
    assert.deepEqual(metricsPlanAt(ctrl, PC1, 5, SEED), { cpu: { kind: 'high' }, memory: { kind: 'profile' }, disk: { kind: 'fixed', value: 70 } });
    assert.deepEqual(metricsPlanAt(ctrl, PC1, 7, SEED), { cpu: { kind: 'high' }, memory: { kind: 'profile' }, disk: { kind: 'profile' } });
    const noForce = controller([trend({ metric: 'cpu', fromTick: 1, toTick: 10, fromValue: 30, toValue: 30 })]);
    assert.deepEqual(metricsPlanAt(noForce, PC1, 3, SEED).cpu, { kind: 'fixed', value: 30 });
    assert.deepEqual(metricsPlanAt(noForce, PC1, 11, SEED).cpu, { kind: 'profile' }, 'después de la tendencia, perfil');
    assert.deepEqual(metricsPlanAt(noForce, 'tr-pc-02', 3, SEED).cpu, { kind: 'profile' }, 'otro dispositivo, perfil');
  });

  test('bordes: inicio y fin, incluidas tendencias consecutivas', () => {
    const ctrl = controller([
      trend({ fromTick: 2, toTick: 4, fromValue: 10, toValue: 30 }),
      trend({ fromTick: 5, toTick: 6, fromValue: 30, toValue: 30 }),
      trend({ metric: 'disk', fromTick: 2, toTick: 2, fromValue: 50, toValue: 50 }),
    ]);
    const at = (tick: number) => trendEdgesAt(ctrl, PC1, tick).map((e) => `${e.trend.metric} ${e.kind} ${e.trend.fromTick}`);
    assert.deepEqual(at(1), []);
    assert.deepEqual(at(2), ['cpu started 2', 'disk started 2']);
    assert.deepEqual(at(3), ['disk ended 2']);
    assert.deepEqual(at(5), ['cpu ended 2', 'cpu started 5']);
    assert.deepEqual(at(7), ['cpu ended 5']);
    assert.deepEqual(at(8), []);
  });
});

describe('SCENARIO_FILE: sección trends', () => {
  const parse = (trends: unknown) => parseScenarioFile(JSON.stringify({ version: 1, trends }), '/x.json', IDS);
  const issues = (trends: unknown) => {
    const result = parse(trends);
    assert.equal(result.file, undefined);
    return result.issues;
  };
  const ok = { device: PC1, metric: 'cpu', fromTick: 2, toTick: 6, fromValue: 40, toValue: 80 };

  test('tendencia válida, con y sin ruido; métricas simultáneas y dispositivos distintos en los mismos ticks', () => {
    const { file, issues: problems } = parse([
      ok,
      { ...ok, metric: 'disk', noise: 1.5 },
      { ...ok, metric: 'memory', fromValue: 50, toValue: 50 },
      { ...ok, device: CAM3 },
      { ...ok, fromTick: 7, toTick: 9, fromValue: 80, toValue: 80 },
    ]);
    assert.deepEqual(problems, []);
    assert.equal(file!.trends.length, 5);
    assert.deepEqual(file!.trends[0], { ...ok, noise: 0 });
    assert.equal(file!.trends[1]!.noise, 1.5);
  });

  test('errores de estructura y de cada campo', () => {
    assert.match(issues({})[0]!, /^trends: debe ser un arreglo/);
    assert.match(issues([3])[0]!, /^trends\[0\]: debe ser un objeto/);
    assert.match(issues([{ ...ok, extra: 1 }])[0]!, /campo no admitido "extra"/);
    assert.match(issues([{ ...ok, device: 'tr-cam-09' }])[0]!, /\.device: el dispositivo "tr-cam-09" no existe/);
    assert.match(issues([{ ...ok, metric: 'ram' }])[0]!, /\.metric: debe ser uno de: cpu, memory, disk/);
    for (const value of [-1, 100.1, 50.25, '50', null, Number.NaN]) {
      assert.match(issues([{ ...ok, fromValue: value }])[0]!, /\.fromValue: debe ser un número entre 0 y 100 con un decimal/, String(value));
    }
    assert.match(issues([{ ...ok, toValue: undefined }])[0]!, /\.toValue: debe ser un número/);
    for (const noise of [-0.5, 20.1, 1.25, null, '1']) {
      assert.match(issues([{ ...ok, noise }])[0]!, /\.noise: debe ser un número entre 0 y 20/, String(noise));
    }
    assert.match(issues([{ ...ok, fromTick: 0 }])[0]!, /\.fromTick: debe ser un entero mayor o igual que 1/);
    assert.match(issues([{ ...ok, fromTick: 7, toTick: 6 }])[0]!, /fromTick \(7\) no puede ser mayor que toTick \(6\)/);
    assert.match(issues([{ ...ok, fromTick: 6, toTick: 6 }])[0]!, /un solo tick \(6\) debe tener fromValue igual a toValue/);
  });

  test('rechaza superposiciones en el mismo dispositivo y métrica; admite consecutivas', () => {
    const overlap = issues([ok, { ...ok, fromTick: 6, toTick: 8 }]);
    assert.equal(overlap.length, 1);
    assert.match(overlap[0]!, /^trends\[0\] y trends\[1\]: se superponen en tr-pc-01 \(CPU, ticks 2–6 y 6–8\)/);
    assert.equal(issues([ok, { ...ok, fromTick: 3, toTick: 4 }]).length, 1, 'contenida');
    assert.deepEqual(parse([ok, { ...ok, fromTick: 7, toTick: 8 }]).issues, [], 'consecutivas');
  });

  test('compatibilidad: un archivo de EA3-D3 (sin trends) sigue siendo válido y sin tendencias', () => {
    const { file, issues: problems } = parseScenarioFile(
      JSON.stringify({ version: 1, seed: 1, disconnections: [{ device: CAM7, fromTick: 5, toTick: 10 }] }),
      '/x.json',
      IDS,
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(file!.trends, []);
  });

  test('precedencia al combinar: la carga forzada y la desconexión estática anulan la tendencia con aviso', () => {
    const { file } = parse([
      ok,
      { ...ok, metric: 'disk' },
      { ...ok, device: CAM3, metric: 'memory' },
      { ...ok, device: CAM7 },
    ]);
    const env = readScenarioConfig({
      SCENARIO_HIGH_CPU_DEVICES: PC1,
      SCENARIO_HIGH_RAM_DEVICES: CAM3,
      SCENARIO_DISCONNECTED_DEVICES: CAM7,
    });
    const { config, warnings } = combineScenarios(env, file!);
    assert.deepEqual(config.trends?.get(PC1)?.map((t) => t.metric), ['disk'], 'solo se conserva el disco de pc-01');
    assert.equal(config.trends?.has(CAM3), false);
    assert.equal(config.trends?.has(CAM7), false);
    assert.equal(warnings.length, 3);
    assert.match(warnings.join('\n'), /SCENARIO_HIGH_CPU_DEVICES fuerza la CPU/);
    assert.match(warnings.join('\n'), /SCENARIO_HIGH_RAM_DEVICES fuerza la RAM/);
    assert.match(warnings.join('\n'), /SCENARIO_DISCONNECTED_DEVICES lo desconecta/);
  });

  test('el ejemplo scenarios/tendencias-cpu-disco.json es válido con el DAEMON_ID predeterminado', () => {
    const ids = new Set(createDeviceRegistry('followup-local-01').map((d) => d.deviceId));
    const file = loadScenarioFile('scenarios/tendencias-cpu-disco.json', ids);
    assert.equal(file.trends.length, 5);
    assert.deepEqual(file.warnings, []);
  });
});

describe('tendencias en el tick de producción', () => {
  const cpuRise = trend({ fromTick: 2, toTick: 6, fromValue: 40, toValue: 80 });
  const cpuHold = trend({ fromTick: 7, toTick: 12, fromValue: 92, toValue: 92, noise: 1.5 });
  const cpuFall = trend({ fromTick: 13, toTick: 17, fromValue: 80, toValue: 40 });
  const diskRise = trend({ metric: 'disk', fromTick: 2, toTick: 8, fromValue: 60, toValue: 95 });

  test('subida, meseta con ruido y bajada: valores exactos y la meseta queda siempre sobre 85', async () => {
    const { values } = await run(controller([cpuRise, cpuHold, cpuFall]), 20);
    const cpu = column(values.get(PC1)!, 0);
    assert.deepEqual(cpu.slice(1, 6), [40, 50, 60, 70, 80]);
    for (const v of cpu.slice(6, 12)) assert.ok(v! >= 90.5 && v! <= 93.5, `meseta ${v}`);
    assert.deepEqual(cpu.slice(12, 17), [80, 70, 60, 50, 40]);
    const profile = DEVICE_PROFILES.computer.cpu;
    for (const v of [cpu[0], ...cpu.slice(17)]) assert.ok(v! >= profile.min && v! <= profile.max, 'antes y después: perfil');
  });

  test('independencia: otras métricas del dispositivo y otros dispositivos no cambian', async () => {
    const withTrends = await run(controller([cpuRise, cpuHold, cpuFall, { ...diskRise, device: CAM3 }]), 20);
    const without = await run(controller([]), 20);
    assert.deepEqual(column(withTrends.values.get(PC1)!, 1), column(without.values.get(PC1)!, 1), 'RAM de pc-01');
    assert.deepEqual(column(withTrends.values.get(PC1)!, 2), column(without.values.get(PC1)!, 2), 'disco de pc-01');
    assert.deepEqual(column(withTrends.values.get(CAM3)!, 0), column(without.values.get(CAM3)!, 0), 'CPU de cam-03');
    for (const device of DEVICES) {
      if (device.deviceId === PC1 || device.deviceId === CAM3) continue;
      assert.deepEqual(withTrends.values.get(device.deviceId), without.values.get(device.deviceId), device.deviceId);
    }
    // Después de la tendencia, la CPU de pc-01 vuelve exactamente a los valores del perfil.
    assert.deepEqual(column(withTrends.values.get(PC1)!, 0).slice(17), column(without.values.get(PC1)!, 0).slice(17));
  });

  test('tendencias simultáneas en CPU y disco del mismo dispositivo', async () => {
    const { values } = await run(controller([cpuRise, { ...diskRise, device: PC1 }]), 8);
    const pc = values.get(PC1)!;
    assert.deepEqual(column(pc, 0).slice(1, 6), [40, 50, 60, 70, 80]);
    assert.deepEqual(column(pc, 2).slice(1, 8), [60, 65.8, 71.7, 77.5, 83.3, 89.2, 95]);
  });

  test('desconexión durante una tendencia: no envía y al volver retoma el valor del tick actual', async () => {
    const { values } = await run(controller([cpuRise, cpuHold, cpuFall], { windows: { [PC1]: [{ fromTick: 4, toTick: 9 }] } }), 14);
    const cpu = column(values.get(PC1)!, 0);
    assert.deepEqual(cpu.slice(3, 9), [null, null, null, null, null, null]);
    assert.equal(cpu[9], trendValueAt(cpuHold, 10, SEED), 'tick 10: valor de la meseta en el tick 10, sin reiniciar');
    assert.equal(cpu[12], 80, 'tick 13: inicio de la bajada');
  });

  test('la carga forzada prevalece sobre una tendencia que llegara sin combinar', async () => {
    const { values } = await run(controller([trend({ fromTick: 1, toTick: 5, fromValue: 10, toValue: 10 })], { highCpuDevices: new Set([PC1]) }), 5);
    for (const v of column(values.get(PC1)!, 0)) assert.ok(v! >= 85);
  });

  test('los bordes de las tendencias se informan una vez y los reportes conservan el contrato', async () => {
    const { edges, reports } = await run(controller([cpuRise, cpuHold, cpuFall]), 20);
    assert.deepEqual(edges, [
      `${PC1} cpu started 2`,
      `${PC1} cpu ended 7`,
      `${PC1} cpu started 7`,
      `${PC1} cpu ended 13`,
      `${PC1} cpu started 13`,
      `${PC1} cpu ended 18`,
    ]);
    for (const r of reports) {
      assert.deepEqual(Object.keys(r).sort(), ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt']);
      assert.deepEqual(Object.keys(r.resources).sort(), ['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp']);
    }
  });

  test('reproducibilidad: misma semilla, mismos valores; otra semilla cambia el ruido y el perfil', async () => {
    const ctrl = controller([cpuRise, cpuHold, cpuFall, { ...diskRise, device: CAM3, noise: 2 }]);
    const a = await run(ctrl, 20);
    const b = await run(ctrl, 20);
    assert.deepEqual(a.values, b.values);
    const c = await run(ctrl, 20, SEED + 1);
    assert.deepEqual(column(c.values.get(PC1)!, 0).slice(1, 6), [40, 50, 60, 70, 80], 'sin ruido, la base no depende de la semilla');
    assert.notDeepEqual(column(c.values.get(PC1)!, 0).slice(6, 12), column(a.values.get(PC1)!, 0).slice(6, 12));
  });

  test('valores siempre en 0–100 con perfiles y tendencias extremas', async () => {
    const extremes = controller([
      trend({ fromTick: 1, toTick: 10, fromValue: 0, toValue: 100, noise: 20 }),
      trend({ metric: 'disk', fromTick: 1, toTick: 10, fromValue: 100, toValue: 0, noise: 20 }),
    ]);
    const { values } = await run(extremes, 12);
    for (const list of values.values()) {
      for (const v of list) for (const x of v!) assert.ok(x >= 0 && x <= 100, `${x}`);
    }
  });
});
