import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiKey } from '../src/config/index.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { ScenarioController } from '../src/monitors/scenarioController.js';
import type { SimulatedDevice } from '../src/types/device.js';
import { ReportSender } from '../src/services/reportSender.js';
import { createSimulationTick } from '../src/services/simulationTick.js';
import type { SystemMetrics } from '../src/types/metrics.js';
import { resolveSimulationSeed } from '../src/utils/seededRandom.js';

const PREFIX = 'tick-test';
const KEY = new ApiKey('test-key_0123456789abcdefghijklmnopqrstuv');
const INTERVAL_MS = 30_000;

/**
 * Resultado de un tick ejecutado con el código de producción (createSimulationTick, el mismo
 * que usa src/index.ts) y un ReportSender real con fetch simulado.
 */
interface TickResult {
  /** Dispositivos cuyo envío fue aceptado (HTTP 201/200). */
  sentDeviceIds: string[];
  /** Dispositivos omitidos por estar desconectados según el escenario. */
  skippedDeviceIds: string[];
  /** Dispositivos cuyos envíos resultaron en unavailable (error de red, 5xx). */
  unavailableDeviceIds: string[];
  /** CPU del reporte enviado, indexado por deviceId. */
  cpuByDevice: Map<string, number>;
  /** RAM del reporte enviado, indexado por deviceId. */
  ramByDevice: Map<string, number>;
  /** Métricas generadas (enviadas o no), indexadas por deviceId. */
  metricsByDevice: Map<string, SystemMetrics>;
}

/** Semilla y tick para generar métricas reproducibles, como en el Daemon. */
interface SeededTick {
  seed: number;
  tick: number;
}

async function runTick(
  devices: SimulatedDevice[],
  controller: ScenarioController,
  fetchImpl: typeof fetch,
  seeded?: SeededTick,
): Promise<TickResult> {
  const sentDeviceIds: string[] = [];
  const skippedDeviceIds: string[] = [];
  const unavailableDeviceIds: string[] = [];
  const cpuByDevice = new Map<string, number>();
  const ramByDevice = new Map<string, number>();
  const metricsByDevice = new Map<string, SystemMetrics>();

  const sender = new ReportSender({ apiBaseUrl: 'http://127.0.0.1:3001', apiKey: KEY, timeoutMs: 1000, fetch: fetchImpl });
  // Sin semilla explícita se usa una aleatoria, como hace el Daemon cuando no se configura.
  const seed = seeded?.seed ?? resolveSimulationSeed(undefined).seed;
  const runTickTask = createSimulationTick({ devices, scenarios: controller, seed, intervalMs: INTERVAL_MS, sender });

  const outcome = await runTickTask(seeded?.tick ?? 1);
  for (const device of outcome.devices) {
    if (device.status === 'offline') {
      skippedDeviceIds.push(device.deviceId);
    } else if (device.status === 'sent') {
      metricsByDevice.set(device.deviceId, device.metrics);
      if (device.result.kind === 'accepted') {
        sentDeviceIds.push(device.deviceId);
        cpuByDevice.set(device.deviceId, device.metrics.cpuUsagePercent);
        ramByDevice.set(device.deviceId, device.metrics.memoryUsagePercent);
      } else {
        unavailableDeviceIds.push(device.deviceId);
      }
    }
  }

  return { sentDeviceIds, skippedDeviceIds, unavailableDeviceIds, cpuByDevice, ramByDevice, metricsByDevice };
}

/** fetch que responde 201 para cualquier petición. */
function okFetch(): typeof fetch {
  return async () => new Response(JSON.stringify({ latest: true }), { status: 201 });
}

/** fetch que falla con ECONNREFUSED para un dispositivo específico y acepta los demás. */
function failForDevice(failId: string): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { daemonId: string };
    if (body.daemonId === failId) {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    }
    return new Response(JSON.stringify({ latest: true }), { status: 201 });
  };
}

const noScenario = new ScenarioController({
  highCpuDevices: new Set(),
  highRamDevices: new Set(),
  disconnectedDevices: new Set(),
});

