// Demostración integral de EA3-D5: anomalías automáticas contra el motor real de alertas de followup-api.
//
// Escenario: scenarios/anomalias-demo.json con el DAEMON_ID predeterminado (followup-local-01), es decir,
// exactamente lo que obtiene quien ejecuta el ejemplo:
//   - anomalías automáticas con tasa 0,20 y los valores de referencia (85/85/90, 5 y 3 muestras, meseta 6, recuperación 4);
//   - tendencia programada de CPU en pc-01 (sube 2–6, meseta 92 ± 1,5 en 7–12, baja 13–17);
//   - desconexión programada de cam-07 en los ticks 12–19, con recuperación automática en el tick 20;
//   - anomalía forzada: SCENARIO_HIGH_CPU_DEVICES=followup-local-01-cam-02;
//   - aislamiento de fallos: un proxy local entre el Daemon y la API responde 503 a cam-05 en ticks
//     puntuales (8, 47 y 83 si están dentro de la ejecución); los demás dispositivos no se ven afectados.
//
// Cada ejecución inicia una instancia AISLADA de la API (STORAGE=memory, 127.0.0.1, puerto libre, clave de
// prueba aleatoria, configuración de alertas explícita) y el Daemon compilado; no usa PostgreSQL ni lee .env.
// Los valores, los episodios y las alertas esperadas se calculan con el código de producción compilado
// (dist/) y la regla de alertas de la API; luego se comparan con lo que registró la API real.
//
// Uso:  npm run demo:anomalies        2 ejecuciones aisladas de 30 ticks (≈ 5,5 min): reproducibilidad
//       npm run demo:soak             1 ejecución de 100 ticks (≈ 8,5 min): validación prolongada
//       node scripts/anomalies-demo.mjs [--ticks N] [--runs R] [--report salida.json] [--api-dir ../followup-api]
// Termina con código 0 si todas las verificaciones se cumplen y 1 si alguna falla.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ALERT_KIND,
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
  METRICS,
  modelAlerts,
  projectDir,
  range,
  requireBuilds,
  sleep,
  standbyEvents,
  startFaultProxy,
  startIsolatedApi,
  startLagMonitor,
  startProcess,
  stopProcess,
  testKey,
} from './lib/demo-utils.mjs';

const argValue = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
};
const LAST_TICK = Number(argValue('--ticks', '30'));
const RUNS = Number(argValue('--runs', '2'));
const REPORT_PATH = argValue('--report', undefined);
if (!Number.isInteger(LAST_TICK) || LAST_TICK < 25 || LAST_TICK > 2000) {
  console.error('--ticks debe ser un entero entre 25 y 2000 (el escenario necesita al menos los ticks 1–25)');
  process.exit(1);
}
if (!Number.isInteger(RUNS) || RUNS < 1 || RUNS > 3) {
  console.error('--runs debe ser 1, 2 o 3');
  process.exit(1);
}

const apiDir = apiDirFromArgs();
const apiEntry = requireBuilds(apiDir);

const PREFIX = 'followup-local-01';
const SCENARIO_PATH = join(projectDir, 'scenarios', 'anomalias-demo.json');
const FORCED = `${PREFIX}-cam-02`;
const PC_01 = `${PREFIX}-pc-01`;
const FAULT_DEVICE = `${PREFIX}-cam-05`;
const FAULT_TICKS = [8, 47, 83].filter((tick) => tick <= LAST_TICK);
const INTERVAL_MS = 5000;
const POLL_MS = 1000;
const ALERTS = await alertReference();
const MODEL_TICKS = LAST_TICK + 1; // el tick LAST_TICK + 1 puede haber comenzado al cerrar la última consulta

// ── Modelo con el código de producción compilado ───────────────────────────────
const { parseScenarioFile, resolveAnomalySettings, combineScenarios } = await importDist('config/scenarioFile.js');
const { createDeviceRegistry } = await importDist('monitors/deviceRegistry.js');
const { ScenarioController } = await importDist('monitors/scenarioController.js');
const { metricDecisionAt, episodeApplication } = await importDist('services/simulationTick.js');
const { generatePlannedMetrics } = await importDist('monitors/simulatedMetrics.js');
const { profileFor, DEVICE_PROFILES } = await importDist('monitors/deviceProfiles.js');
const { createTickRandom } = await importDist('utils/seededRandom.js');
const { anomalyEpisodesBetween, describeAnomalySettings } = await importDist('monitors/anomalies.js');

