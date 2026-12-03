// Demostración de integración de EA3-D3: desconexión programada y recuperación automática
// contra el motor real de alertas de followup-api.
//
// - Inicia una instancia AISLADA de la API compilada (followup-api/dist/main.js) con STORAGE=memory
//   en un puerto libre de 127.0.0.1: sin PostgreSQL y sin leer ni modificar sus archivos .env.
// - Genera una clave de prueba aleatoria para esta ejecución (no es una credencial real).
// - Inicia el Daemon compilado con un SCENARIO_FILE temporal: cam-07 desconectada en los ticks 5–10.
// - Consulta GET /api/v1/servers y GET /api/v1/alerts cada segundo y verifica la detección offline,
//   la alerta de conectividad, la recuperación y la resolución de la alerta.
// - Evalúa los ticks 1–14. La consulta termina cuando el Daemon registra "Tick 15" (el tick 14 ya
//   terminó); las muestras del tick 15 no se evalúan porque los procesos se detienen enseguida.
// - Detiene ambos procesos y borra el archivo temporal al terminar, también si algo falla.
//
// Uso:  npm run demo:integration
//       node scripts/integration-demo.mjs [--api-dir ../followup-api]   (requiere npm run build previo)
// Requiere followup-api compilada (su carpeta dist/). Tarda unos 75 s (14 ticks de 5 s).
// Termina con código 0 si todas las verificaciones se cumplen y 1 si alguna falla.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  alertReference,
  apiAlertEnv,
  apiDirFromArgs,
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

const PREFIX = 'integ';
const CAM_07 = `${PREFIX}-cam-07`;
const SEED = 12345;
const INTERVAL_MS = 5000;
const WINDOW = { fromTick: 5, toTick: 10 };
const LAST_TICK = 14;
const POLL_MS = 1000;
const ALERTS = await alertReference();

const { createTickRandom } = await importDist('utils/seededRandom.js');
const { generateProfiledMetrics } = await importDist('monitors/simulatedMetrics.js');
const { profileFor } = await importDist('monitors/deviceProfiles.js');
const { createDeviceRegistry } = await importDist('monitors/deviceRegistry.js');
const DEVICES = createDeviceRegistry(PREFIX);
const OTHERS = DEVICES.map((d) => d.deviceId).filter((id) => id !== CAM_07);

const elapsed = (start) => `${((Date.now() - start) / 1000).toFixed(1).padStart(5)} s`;

const tempDir = mkdtempSync(join(tmpdir(), 'followup-integration-'));
const scenarioPath = join(tempDir, 'escenario.json');
writeFileSync(
  scenarioPath,
  JSON.stringify({
    version: 1,
    description: 'Integración EA3-D3: cam-07 desconectada en los ticks 5–10',
    seed: SEED,
    disconnections: [{ device: CAM_07, ...WINDOW }],
    // Desde EA3-D5 la tasa predeterminada es 0,20: se desactiva para aislar la desconexión programada.
    anomalies: { rate: 0 },
  }),
);

const log = createDaemonLogReader();
const polls = [];
let firstReconnectReportAt;
const onDaemonLine = (line) => {
  log.onLine(line);
  if (firstReconnectReportAt === undefined && log.currentTick > WINDOW.toTick && line.includes(`[Api] ${CAM_07}: reporte enviado HTTP 201`)) {
    firstReconnectReportAt = Date.now();
  }
};

const key = testKey();
let api;
let daemon;
let finalServers;
let finalAlerts;
let failure;
const start = Date.now();