describe('tarea de monitoreo multi-dispositivo', () => {
  test('envía exactamente 10 reportes cuando todos los dispositivos están conectados', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const { sentDeviceIds, skippedDeviceIds } = await runTick(devices, noScenario, okFetch());
    assert.equal(sentDeviceIds.length, 10);
    assert.equal(skippedDeviceIds.length, 0);
  });

  test('los 10 daemonId enviados son únicos', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const { sentDeviceIds } = await runTick(devices, noScenario, okFetch());
    const unique = new Set(sentDeviceIds);
    assert.equal(unique.size, 10);
  });

  test('cada daemonId enviado corresponde a un dispositivo registrado', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const registeredIds = new Set(devices.map((d) => d.deviceId));
    const { sentDeviceIds } = await runTick(devices, noScenario, okFetch());
    for (const id of sentDeviceIds) {
      assert.ok(registeredIds.has(id), `ID no registrado en el Daemon: ${id}`);
    }
  });

  test('un dispositivo desconectado se omite y los 9 restantes envían', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const disconnectedId = devices[0].deviceId;
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([disconnectedId]),
    });
    const { sentDeviceIds, skippedDeviceIds } = await runTick(devices, ctrl, okFetch());
    assert.equal(sentDeviceIds.length, 9);
    assert.equal(skippedDeviceIds.length, 1);
    assert.ok(skippedDeviceIds.includes(disconnectedId));
    assert.ok(!sentDeviceIds.includes(disconnectedId));
  });

  test('dos dispositivos desconectados simultáneamente: se envían solo 8', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([devices[0].deviceId, devices[2].deviceId]),
    });
    const { sentDeviceIds, skippedDeviceIds } = await runTick(devices, ctrl, okFetch());
    assert.equal(sentDeviceIds.length, 8);
    assert.equal(skippedDeviceIds.length, 2);
  });

  test('escenario highCpu: las métricas enviadas tienen CPU ≥ 85%', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[0].deviceId;
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([targetId]),
      highRamDevices: new Set(),
      disconnectedDevices: new Set(),
    });
    const { cpuByDevice } = await runTick(devices, ctrl, okFetch());
    const cpu = cpuByDevice.get(targetId);
    assert.ok(cpu !== undefined, 'el dispositivo debería haber enviado');
    assert.ok(cpu >= 85, `CPU esperada ≥ 85, obtenida ${cpu}`);
  });

  test('escenario highRam: las métricas enviadas tienen RAM ≥ 85%', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[3].deviceId;
    const ctrl = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set([targetId]),
      disconnectedDevices: new Set(),
    });
    const { ramByDevice } = await runTick(devices, ctrl, okFetch());
    const ram = ramByDevice.get(targetId);
    assert.ok(ram !== undefined, 'el dispositivo debería haber enviado');
    assert.ok(ram >= 85, `RAM esperada ≥ 85, obtenida ${ram}`);
  });

  test('un fallo de red en un dispositivo no afecta a los demás (Promise.allSettled)', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const failId = devices[1].deviceId;
    const { sentDeviceIds, unavailableDeviceIds } = await runTick(devices, noScenario, failForDevice(failId));
    assert.equal(sentDeviceIds.length, 9, 'los 9 dispositivos restantes deben haber enviado');
    assert.equal(unavailableDeviceIds.length, 1, 'exactamente 1 dispositivo debe haber fallado');
    assert.ok(unavailableDeviceIds.includes(failId));
    assert.ok(!sentDeviceIds.includes(failId));
  });

  test('los reportes de los computadores usan daemonId con sufijo -pc-01 / -pc-02', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const { sentDeviceIds } = await runTick(devices, noScenario, okFetch());
    const pcIds = sentDeviceIds.filter((id) => id.includes('-pc-'));
    assert.equal(pcIds.length, 2, 'deben enviarse reportes de exactamente 2 computadores');
    assert.ok(pcIds.some((id) => id.endsWith('-pc-01')));
    assert.ok(pcIds.some((id) => id.endsWith('-pc-02')));
  });

  test('los reportes de las cámaras usan daemonId con sufijo -cam-01 … -cam-08', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const { sentDeviceIds } = await runTick(devices, noScenario, okFetch());
    const camIds = sentDeviceIds.filter((id) => id.includes('-cam-'));
    assert.equal(camIds.length, 8, 'deben enviarse reportes de exactamente 8 cámaras');
    for (let i = 1; i <= 8; i++) {
      const suffix = `-cam-0${i}`;
      assert.ok(camIds.some((id) => id.endsWith(suffix)), `falta el reporte de ${suffix}`);
    }
  });

  test('reconexión: dispositivo desconectado vuelve a enviar al actualizar el escenario', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[0].deviceId;

    // Tick 1: dispositivo desconectado → no envía.
    const ctrlOff = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([targetId]),
    });
    const tick1 = await runTick(devices, ctrlOff, okFetch());
    assert.ok(tick1.skippedDeviceIds.includes(targetId), 'tick 1: debe estar omitido');
    assert.ok(!tick1.sentDeviceIds.includes(targetId), 'tick 1: no debe haber enviado');

    // Tick 2: escenario actualizado sin la desconexión → vuelve a enviar.
    const ctrlOn = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set(),
    });
    const tick2 = await runTick(devices, ctrlOn, okFetch());
    assert.ok(tick2.sentDeviceIds.includes(targetId), 'tick 2: debe haber reenviado');
    assert.ok(!tick2.skippedDeviceIds.includes(targetId), 'tick 2: no debe estar omitido');
  });

  test('RF_05: escenario de alta carga persiste en tres ticks consecutivos del ciclo', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[0].deviceId;
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([targetId]),
      highRamDevices: new Set([targetId]),
      disconnectedDevices: new Set(),
    });

    for (let tick = 0; tick < 3; tick++) {
      const { cpuByDevice, ramByDevice } = await runTick(devices, ctrl, okFetch());
      const cpu = cpuByDevice.get(targetId);
      const ram = ramByDevice.get(targetId);
      assert.ok(cpu !== undefined, `tick ${tick}: el dispositivo no envió`);
      assert.ok(cpu >= 85, `tick ${tick}: CPU esperada ≥ 85, obtenida ${cpu}`);
      assert.ok(ram !== undefined, `tick ${tick}: el dispositivo no envió RAM`);
      assert.ok(ram >= 85, `tick ${tick}: RAM esperada ≥ 85, obtenida ${ram}`);
    }
  });

  test('escenarios distintos en dispositivos distintos se aplican de forma independiente', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const highCpuId = devices[0].deviceId;
    const highRamId = devices[2].deviceId;
    const disconnectedId = devices[4].deviceId;

    const ctrl = new ScenarioController({
      highCpuDevices: new Set([highCpuId]),
      highRamDevices: new Set([highRamId]),
      disconnectedDevices: new Set([disconnectedId]),
    });

    const { sentDeviceIds, skippedDeviceIds, cpuByDevice, ramByDevice } = await runTick(devices, ctrl, okFetch());

    assert.equal(sentDeviceIds.length, 9);
    assert.equal(skippedDeviceIds.length, 1);
    assert.ok((cpuByDevice.get(highCpuId) ?? 0) >= 85, 'highCpuId debe tener CPU ≥ 85%');
    assert.ok((ramByDevice.get(highRamId) ?? 0) >= 85, 'highRamId debe tener RAM ≥ 85%');
  });
});