const DEVICES = createDeviceRegistry(PREFIX);
const IDS = DEVICES.map((d) => d.deviceId);
const parsed = parseScenarioFile(readFileSync(SCENARIO_PATH, 'utf8'), SCENARIO_PATH, new Set(IDS));
if (parsed.file === undefined) {
  console.error(`El escenario no es válido:\n  ${parsed.issues.join('\n  ')}`);
  process.exit(1);
}
const scenarioFile = parsed.file;
const SEED = scenarioFile.seed;
const resolved = resolveAnomalySettings(undefined, scenarioFile.anomalies);
const SETTINGS = resolved.settings;
if (resolved.issues.length > 0 || METRICS.some((m) => SETTINGS.thresholds[m] !== ALERTS[m]) || SETTINGS.openAfter !== ALERTS.open || SETTINGS.resolveAfter !== ALERTS.resolve) {
  console.error('La configuración de anomalías del escenario debe coincidir con la referencia de alertas de la demostración.');
  process.exit(1);
}
const envScenarios = { highCpuDevices: new Set([FORCED]), highRamDevices: new Set(), disconnectedDevices: new Set() };
const controller = new ScenarioController(combineScenarios(envScenarios, scenarioFile, SETTINGS).config);

// expected.get(id)[tick − 1] = { sent, received, values, origins }
const expected = new Map();
for (const device of DEVICES) {
  const rows = [];
  for (const tick of range(1, MODEL_TICKS)) {
    if (controller.disconnectionAt(device.deviceId, tick) !== null) {
      rows.push({ sent: false, received: false });
      continue;
    }
    const decisions = Object.fromEntries(METRICS.map((m) => [m, metricDecisionAt(controller, device.deviceId, m, tick, SEED)]));
    const metrics = generatePlannedMetrics(
      profileFor(device.deviceType),
      { cpu: decisions.cpu.source, memory: decisions.memory.source, disk: decisions.disk.source },
      createTickRandom(SEED, device.deviceId, tick),
    );
    const injected = device.deviceId === FAULT_DEVICE && FAULT_TICKS.includes(tick);
    rows.push({
      sent: true,
      received: !injected,
      injected,
      values: [metrics.cpuUsagePercent, metrics.memoryUsagePercent, metrics.diskUsagePercent],
      origins: Object.fromEntries(METRICS.map((m) => [m, decisions[m].origin])),
    });
  }
  expected.set(device.deviceId, rows);
}

// Identificación del tick de un reporte por sus valores (para el proxy de fallos).
const ticksByPayload = new Map();
for (const [id, rows] of expected) {
  rows.forEach((row, index) => {
    if (!row.sent) return;
    const key = `${id}|${row.values.join(',')}`;
    ticksByPayload.set(key, [...(ticksByPayload.get(key) ?? []), index + 1]);
  });
}
const shouldFail = (body) => {
  if (body?.daemonId !== FAULT_DEVICE) return false;
  const r = body.resources ?? {};
  const ticks = ticksByPayload.get(`${body.daemonId}|${[r.cpuUsagePercent, r.memoryUsagePercent, r.diskUsagePercent].join(',')}`) ?? [];
  return ticks.length > 0 && ticks.every((tick) => FAULT_TICKS.includes(tick));
};

// Alertas de rendimiento esperadas: regla de la API sobre las muestras que la API recibe.
const plannedAlerts = [];
for (const id of IDS) {
  METRICS.forEach((metric, index) => {
    const rows = expected.get(id);
    const series = rows.map((row) => (row.received ? row.values[index] : null));
    for (const event of modelAlerts(series, ALERTS[metric], ALERTS.open, ALERTS.resolve)) {
      plannedAlerts.push({ device: id, metric, kind: ALERT_KIND[metric], ...event, origin: rows[event.openTick - 1].origins[metric] });
    }
  });
}

// Alertas de conectividad esperadas (ventanas programadas).
const plannedOffline = [];
for (const [id, windows] of IDS.map((x) => [x, controller.windowsOf(x)])) {
  for (const window of windows) {
    if (window.fromTick > LAST_TICK) continue;
    const lastContactTick = window.fromTick - 1;
    const reconnectTick = window.toTick + 1;
    const silentMs = (reconnectTick - lastContactTick) * INTERVAL_MS;
    plannedOffline.push({
      device: id,
      lastContactTick,
      reconnectTick: reconnectTick <= LAST_TICK ? reconnectTick : null,
      // La API declara offline tras 3 intervalos sin contacto y lo detecta en el barrido siguiente.
      detectable: silentMs > 3 * INTERVAL_MS + ALERTS.sweepMs,
    });
  }
}

