// Demostración de integración de EA3-D4: tendencias graduales contra el motor real de alertas de followup-api.
//
// - Usa el escenario de ejemplo scenarios/tendencias-cpu-disco.json (con "anomalies": { "rate": 0 }: las
//   anomalías automáticas se desactivan para aislar las tendencias), con DAEMON_ID=trend en lugar de
//   followup-local-01 (archivo temporal, se borra al terminar):
//     pc-01  CPU:   sube 40 → 80 (ticks 2–6), se mantiene en 92 ± 1,5 (7–12) y baja 80 → 40 (13–17).
//     cam-03 Disco: crece 60 → 95 (2–8) y se mantiene en 95 ± 1 (9–20).
// - Inicia una instancia AISLADA de la API (STORAGE=memory, 127.0.0.1, puerto libre) con la configuración
//   de alertas fijada explícitamente en sus valores predeterminados: umbrales 85/85/90, abrir tras 5 muestras
//   elevadas, resolver tras 3 normales, barrido cada 15 s. Sin PostgreSQL y sin leer ni modificar .env.
// - Calcula con el código compilado del Daemon los valores esperados de cada dispositivo y tick, y con la
//   regla de la API los ticks en que debe abrirse y resolverse cada alerta. El diseño deja margen: la meseta
//   (≥ 90,5) y el disco (≥ 94) quedan siempre sobre el umbral aunque haya ruido, y la subida y la bajada de
//   CPU (≤ 80) siempre debajo.
// - Evalúa los ticks 1–18 y detiene ambos procesos al terminar, también si algo falla.
//
// Uso:  npm run demo:trends
//       node scripts/trends-demo.mjs [--api-dir ../followup-api]   (requiere npm run build previo)
// Tarda unos 95 s (18 ticks de 5 s). Termina con código 0 si todo se cumple y 1 si algo falla.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ALERT_KIND,
  alertReference,
  apiAlertEnv,
  apiDirFromArgs,
  METRICS,
  modelAlerts,
  baseEnv,
  createDaemonLogReader,
  daemonEntry,
  getJson,
  importDist,
  isStopped,
  keepAwake,
  maxTickGap,
  projectDir,
  range,
  requireBuilds,
  sleep,
  startIsolatedApi,
  startProcess,
  stopProcess,
  testKey,
} from './lib/demo-utils.mjs';

const apiDir = apiDirFromArgs();
const apiEntry = requireBuilds(apiDir);

const PREFIX = 'trend';
const PC_01 = `${PREFIX}-pc-01`;
const CAM_03 = `${PREFIX}-cam-03`;
const INTERVAL_MS = 5000;
const LAST_TICK = 18;
const POLL_MS = 1000;
// Configuración de alertas: referencia única del Daemon compilado (valores predeterminados de la API),
// fijada explícitamente en la instancia aislada.
const ALERTS = await alertReference();
const API_ALERT_ENV = apiAlertEnv(ALERTS);

// ── Escenario: el ejemplo del repositorio con el prefijo de la demostración ─────
const example = readFileSync(join(projectDir, 'scenarios', 'tendencias-cpu-disco.json'), 'utf8');
const scenarioJson = example.replaceAll('followup-local-01-', `${PREFIX}-`);
const scenario = JSON.parse(scenarioJson);
const SEED = scenario.seed;
const tempDir = mkdtempSync(join(tmpdir(), 'followup-trends-'));
const scenarioPath = join(tempDir, 'tendencias.json');
writeFileSync(scenarioPath, scenarioJson);

// ── Modelo: valores esperados con el código de producción compilado ─────────────
const { createTickRandom } = await importDist('utils/seededRandom.js');
const { generatePlannedMetrics, generateProfiledMetrics } = await importDist('monitors/simulatedMetrics.js');
const { profileFor } = await importDist('monitors/deviceProfiles.js');
const { createDeviceRegistry } = await importDist('monitors/deviceRegistry.js');
const { ScenarioController } = await importDist('monitors/scenarioController.js');
const { metricsPlanAt } = await importDist('services/simulationTick.js');