// Valores reproducibles (sin timestamp) de los dispositivos que generaron métricas en un tick.
function reproducibleValues(result: TickResult): Map<string, [number, number, number]> {
  return new Map(
    [...result.metricsByDevice].map(([id, m]) => [id, [m.cpuUsagePercent, m.memoryUsagePercent, m.diskUsagePercent]]),
  );
}

/** fetch que responde 201 y guarda el cuerpo de cada petición. */
function recordingFetch(bodies: unknown[]): typeof fetch {
  return async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ latest: true }), { status: 201 });
  };
}

describe('tarea de monitoreo multi-dispositivo con semilla', () => {
  const SEED = 2026;

  test('dos ejecuciones con la misma semilla generan los mismos valores en cada tick', async () => {
    const devices = createDeviceRegistry(PREFIX);
    for (let tick = 1; tick <= 5; tick++) {
      const first = await runTick(devices, noScenario, okFetch(), { seed: SEED, tick });
      const second = await runTick(devices, noScenario, okFetch(), { seed: SEED, tick });
      assert.equal(first.metricsByDevice.size, 10);
      assert.deepEqual(reproducibleValues(second), reproducibleValues(first), `tick ${tick}`);
    }
  });

  test('una semilla distinta genera valores distintos', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const a = await runTick(devices, noScenario, okFetch(), { seed: SEED, tick: 1 });
    const b = await runTick(devices, noScenario, okFetch(), { seed: SEED + 1, tick: 1 });
    assert.notDeepEqual(reproducibleValues(b), reproducibleValues(a));
  });

  test('con un dispositivo desconectado o con fallo de red, los otros 9 generan los mismos valores', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[8].deviceId; // cam-07
    const ctrlOff = new ScenarioController({
      highCpuDevices: new Set(),
      highRamDevices: new Set(),
      disconnectedDevices: new Set([targetId]),
    });

    for (let tick = 1; tick <= 5; tick++) {
      const full = reproducibleValues(await runTick(devices, noScenario, okFetch(), { seed: SEED, tick }));
      const disconnected = reproducibleValues(await runTick(devices, ctrlOff, okFetch(), { seed: SEED, tick }));
      const failing = reproducibleValues(await runTick(devices, noScenario, failForDevice(targetId), { seed: SEED, tick }));

      assert.ok(!disconnected.has(targetId), 'el dispositivo desconectado no genera métricas');
      full.delete(targetId);
      failing.delete(targetId);
      assert.deepEqual(disconnected, full, `tick ${tick}: desconexión de cam-07`);
      assert.deepEqual(failing, full, `tick ${tick}: fallo de red de cam-07`);
    }
  });

  test('con semilla, el payload conserva el contrato ServerReport v1 y timestamps reales', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const bodies: unknown[] = [];
    const before = Date.now();
    await runTick(devices, noScenario, recordingFetch(bodies), { seed: SEED, tick: 1 });
    const after = Date.now();

    assert.equal(bodies.length, 10);
    for (const body of bodies) {
      const report = body as Record<string, unknown>;
      assert.deepEqual(Object.keys(report).sort(), ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt']);
      assert.equal(report['schemaVersion'], 1);
      assert.equal(report['intervalMs'], INTERVAL_MS);
      const resources = report['resources'] as Record<string, unknown>;
      assert.deepEqual(Object.keys(resources).sort(), [
        'cpuUsagePercent',
        'diskUsagePercent',
        'memoryUsagePercent',
        'timestamp',
      ]);
      const timestamp = Date.parse(String(resources['timestamp']));
      assert.ok(timestamp >= before && timestamp <= after, 'el timestamp es la hora real de la muestra');
      assert.ok(Date.parse(String(report['sentAt'])) >= timestamp, 'sentAt nunca es anterior a timestamp');
    }
  });

  test('los escenarios de alta carga siguen aplicándose con semilla', async () => {
    const devices = createDeviceRegistry(PREFIX);
    const targetId = devices[0].deviceId;
    const ctrl = new ScenarioController({
      highCpuDevices: new Set([targetId]),
      highRamDevices: new Set([targetId]),
      disconnectedDevices: new Set(),
    });
    for (let tick = 1; tick <= 20; tick++) {
      const { cpuByDevice, ramByDevice } = await runTick(devices, ctrl, okFetch(), { seed: SEED, tick });
      assert.ok(cpuByDevice.get(targetId)! >= 85, `tick ${tick}: CPU`);
      assert.ok(ramByDevice.get(targetId)! >= 85, `tick ${tick}: RAM`);
    }
  });
});