// Episodios automáticos planificados y su aplicación efectiva.
const plannedEpisodes = [];
for (const id of IDS) {
  for (const metric of METRICS) {
    for (const episode of anomalyEpisodesBetween(SETTINGS, SEED, id, metric, 1, LAST_TICK)) {
      plannedEpisodes.push({ episode, application: episodeApplication(controller, episode, SEED) });
    }
  }
}
let plannedElevated = 0;
let appliedElevated = 0;
for (const { episode } of plannedEpisodes) {
  for (let tick = episode.elevatedFrom; tick <= Math.min(episode.endTick, LAST_TICK); tick++) {
    plannedElevated++;
    const row = expected.get(episode.device)[tick - 1];
    if (row.received && row.origins[episode.metric] === 'anomaly') appliedElevated++;
  }
}
const pairTicks = IDS.length * METRICS.length * LAST_TICK;
const autoAlerts = plannedAlerts.filter((a) => a.origin === 'anomaly' && a.openTick <= LAST_TICK);

// ── Ejecución ──────────────────────────────────────────────────────────────────
async function runOnce(number) {
  const log = createDaemonLogReader();
  const lag = startLagMonitor();
  const key = testKey();
  const polls = [];
  let api;
  let proxy;
  let daemon;
  let failure;
  let finalAlerts;
  let finalServers;
  const startedAt = Date.now();
  console.log(`\n=== Ejecución ${number} de ${RUNS} ===`);
  // startedAt se devuelve para consultar los eventos de suspensión del equipo durante la ejecución.
  try {
    api = await startIsolatedApi(apiDir, apiEntry, key, apiAlertEnv(ALERTS));
    proxy = await startFaultProxy(api.base, shouldFail);
    console.log(`  API aislada ${api.base} (STORAGE=memory, alertas ${ALERTS.cpu}/${ALERTS.memory}/${ALERTS.disk}, ${ALERTS.open}/${ALERTS.resolve} muestras, barrido ${ALERTS.sweepMs} ms) · proxy ${proxy.base}`);
    daemon = startProcess(
      daemonEntry,
      projectDir,
      {
        ...baseEnv(),
        DAEMON_ID: PREFIX,
        DAEMON_API_KEY: key,
        API_BASE_URL: proxy.base,
        MONITOR_INTERVAL_MS: String(INTERVAL_MS),
        SIMULATION_MODE: 'true',
        SCENARIO_FILE: SCENARIO_PATH,
        SCENARIO_HIGH_CPU_DEVICES: FORCED,
        LOG_LEVEL: 'debug',
      },
      log.onLine,
    );
    const deadline = Date.now() + (LAST_TICK + 6) * (INTERVAL_MS + 1000);
    let lastProgress = 0;
    while (log.currentTick <= LAST_TICK && Date.now() < deadline && !isStopped(daemon)) {
      await sleep(POLL_MS);
      try {
        const servers = await getJson(api.base, '/api/v1/servers');
        const alerts = await getJson(api.base, '/api/v1/alerts?limit=500');
        polls.push({ at: Date.now(), tick: log.currentTick, offline: servers.servers.filter((s) => s.status === 'offline').map((s) => s.daemonId) });
        finalServers = servers;
        finalAlerts = alerts;
      } catch (error) {
        console.log(`  consulta fallida: ${error.message}`);
      }
      if (log.currentTick >= lastProgress + 10) {
        lastProgress = log.currentTick - (log.currentTick % 10);
        const active = finalAlerts?.alerts.filter((a) => a.status === 'active').length ?? 0;
        console.log(`  [${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s] tick ${log.currentTick}/${LAST_TICK} · alertas activas en la API: ${active}`);
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    await stopProcess(daemon);
    await proxy?.close();
    await stopProcess(api?.proc);
    lag.stop();
  }
  return { number, startedAt, log, lag, api, proxy, daemon, failure, finalAlerts, finalServers, polls };
}

// ── Evaluación de una ejecución ────────────────────────────────────────────────
function evaluate(run) {
  const { log } = run;
  const start = (tick) => log.tickStartedAt.get(tick);
  const tickOf = (iso) => {
    const at = Date.parse(iso);
    for (let tick = 1; tick <= log.currentTick; tick++) {
      const from = start(tick);
      const to = start(tick + 1) ?? Infinity;
      if (from !== undefined && at >= from - 500 && at < to) return tick;
    }
    return undefined;
  };
  const apiAlerts = [...(run.finalAlerts?.alerts ?? [])].sort((a, b) => Date.parse(a.detectedAt) - Date.parse(b.detectedAt));

  // Rendimiento: comparación por dispositivo, tipo y ticks. Un evento del tick LAST_TICK + 1 es opcional.
  const normalize = (events) =>
    events
      .filter((e) => e.openTick <= LAST_TICK)
      .map((e) => `${e.openTick}→${e.resolveTick === null || e.resolveTick > LAST_TICK ? 'activa' : e.resolveTick}`);
  const perfMismatches = [];
  const perfSignature = [];
  let thresholdOk = true;
  for (const id of IDS) {
    for (const metric of METRICS) {
      const plannedList = plannedAlerts.filter((a) => a.device === id && a.metric === metric);
      const observed = apiAlerts
        .filter((a) => a.daemonId === id && a.kind === ALERT_KIND[metric])
        .map((a) => {
          if (a.threshold !== ALERTS[metric]) thresholdOk = false;
          return { openTick: tickOf(a.detectedAt) ?? -1, resolveTick: a.resolvedAt === null ? null : tickOf(a.resolvedAt) ?? -1 };
        });
      const want = normalize(plannedList);
      const got = normalize(observed);
      if (JSON.stringify(want) !== JSON.stringify(got)) perfMismatches.push(`${id} ${ALERT_KIND[metric]}: esperado [${want.join(', ')}], API [${got.join(', ')}]`);
      for (const text of got) perfSignature.push(`${id} ${ALERT_KIND[metric]} ${text}`);
    }
  }

  // Conectividad.
  const offlineAlerts = apiAlerts.filter((a) => a.kind === 'offline');
  const offlineChecks = plannedOffline.map((p) => {
    const found = offlineAlerts.filter((a) => a.daemonId === p.device);
    const alert = found[0];
    const contactAt = start(p.lastContactTick);
    const reconnectAt = p.reconnectTick === null ? Infinity : start(p.reconnectTick);
    const detectedAt = alert ? Date.parse(alert.detectedAt) : NaN;
    const ok =
      p.detectable &&
      found.length === 1 &&
      contactAt !== undefined &&
      detectedAt >= contactAt + 3 * INTERVAL_MS - 1000 &&
      detectedAt < reconnectAt &&
      (p.reconnectTick === null ? alert.status === 'active' : alert.status === 'resolved' && tickOf(alert.resolvedAt) === p.reconnectTick);
    return { planned: p, alert, ok, openTick: alert ? tickOf(alert.detectedAt) : undefined };
  });
  const unexpectedOffline = offlineAlerts.filter((a) => !plannedOffline.some((p) => p.device === a.daemonId));

  // Métricas registradas por el Daemon frente al modelo.
  let compared = 0;
  let mismatches = 0;
  let offlineMismatch = 0;
  let outOfProfile = 0;
  let expectedSent = 0;
  const profileMax = { computer: { cpu: 0, memory: 0, disk: 0 }, 'ip-camera': { cpu: 0, memory: 0, disk: 0 } };
  for (const device of DEVICES) {
    const rows = expected.get(device.deviceId);
    for (const tick of range(1, LAST_TICK)) {
      const row = rows[tick - 1];
      const logged = log.logged.get(device.deviceId)?.get(tick);
      if (!row.sent) {
        if (logged !== undefined || !(log.offlineTicks.get(device.deviceId) ?? []).includes(tick)) offlineMismatch++;
        continue;
      }
      expectedSent++;
      if (logged === undefined) continue;
      compared++;
      if (JSON.stringify(logged) !== JSON.stringify(row.values)) mismatches++;
      METRICS.forEach((metric, i) => {
        if (row.origins[metric] !== 'profile') return;
        const range_ = DEVICE_PROFILES[device.deviceType][metric];
        if (logged[i] < range_.min || logged[i] > range_.max) outOfProfile++;
        profileMax[device.deviceType][metric] = Math.max(profileMax[device.deviceType][metric], logged[i]);
      });
    }
  }

  // Ritmo, superposición y duración de los ticks.
  const gap = maxTickGap(log, LAST_TICK);
  const durations = range(1, LAST_TICK).map((tick) => (log.tickEndedAt.get(tick) ?? NaN) - (start(tick) ?? NaN));
  const maxDuration = Math.max(...durations.filter(Number.isFinite));
  const incompleteTicks = range(1, LAST_TICK).filter((tick) => log.tickResults.get(tick) !== IDS.length);
  const latencies = run.proxy.requests.filter((r) => !r.injected && r.latencyMs > 0).map((r) => r.latencyMs).sort((a, b) => a - b);
  const pct = (p) => (latencies.length === 0 ? NaN : latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]);

  // Bordes de episodios registrados por el Daemon.
  const loggedStarts = log.anomalyEdges.filter(([, kind, , tick]) => kind === 'inicia' && tick <= LAST_TICK).map(([id, , m, t]) => `${id} ${m} ${t}`).sort();
  const plannedStarts = plannedEpisodes.map(({ episode: e }) => `${e.device} ${e.metric} ${e.startTick}`).sort();
  const loggedEnds = log.anomalyEdges.filter(([, kind, , tick]) => kind === 'terminó' && tick <= LAST_TICK).map(([id, , m, t]) => `${id} ${m} ${t}`).sort();
  const plannedEnds = plannedEpisodes.filter(({ episode: e }) => e.endTick + 1 <= LAST_TICK).map(({ episode: e }) => `${e.device} ${e.metric} ${e.endTick + 1}`).sort();

  // Contrato del payload en todas las peticiones que pasaron por el proxy.
  const EXPECTED_KEYS = JSON.stringify([
    ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt'],
    ['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp'],
  ]);
  const contractOk =
    run.proxy.requests.length > 0 &&
    run.proxy.requests.every(
      (r) => r.method === 'POST' && r.path === '/api/v1/reports' && r.body?.schemaVersion === 1 &&
        JSON.stringify([Object.keys(r.body).sort(), Object.keys(r.body.resources).sort()]) === EXPECTED_KEYS,
    );

  const injectedTicks = (log.unavailable.get(FAULT_DEVICE) ?? []).filter((t) => t <= LAST_TICK);
  const othersUnavailable = [...log.unavailable].filter(([id]) => id !== FAULT_DEVICE).length;
  const receivedExpected = (id) => expected.get(id).slice(0, LAST_TICK).map((row, i) => (row.received ? i + 1 : null)).filter((t) => t !== null);
  const acceptedOk = IDS.every((id) => JSON.stringify((log.accepted.get(id) ?? []).filter((t) => t <= LAST_TICK)) === JSON.stringify(receivedExpected(id)));

  const by = (fn) => plannedAlerts.filter(fn);
  const trendAlert = by((a) => a.device === PC_01 && a.metric === 'cpu' && a.origin === 'trend')[0];
  const forcedAlert = by((a) => a.device === FORCED && a.metric === 'cpu')[0];
  const ok = (label, value) => [label, value === true];
  const checks = [
    ok(`El Daemon completó los ticks 1–${LAST_TICK}`, log.currentTick > LAST_TICK && run.failure === undefined),
    ok(`Ritmo: separación máxima entre ticks ${(gap.gapMs / 1000).toFixed(1)} s (tras el tick ${gap.afterTick}); debe ser < ${(3 * INTERVAL_MS) / 1000} s`, gap.gapMs > 0 && gap.gapMs < 3 * INTERVAL_MS),
    ok(`Sin ejecuciones superpuestas: cada tick registró sus ${IDS.length} resultados antes de comenzar el siguiente (duración máxima ${maxDuration} ms)`, incompleteTicks.length === 0),
    ok(`Métricas: ${compared} de ${expectedSent} muestras enviadas, todas iguales al modelo (perfil, carga forzada, tendencia o episodio)`, compared === expectedSent && mismatches === 0),
    ok('Desconexión: sin muestras exactamente en los ticks de la ventana programada; transiciones registradas', offlineMismatch === 0 &&
      plannedOffline.every((p) => log.transitions.some(([id, kind, t]) => id === p.device && kind === 'desconectado' && t === p.lastContactTick + 1) &&
        (p.reconnectTick === null || log.transitions.some(([id, kind, t]) => id === p.device && kind === 'reconectado' && t === p.reconnectTick)))),
    ok(`Perfiles diferenciados: las muestras de perfil están en su rango (máx. CPU computador ${profileMax.computer.cpu}, cámara ${profileMax['ip-camera'].cpu})`, outOfProfile === 0 && profileMax['ip-camera'].cpu <= DEVICE_PROFILES['ip-camera'].cpu.max),
    ok(`Episodios: ${plannedStarts.length} inicios y ${plannedEnds.length} finales registrados por el Daemon, iguales a los planificados`, JSON.stringify(loggedStarts) === JSON.stringify(plannedStarts) && JSON.stringify(loggedEnds) === JSON.stringify(plannedEnds)),
    ok(`API: alertas de rendimiento iguales al modelo en dispositivo, tipo, tick de apertura y de resolución (${perfSignature.length} alertas)`, perfMismatches.length === 0),
    ok('API: cada alerta de rendimiento usa el umbral de referencia (validación independiente de la configuración)', thresholdOk),
    ok(`Cobertura: alertas automáticas abiertas y resueltas de CPU, RAM y disco (${['cpu', 'memory', 'disk'].map((m) => `${m} ${autoAlerts.filter((a) => a.metric === m && a.resolveTick !== null && a.resolveTick <= LAST_TICK).length}`).join(', ')})`,
      METRICS.every((m) => autoAlerts.some((a) => a.metric === m && a.resolveTick !== null && a.resolveTick <= LAST_TICK))),
    ok(`Anomalía forzada: cpu_high de cam-02 se abre en el tick ${forcedAlert?.openTick} y sigue activa; sus episodios automáticos de CPU quedan anulados`,
      forcedAlert?.openTick === ALERTS.open && forcedAlert.resolveTick === null &&
        plannedEpisodes.some(({ episode, application }) => episode.device === FORCED && episode.metric === 'cpu' && application.byForced === application.elevatedTicks)),
    ok(`Tendencia programada: cpu_high de pc-01 se abre en el tick ${trendAlert?.openTick} y se resuelve en el ${trendAlert?.resolveTick}`, trendAlert?.openTick === 11 && trendAlert.resolveTick === 15),
    ok(`Conectividad: alerta offline detectada por el barrido durante la ventana (tick ${offlineChecks.map((c) => c.openTick).join(', ')}) y resuelta al reconectarse`, offlineChecks.length > 0 && offlineChecks.every((c) => c.ok) && unexpectedOffline.length === 0),
    ok(`Aislamiento de fallos: ${FAULT_TICKS.length} respuestas 503 inyectadas solo a cam-05 (ticks ${injectedTicks.join(', ')}); el resto recibió HTTP 201`,
      JSON.stringify(injectedTicks) === JSON.stringify(FAULT_TICKS) && othersUnavailable === 0 && run.proxy.requests.filter((r) => r.injected).length === FAULT_TICKS.length && acceptedOk),
    ok('Payload: todas las peticiones conservan ServerReport v1 (mismas claves, POST /api/v1/reports)', contractOk),
    ok(`Daemon: sin errores ni advertencias inesperadas (${log.errors.length} errores, ${log.warnings.length} advertencias, ${[...log.rejected].length} rechazos)`, log.errors.length === 0 && log.warnings.length === 0 && log.rejected.size === 0),
    ok('Limpieza: API, proxy y Daemon detenidos', isStopped(run.api?.proc) && isStopped(run.daemon) && !run.proxy.isListening()),
  ];
  return {
    checks,
    perfMismatches,
    perfSignature,
    offlineSignature: offlineChecks.map((c) => `${c.planned.device} offline resuelta en ${c.alert?.resolvedAt ? tickOf(c.alert.resolvedAt) : '-'}`),
    offlineOpenTicks: offlineChecks.map((c) => c.openTick),
    metricsSignature: JSON.stringify(IDS.map((id) => range(1, LAST_TICK).map((t) => log.logged.get(id)?.get(t) ?? null))),
    gap,
    maxDuration,
    durations,
    latency: { p50: pct(50), p99: pct(99), max: latencies.at(-1) ?? NaN, requests: run.proxy.requests.length },
    maxLagMs: run.lag.maxLagMs(),
    apiAlerts,
    tickOf,
  };
}

// ── Ejecuciones ────────────────────────────────────────────────────────────────
console.log(`Escenario: ${SCENARIO_PATH} (semilla ${SEED}) · DAEMON_ID=${PREFIX} · SCENARIO_HIGH_CPU_DEVICES=${FORCED} · ${LAST_TICK} ticks de ${INTERVAL_MS} ms · ${RUNS} ejecución(es)`);
console.log(`Anomalías automáticas: ${describeAnomalySettings(SETTINGS)}`);
console.log(`Modelo: ${plannedEpisodes.length} episodios automáticos planificados en 1–${LAST_TICK}; ${plannedAlerts.filter((a) => a.openTick <= LAST_TICK).length} alertas de rendimiento previstas (${autoAlerts.length} automáticas).`);

const awake = keepAwake();
console.log(
  awake.active
    ? 'Equipo: se solicita a Windows no entrar en suspensión ni en espera moderna durante la demostración (SetThreadExecutionState; se libera al terminar). Desactivar con --no-keep-awake.'
    : 'Equipo: sin solicitud para evitar la suspensión (otro sistema operativo o --no-keep-awake).',
);
const runs = [];
try {
  for (let number = 1; number <= RUNS; number++) {
    const run = await runOnce(number);
    run.endedAt = Date.now();
    runs.push(run);
  }
} finally {
  await awake.stop();
}

const failed = runs.find((r) => r.failure !== undefined);
if (failed) {
  console.error(`\nLa ejecución ${failed.number} no pudo completarse: ${failed.failure.message}`);
  process.exit(1);
}
const results = runs.map(evaluate);

// ── Resumen por tick (ejecución 1) ─────────────────────────────────────────────
const first = results[0];
const opensAt = new Map();
const resolvesAt = new Map();
for (const a of first.apiAlerts) {
  const label = `${a.daemonId.replace(`${PREFIX}-`, '')}:${a.kind}`;
  const o = first.tickOf(a.detectedAt);
  opensAt.set(o, [...(opensAt.get(o) ?? []), label]);
  if (a.resolvedAt) {
    const r = first.tickOf(a.resolvedAt);
    resolvesAt.set(r, [...(resolvesAt.get(r) ?? []), label]);
  }
}
console.log('\n=== Evolución (ejecución 1): muestras ≥ umbral por origen y alertas registradas por la API ===');
console.log('Tick | auto | tend | forz | offline | alertas abiertas (API)                 | alertas resueltas (API)');
for (const tick of range(1, LAST_TICK)) {
  const count = { anomaly: 0, trend: 0, forced: 0 };
  let offline = 0;
  for (const id of IDS) {
    const row = expected.get(id)[tick - 1];
    if (!row.sent) {
      offline++;
      continue;
    }
    METRICS.forEach((m, i) => {
      if (row.values[i] >= ALERTS[m] && count[row.origins[m]] !== undefined) count[row.origins[m]]++;
    });
  }
  console.log(
    `${String(tick).padStart(4)} | ${String(count.anomaly).padStart(4)} | ${String(count.trend).padStart(4)} | ${String(count.forced).padStart(4)} | ${String(offline).padStart(7)} | ` +
      `${(opensAt.get(tick) ?? []).join(' ').padEnd(38)} | ${(resolvesAt.get(tick) ?? []).join(' ')}`,
  );
}

console.log('\n=== Proporción automática en esta ventana (modelo; la tasa es un valor esperado a largo plazo) ===');
console.log(`  Planificada: ${plannedElevated} de ${pairTicks} pares dispositivo × métrica × tick = ${(plannedElevated / pairTicks).toFixed(4)}`);
console.log(`  Aplicada y recibida por la API: ${appliedElevated} = ${(appliedElevated / pairTicks).toFixed(4)} (descuenta carga forzada, tendencia, desconexión y fallos inyectados)`);
const fully = plannedEpisodes.filter(({ application: a }) => a.applied === a.elevatedTicks).length;
const none = plannedEpisodes.filter(({ application: a }) => a.applied === 0).length;
console.log(`  Episodios: ${plannedEpisodes.length} planificados · ${fully} aplicados completos · ${plannedEpisodes.length - fully - none} parciales · ${none} anulados`);

for (const [index, result] of results.entries()) {
  const run = runs[index];
  console.log(`\n=== Verificaciones · ejecución ${run.number} ===`);
  for (const [label, okValue] of result.checks) console.log(`  ${okValue ? 'OK   ' : 'FALLA'} ${label}`);
  for (const line of result.perfMismatches) console.log(`        ${line}`);
  console.log(`  Diagnóstico: duración máxima de un tick ${result.maxDuration} ms · latencia API vía proxy p50 ${result.latency.p50} ms, p99 ${result.latency.p99} ms, máx. ${result.latency.max} ms (${result.latency.requests} peticiones) · retraso máximo del proceso de la demostración ${result.maxLagMs} ms`);
  result.standby = standbyEvents(run.startedAt, run.endedAt);
  console.log(`  Eventos de suspensión del equipo durante la ejecución (registro de Windows): ${result.standby.length === 0 ? 'ninguno' : result.standby.join(' | ')}`);
  if (result.gap.gapMs >= 2 * INTERVAL_MS) {
    // Evidencia para diagnosticar pausas: no se atribuye una causa sin datos.
    const t = result.gap.afterTick;
    console.log(`  PAUSA: ${result.gap.gapMs} ms entre los ticks ${t} y ${t + 1}. Duración del tick ${t}: ${result.durations[t - 1]} ms.`);
    console.log(`    Retrasos del proceso de la demostración > 200 ms: ${JSON.stringify(run.lag.samples.slice(0, 10))}`);
    const around = run.proxy.requests.filter((r) => Math.abs(r.at - (run.log.tickStartedAt.get(t) ?? 0)) < result.gap.gapMs + 5000);
    console.log(`    Peticiones cercanas (latencia ms): ${around.map((r) => r.latencyMs).join(', ')}`);
    console.log(`    Diagnósticos del ciclo del Daemon: ${run.log.diagnostics.slice(-5).join(' | ')}`);
  }
}

const repro = [];
if (results.length > 1) {
  const [a, ...rest] = results;
  repro.push(['Reproducibilidad: métricas idénticas en todas las ejecuciones', rest.every((r) => r.metricsSignature === a.metricsSignature)]);
  repro.push([`Reproducibilidad: alertas de rendimiento idénticas (dispositivo, tipo, tick de apertura y resolución; ${a.perfSignature.length} alertas)`, rest.every((r) => JSON.stringify(r.perfSignature) === JSON.stringify(a.perfSignature))]);
  repro.push([`Reproducibilidad: alertas de conectividad con el mismo dispositivo y tick de resolución; apertura según el barrido (ticks ${results.map((r) => r.offlineOpenTicks.join('/')).join(' y ')})`,
    rest.every((r) => JSON.stringify(r.offlineSignature) === JSON.stringify(a.offlineSignature))]);
  console.log('\n=== Verificaciones entre ejecuciones ===');
  for (const [label, okValue] of repro) console.log(`  ${okValue ? 'OK   ' : 'FALLA'} ${label}`);
}

console.log('\n=== Alertas registradas por la API (ejecución 1) ===');
for (const a of first.apiAlerts) {
  console.log(`  ${a.daemonId} ${a.kind.padEnd(11)} tick ${String(first.tickOf(a.detectedAt)).padStart(3)} → ${a.resolvedAt ? `resuelta en el tick ${first.tickOf(a.resolvedAt)}` : 'activa'} · valor ${a.observedValue ?? '-'} · umbral ${a.threshold ?? '-'}`);
}

const allOk = results.every((r) => r.checks.every(([, v]) => v)) && repro.every(([, v]) => v);
if (REPORT_PATH !== undefined) {
  writeFileSync(
    REPORT_PATH,
    JSON.stringify(
      {
        ticks: LAST_TICK,
        runs: RUNS,
        seed: SEED,
        settings: SETTINGS,
        plannedEpisodes: plannedEpisodes.length,
        plannedElevatedRate: plannedElevated / pairTicks,
        appliedElevatedRate: appliedElevated / pairTicks,
        results: results.map((r, i) => ({
          run: i + 1,
          checks: r.checks,
          maxGapMs: r.gap.gapMs,
          maxGapAfterTick: r.gap.afterTick,
          maxTickDurationMs: r.maxDuration,
          latency: r.latency,
          maxLagMs: r.maxLagMs,
          standbyEvents: r.standby,
          alerts: r.perfSignature,
          offline: r.offlineSignature,
          offlineOpenTicks: r.offlineOpenTicks,
        })),
        reproducibility: repro,
        ok: allOk,
      },
      null,
      2,
    ),
  );
  console.log(`\nResumen JSON: ${REPORT_PATH}`);
}
console.log(`\n${allOk ? 'Todas las verificaciones se cumplen.' : 'Hay verificaciones que fallan.'} Procesos temporales detenidos.`);
process.exitCode = allOk ? 0 : 1;