const DEVICES = createDeviceRegistry(PREFIX);
const trendsByDevice = new Map();
for (const t of scenario.trends) trendsByDevice.set(t.device, [...(trendsByDevice.get(t.device) ?? []), { noise: 0, ...t }]);
const controller = new ScenarioController({
  highCpuDevices: new Set(),
  highRamDevices: new Set(),
  disconnectedDevices: new Set(),
  disconnectionWindows: new Map(),
  trends: trendsByDevice,
});
const valuesOf = (m) => [m.cpuUsagePercent, m.memoryUsagePercent, m.diskUsagePercent];
const expected = new Map(); // deviceId → [[cpu, ram, disco] por tick]
const profileOnly = new Map(); // deviceId → valores sin tendencias (para comprobar independencia)
for (const device of DEVICES) {
  expected.set(device.deviceId, range(1, LAST_TICK).map((tick) =>
    valuesOf(generatePlannedMetrics(profileFor(device.deviceType), metricsPlanAt(controller, device.deviceId, tick, SEED), createTickRandom(SEED, device.deviceId, tick)))));
  profileOnly.set(device.deviceId, range(1, LAST_TICK).map((tick) =>
    valuesOf(generateProfiledMetrics(profileFor(device.deviceType), false, false, createTickRandom(SEED, device.deviceId, tick)))));
}

// Regla de la API (anomaly-rules): abrir con N muestras consecutivas ≥ umbral, resolver con M consecutivas < umbral.
const plannedAlerts = [];
for (const device of DEVICES) {
  METRICS.forEach((metric, index) => {
    const series = expected.get(device.deviceId).map((v) => v[index]);
    for (const event of modelAlerts(series, ALERTS[metric], ALERTS.open, ALERTS.resolve)) plannedAlerts.push({ device: device.deviceId, metric, ...event });
  });
}

// ── Ejecución ──────────────────────────────────────────────────────────────────
const log = createDaemonLogReader();
const lastPollByTick = new Map();
const key = testKey();
let api;
let daemon;
let finalServers;
let finalAlerts;
let failure;

const awake = keepAwake();
try {
  api = await startIsolatedApi(apiDir, apiEntry, key, API_ALERT_ENV);
  console.log(`API aislada: ${apiEntry}`);
  console.log(`  STORAGE=memory · ${api.base} · umbrales ${ALERTS.cpu}/${ALERTS.memory}/${ALERTS.disk} · abrir tras ${ALERTS.open} · resolver tras ${ALERTS.resolve} · barrido ${ALERTS.sweepMs} ms (explícitos)`);
  console.log(`Daemon: DAEMON_ID=${PREFIX}, MONITOR_INTERVAL_MS=${INTERVAL_MS}, SCENARIO_FILE = scenarios/tendencias-cpu-disco.json (semilla ${SEED})`);
  console.log('Alertas esperadas según el modelo:');
  for (const a of plannedAlerts) {
    console.log(`  ${a.device} ${ALERT_KIND[a.metric]}: se abre en el tick ${a.openTick}${a.resolveTick ? `, se resuelve en el tick ${a.resolveTick}` : ', sigue activa'}`);
  }
  console.log(`Se evalúan los ticks 1–${LAST_TICK}…\n`);

  daemon = startProcess(
    daemonEntry,
    projectDir,
    {
      ...baseEnv(),
      DAEMON_ID: PREFIX,
      DAEMON_API_KEY: key,
      API_BASE_URL: api.base,
      MONITOR_INTERVAL_MS: String(INTERVAL_MS),
      SIMULATION_MODE: 'true',
      SCENARIO_FILE: scenarioPath,
      LOG_LEVEL: 'debug',
    },
    log.onLine,
  );

  const deadline = Date.now() + (LAST_TICK + 4) * (INTERVAL_MS + 1000);
  while (log.currentTick <= LAST_TICK && Date.now() < deadline && !isStopped(daemon)) {
    await sleep(POLL_MS);
    try {
      const servers = await getJson(api.base, '/api/v1/servers');
      const alerts = await getJson(api.base, '/api/v1/alerts?limit=500');
      const status = (device, kind) => alerts.alerts.find((a) => a.daemonId === device && a.kind === kind)?.status ?? '-';
      lastPollByTick.set(log.currentTick, { cpu: status(PC_01, 'cpu_high'), disk: status(CAM_03, 'disk_high') });
      finalServers = servers;
      finalAlerts = alerts;
    } catch (error) {
      console.log(`  consulta fallida: ${error.message}`);
    }
  }
} catch (error) {
  failure = error;
} finally {
  await awake.stop();
  await stopProcess(daemon);
  await stopProcess(api?.proc);
  rmSync(tempDir, { recursive: true, force: true });
}