const awake = keepAwake();
try {
  api = await startIsolatedApi(apiDir, apiEntry, key, apiAlertEnv(ALERTS));
  console.log(`API aislada: ${apiEntry}`);
  console.log(`  STORAGE=memory · ${api.base} · umbrales ${ALERTS.cpu}/${ALERTS.memory}/${ALERTS.disk}, abrir tras ${ALERTS.open}, resolver tras ${ALERTS.resolve}, barrido ${ALERTS.sweepMs} ms (explícitos) · clave de prueba generada para esta ejecución`);
  console.log(`Daemon: DAEMON_ID=${PREFIX}, MONITOR_INTERVAL_MS=${INTERVAL_MS}, SCENARIO_FILE con seed ${SEED} y ${CAM_07} en los ticks ${WINDOW.fromTick}–${WINDOW.toTick}`);
  console.log(`  Se evalúan los ticks 1–${LAST_TICK}. Cada fila muestra el tick en curso al consultar la API.\n`);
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
    onDaemonLine,
  );

  let lastSummary = '';
  const deadline = Date.now() + (LAST_TICK + 4) * (INTERVAL_MS + 1000);
  // Hasta que el Daemon inicia el tick LAST_TICK + 1, es decir, hasta que termina el tick LAST_TICK.
  while (log.currentTick <= LAST_TICK && Date.now() < deadline && !isStopped(daemon)) {
    await sleep(POLL_MS);
    try {
      const servers = await getJson(api.base, '/api/v1/servers');
      const alerts = await getJson(api.base, '/api/v1/alerts?limit=500');
      const byId = new Map(servers.servers.map((s) => [s.daemonId, s]));
      const offlineAlert = alerts.alerts.find((a) => a.daemonId === CAM_07 && a.kind === 'offline');
      const poll = {
        at: Date.now(),
        tick: log.currentTick,
        camStatus: byId.get(CAM_07)?.status ?? '(sin registrar)',
        othersOnline: OTHERS.filter((id) => byId.get(id)?.status === 'online').length,
        othersKnown: OTHERS.filter((id) => byId.has(id)).length,
        offlineAlert: offlineAlert?.status ?? '-',
        otherAlerts: alerts.alerts.filter((a) => a !== offlineAlert).length,
      };
      polls.push(poll);
      const label = poll.tick > LAST_TICK ? `tick ${poll.tick} (iniciado; no se evalúa)` : `tick en curso ${String(poll.tick).padStart(2)}`;
      const summary = `${label} · cam-07 ${poll.camStatus.padEnd(7)} · otros online ${poll.othersOnline}/${OTHERS.length} · alerta offline cam-07: ${poll.offlineAlert} · otras alertas: ${poll.otherAlerts}`;
      if (summary !== lastSummary) {
        console.log(`  [${elapsed(start)}] ${summary}`);
        lastSummary = summary;
      }
      finalServers = servers;
      finalAlerts = alerts;
    } catch (error) {
      console.log(`  [${elapsed(start)}] consulta fallida: ${error.message}`);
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

// ── Verificaciones (ticks 1–LAST_TICK) ─────────────────────────────────────────
const windowTicks = range(WINDOW.fromTick, WINDOW.toTick);
const evaluatedTicks = range(1, LAST_TICK);
const expectedSamples = DEVICES.length * LAST_TICK - windowTicks.length;

let mismatches = 0;
let compared = 0;
for (const device of DEVICES) {
  for (const [tick, values] of log.logged.get(device.deviceId) ?? []) {
    if (tick < 1 || tick > LAST_TICK) continue;
    const expected = generateProfiledMetrics(profileFor(device.deviceType), false, false, createTickRandom(SEED, device.deviceId, tick));
    compared++;
    if (JSON.stringify(values) !== JSON.stringify([expected.cpuUsagePercent, expected.memoryUsagePercent, expected.diskUsagePercent])) mismatches++;
  }
}

const reconnectedAt = firstReconnectReportAt ?? Infinity;
const pollsBeforeRecovery = polls.filter((p) => p.at < reconnectedAt);
const pollsAfterRecovery = polls.filter((p) => p.at > reconnectedAt + POLL_MS);
const pollsWithAllOthers = polls.filter((p) => p.othersKnown === OTHERS.length);
const camAlerts = finalAlerts?.alerts.filter((a) => a.daemonId === CAM_07 && a.kind === 'offline') ?? [];
const camAlert = camAlerts[0];
const otherAlerts = finalAlerts?.alerts.filter((a) => !(a.daemonId === CAM_07 && a.kind === 'offline')) ?? [];
const finalById = new Map((finalServers?.servers ?? []).map((s) => [s.daemonId, s]));
const camTicks = [...(log.logged.get(CAM_07)?.keys() ?? [])].filter((t) => t <= LAST_TICK);
const tick4 = log.tickStartedAt.get(4);

const gap = maxTickGap(log, LAST_TICK);
const checks = [
  [`El Daemon completó los ticks 1–${LAST_TICK}`, log.currentTick > LAST_TICK],
  [`Ritmo: separación máxima entre ticks ${(gap.gapMs / 1000).toFixed(1)} s (tras el tick ${gap.afterTick}); debe ser < 3 × ${INTERVAL_MS / 1000} s`,
    gap.gapMs > 0 && gap.gapMs < 3 * INTERVAL_MS],
  [`Daemon: ${CAM_07} sin reportes exactamente en los ticks ${WINDOW.fromTick}–${WINDOW.toTick}`,
    JSON.stringify((log.offlineTicks.get(CAM_07) ?? []).filter((t) => t <= LAST_TICK)) === JSON.stringify(windowTicks) &&
      windowTicks.every((t) => !camTicks.includes(t)) && !(log.accepted.get(CAM_07) ?? []).some((t) => windowTicks.includes(t))],
  [`Daemon: transiciones en info → desconectado en el tick ${WINDOW.fromTick}, reconectado en el tick ${WINDOW.toTick + 1}`,
    JSON.stringify(log.transitions) === JSON.stringify([[CAM_07, 'desconectado', WINDOW.fromTick], [CAM_07, 'reconectado', WINDOW.toTick + 1]])],
  [`Daemon: ${CAM_07} vuelve a enviar HTTP 201 desde el tick ${WINDOW.toTick + 1} sin reiniciar`, (log.accepted.get(CAM_07) ?? []).includes(WINDOW.toTick + 1)],
  ['Daemon: los otros 9 reciben HTTP 201 en todos los ticks', OTHERS.every((id) => evaluatedTicks.every((t) => (log.accepted.get(id) ?? []).includes(t)))],
  [`Métricas: ${compared} de ${expectedSamples} muestras esperadas (10 × ${LAST_TICK} − ${windowTicks.length}), todas idénticas al cálculo por (semilla, dispositivo, tick)`,
    compared === expectedSamples && mismatches === 0],
  ['API: los otros 9 permanecen online en todas las consultas', pollsWithAllOthers.length > 0 && pollsWithAllOthers.every((p) => p.othersOnline === OTHERS.length)],
  [`API: ${CAM_07} se ve offline antes de su recuperación`, pollsBeforeRecovery.some((p) => p.camStatus === 'offline')],
  ['API: alerta de conectividad (offline) activa antes de la recuperación', pollsBeforeRecovery.some((p) => p.offlineAlert === 'active')],
  [`API: ${CAM_07} vuelve a online después del reporte del tick ${WINDOW.toTick + 1}`, pollsAfterRecovery.length > 0 && pollsAfterRecovery.every((p) => p.camStatus === 'online')],
  ['API: la alerta offline queda resuelta (una sola alerta, con resolvedAt)', camAlerts.length === 1 && camAlert?.status === 'resolved' && camAlert?.resolvedAt !== null],
  ['API: sin otras alertas (rendimiento u offline de otros dispositivos) en esta ejecución', otherAlerts.length === 0],
  ['Daemon: anomalías automáticas desactivadas por el escenario ("anomalies": { "rate": 0 })',
    log.lines.some((line) => line.includes('Anomalías automáticas (SCENARIO_FILE): desactivadas')) && log.anomalyEdges.length === 0],
  ['API: latestReport de cada dispositivo con el contrato v1', finalById.size === 10 &&
    [...finalById.values()].every((s) => JSON.stringify(Object.keys(s.latestReport.resources).sort()) === JSON.stringify(['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp']))],
];

console.log('\n=== Alerta de conectividad registrada por la API ===');
if (camAlert !== undefined) {
  console.log(`  kind=${camAlert.kind} severity=${camAlert.severity} status=${camAlert.status}`);
  console.log(`  detectedAt=${camAlert.detectedAt} (último contacto + 3 × ${INTERVAL_MS} ms)`);
  console.log(`  resolvedAt=${camAlert.resolvedAt} (primer contacto después de la detección)`);
  if (tick4 !== undefined) console.log(`  inicio del tick 4 (último reporte antes de la ventana): ${new Date(tick4).toISOString()}`);
} else {
  console.log('  (no se registró)');
}
console.log('\n=== Registro de la API (alertas) ===');
for (const line of api.apiLines) console.log(`  ${line}`);
console.log('\n=== Verificaciones ===');
for (const [label, ok] of checks) console.log(`  ${ok ? 'OK   ' : 'FALLA'} ${label}`);
console.log(`\n  Procesos temporales detenidos (API: ${isStopped(api.proc) ? 'sí' : 'no'}, Daemon: ${isStopped(daemon) ? 'sí' : 'no'}); archivo de escenario temporal eliminado.`);

process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