if (failure !== undefined) {
  console.error(`\nLa demostración no pudo completarse: ${failure.message}`);
  process.exit(1);
}

// ── Evolución observada ────────────────────────────────────────────────────────
const logged = (device, tick) => log.logged.get(device)?.get(tick);
console.log('Tick | pc-01 CPU      | alerta cpu_high (API) | cam-03 Disco   | alerta disk_high (API)');
for (const tick of range(1, LAST_TICK)) {
  const cpu = logged(PC_01, tick)?.[0];
  const disk = logged(CAM_03, tick)?.[2];
  const poll = lastPollByTick.get(tick) ?? { cpu: '?', disk: '?' };
  const mark = (v, thr) => (v === undefined ? '  ?' : `${v.toFixed(1).padStart(5)}${v >= thr ? ' ▲' : '  '}`);
  console.log(`  ${String(tick).padStart(2)} | ${mark(cpu, ALERTS.cpu).padEnd(14)} | ${poll.cpu.padEnd(21)} | ${mark(disk, ALERTS.disk).padEnd(14)} | ${poll.disk}`);
}
console.log('  (▲ = muestra elevada según el umbral; la columna de la API es el estado en la última consulta de ese tick)');

// ── Verificaciones ─────────────────────────────────────────────────────────────
const evaluated = range(1, LAST_TICK);
let compared = 0;
let mismatches = 0;
for (const device of DEVICES) {
  for (const tick of evaluated) {
    const value = logged(device.deviceId, tick);
    if (value === undefined) continue;
    compared++;
    if (JSON.stringify(value) !== JSON.stringify(expected.get(device.deviceId)[tick - 1])) mismatches++;
  }
}

const unaffectedOk = DEVICES.every((device) =>
  evaluated.every((tick) => {
    const value = logged(device.deviceId, tick);
    const plain = profileOnly.get(device.deviceId)[tick - 1];
    if (value === undefined) return false;
    return METRICS.every((metric, i) => {
      const trended = (trendsByDevice.get(device.deviceId) ?? []).some((t) => t.metric === metric && tick >= t.fromTick && tick <= t.toTick);
      return trended || value[i] === plain[i];
    });
  }),
);

const cpuSeries = evaluated.map((t) => logged(PC_01, t)?.[0]);
const diskSeries = evaluated.map((t) => logged(CAM_03, t)?.[2]);
const increasing = (list) => list.every((v, i) => i === 0 || v > list[i - 1]);
const decreasing = (list) => list.every((v, i) => i === 0 || v < list[i - 1]);

// Ventana de tiempo de un tick: desde su inicio (con 0,5 s de tolerancia de lectura) hasta el inicio del siguiente.
const inTick = (iso, tick) => {
  const at = Date.parse(iso);
  const from = log.tickStartedAt.get(tick);
  const to = log.tickStartedAt.get(tick + 1) ?? Infinity;
  return from !== undefined && at >= from - 500 && at < to;
};
const apiAlerts = finalAlerts?.alerts ?? [];
const alertChecks = plannedAlerts.map((planned) => {
  const found = apiAlerts.filter((a) => a.daemonId === planned.device && a.kind === ALERT_KIND[planned.metric]);
  const alert = found[0];
  const ok =
    found.length === 1 &&
    inTick(alert.detectedAt, planned.openTick) &&
    (planned.resolveTick === null ? alert.status === 'active' && alert.resolvedAt === null : alert.status === 'resolved' && inTick(alert.resolvedAt, planned.resolveTick));
  return { planned, alert, ok };
});
const unexpected = apiAlerts.filter((a) => !plannedAlerts.some((p) => p.device === a.daemonId && ALERT_KIND[p.metric] === a.kind));
const finalById = new Map((finalServers?.servers ?? []).map((s) => [s.daemonId, s]));
const cpuAlert = alertChecks.find((c) => c.planned.metric === 'cpu');
const diskAlert = alertChecks.find((c) => c.planned.metric === 'disk');

const gap = maxTickGap(log, LAST_TICK);
const checks = [
  [`El Daemon completó los ticks 1–${LAST_TICK}`, log.currentTick > LAST_TICK],
  [`Ritmo: separación máxima entre ticks ${(gap.gapMs / 1000).toFixed(1)} s (tras el tick ${gap.afterTick}); debe ser < 3 × ${INTERVAL_MS / 1000} s para que la API no declare offline`,
    gap.gapMs > 0 && gap.gapMs < 3 * INTERVAL_MS],
  ['Escenario: el modelo prevé exactamente una alerta cpu_high en pc-01 (abre y se resuelve) y una disk_high en cam-03',
    plannedAlerts.length === 2 && cpuAlert?.planned.device === PC_01 && cpuAlert.planned.resolveTick !== null && diskAlert?.planned.device === CAM_03],
  [`Métricas: ${compared} de ${DEVICES.length * LAST_TICK} muestras, todas iguales al modelo (semilla, dispositivo, métrica, tick)`, compared === DEVICES.length * LAST_TICK && mismatches === 0],
  ['Evolución: CPU de pc-01 sube en 2–6, queda ≥ 85 en 7–12 y baja en 13–17',
    increasing(cpuSeries.slice(1, 6)) && cpuSeries.slice(6, 12).every((v) => v >= ALERTS.cpu) && decreasing(cpuSeries.slice(12, 17)) && cpuSeries.slice(12).every((v) => v < ALERTS.cpu)],
  ['Evolución: disco de cam-03 crece en 2–8 y queda ≥ 90 desde el tick 8', increasing(diskSeries.slice(1, 8)) && diskSeries.slice(7).every((v) => v >= ALERTS.disk)],
  ['Independencia: las métricas sin tendencia (todos los dispositivos) son idénticas al perfil sin escenario', unaffectedOk],
  [`API: cpu_high de pc-01 se abre en el tick ${cpuAlert?.planned.openTick} (5.ª muestra elevada) y se resuelve en el tick ${cpuAlert?.planned.resolveTick} (3.ª normal)`, cpuAlert?.ok === true],
  [`API: disk_high de cam-03 se abre en el tick ${diskAlert?.planned.openTick} y sigue activa`, diskAlert?.ok === true],
  ['API: sin alertas involuntarias en otros dispositivos o métricas', unexpected.length === 0],
  ['API: sin alertas de conectividad (ningún dispositivo dejó de reportar)', !apiAlerts.some((a) => a.kind === 'offline')],
  ['API: latestReport de los 10 dispositivos con el contrato v1', finalById.size === 10 &&
    [...finalById.values()].every((s) => JSON.stringify(Object.keys(s.latestReport.resources).sort()) === JSON.stringify(['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp']))],
  ['Daemon: inicio y fin de cada tendencia registrados una sola vez',
    log.trendEdges.filter(([id, kind]) => id === PC_01 && kind === 'inicia tendencia').length === 3 &&
      log.trendEdges.filter(([id, kind]) => id === PC_01 && kind === 'terminó la tendencia').length === 3 &&
      log.trendEdges.filter(([id, kind]) => id === CAM_03 && kind === 'inicia tendencia').length === 2],
  ['Daemon: sin advertencias de configuración', log.warnings.length === 0],
  ['Daemon: anomalías automáticas desactivadas por el escenario ("anomalies": { "rate": 0 })',
    log.lines.some((line) => line.includes('Anomalías automáticas (SCENARIO_FILE): desactivadas')) && log.anomalyEdges.length === 0],
];

console.log('\n=== Alertas registradas por la API ===');
for (const { alert } of alertChecks) {
  if (alert) console.log(`  ${alert.daemonId} ${alert.kind} ${alert.severity} status=${alert.status} detectedAt=${alert.detectedAt} resolvedAt=${alert.resolvedAt} valor=${alert.observedValue} umbral=${alert.threshold}`);
}
for (const a of unexpected) console.log(`  NO ESPERADA: ${a.daemonId} ${a.kind} ${a.status}`);
console.log('\n=== Registro de la API (alertas) ===');
for (const line of api.apiLines) console.log(`  ${line}`);
console.log('\n=== Verificaciones ===');
for (const [label, ok] of checks) console.log(`  ${ok ? 'OK   ' : 'FALLA'} ${label}`);
console.log(`\n  Procesos temporales detenidos (API: ${isStopped(api.proc) ? 'sí' : 'no'}, Daemon: ${isStopped(daemon) ? 'sí' : 'no'}); archivo de escenario temporal eliminado.`);

process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
