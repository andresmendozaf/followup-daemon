// Demostración de simulación reproducible (EA3-D1), perfiles por tipo (EA3-D2), tendencias (EA3-D4)
// y anomalías automáticas (EA3-D5).
//
// - A–H: garantías de EA3-D1 a EA3-D4, con las anomalías automáticas desactivadas explícitamente
//   (ANOMALY_RATE=0 o "anomalies": { "rate": 0 } en el archivo de tendencias).
// - I–K: tasa predeterminada 0,20 (I y J) frente a ANOMALY_RATE=0 (K) con la misma semilla.
//
// Ejecuta el Daemon compilado (dist/index.js) varias veces contra un receptor HTTP simulado
// local que responde 201 a cada reporte. No usa la API, PostgreSQL ni credenciales reales,
// y no lee .env: el Daemon se inicia sin --env-file y con un entorno controlado.
//
// Uso:  npm run demo:repro                    (compila y ejecuta con 5 ticks por ejecución)
//       npm run demo:repro -- --ticks 50      (≈ 1 s por tick y ejecución; 8 ejecuciones)
//       node scripts/repro-demo.mjs --ticks 3 (requiere npm run build previo)
//
// Termina con código 0 si todas las verificaciones se cumplen y 1 si alguna falla.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const daemonEntry = join(projectDir, 'dist', 'index.js');

const ticksArg = process.argv.indexOf('--ticks');
const TICKS = ticksArg === -1 ? 5 : Number(process.argv[ticksArg + 1]);
if (!Number.isInteger(TICKS) || TICKS < 1) {
  console.error('--ticks debe ser un entero mayor o igual que 1');
  process.exit(1);
}
if (!existsSync(daemonEntry)) {
  console.error('No existe dist/index.js. Ejecute primero: npm run build');
  process.exit(1);
}

const PREFIX = 'demo';
const CAM_07 = `${PREFIX}-cam-07`;
const INTERVAL_MS = 1000;
// Clave ficticia con el formato exigido por la configuración; el receptor simulado no la valida.
const FAKE_KEY = 'demo-key_0123456789abcdefghijklmnopqrstuv';

// Perfiles y umbrales de referencia importados del código compilado: sin copias que puedan desalinearse.
const distModule = (path) => import(pathToFileURL(join(projectDir, 'dist', ...path.split('/'))).href);
const { DEVICE_PROFILES } = await distModule('monitors/deviceProfiles.js');
const { DEFAULT_ANOMALY_SETTINGS, ELEVATED_MARGIN, anomalyEpisodeAt, anomalyValueAt } = await distModule('monitors/anomalies.js');
const asRanges = (p) => ({ cpu: [p.cpu.min, p.cpu.max], memory: [p.memory.min, p.memory.max], disk: [p.disk.min, p.disk.max] });
const PROFILES = { pc: asRanges(DEVICE_PROFILES.computer), cam: asRanges(DEVICE_PROFILES['ip-camera']) };
// Umbrales de referencia (los mismos valores predeterminados de alerta de followup-api).
const API_DEFAULT_THRESHOLDS = DEFAULT_ANOMALY_SETTINGS.thresholds;
// Ejecuciones con anomalías automáticas (I y J): bastantes ticks para que haya episodios.
const ANOMALY_TICKS = Math.max(TICKS, 15);
// A–H verifican garantías de EA3-D1 a EA3-D4 (perfiles sin valores elevados): desactivan las anomalías
// automáticas de forma explícita, porque desde EA3-D5 la tasa predeterminada es 0,20.
const NO_ANOMALIES = { ANOMALY_RATE: '0' };

// ── Receptor HTTP simulado ──────────────────────────────────────────────────────
const received = [];
const server = createServer((req, res) => {
  let data = '';
  req.on('data', (chunk) => (data += chunk));
  req.on('end', () => {
    received.push({
      method: req.method,
      path: req.url,
      bearer: req.headers.authorization?.startsWith('Bearer ') === true,
      body: JSON.parse(data),
    });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ latest: true }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// Entorno controlado: se quitan las variables del Daemon heredadas de la terminal.
function controlledEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(DAEMON_|SCENARIO_|SIMULATION_|ANOMALY_|API_BASE_URL$|MONITOR_INTERVAL_MS$|LOG_LEVEL$)/i.test(key)) delete env[key];
  }
  return {
    ...env,
    DAEMON_ID: PREFIX,
    DAEMON_API_KEY: FAKE_KEY,
    API_BASE_URL: `http://127.0.0.1:${port}`,
    MONITOR_INTERVAL_MS: String(INTERVAL_MS),
    SIMULATION_MODE: 'true',
    LOG_LEVEL: 'debug',
    ...extra,
  };
}

async function run(label, extra, devicesPerTick, ticks = TICKS) {
  received.length = 0;
  const child = spawn(process.execPath, [daemonEntry], {
    cwd: projectDir,
    env: controlledEnv(extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const expected = devicesPerTick * ticks;
  const deadline = Date.now() + ticks * (INTERVAL_MS + 2000) + 10_000;
  while (received.length < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill();
  await new Promise((resolve) => child.on('exit', resolve));

  const reports = received.slice(0, expected);
  const byDevice = new Map();
  for (const report of reports) {
    const id = report.body.daemonId;
    if (!byDevice.has(id)) byDevice.set(id, []);
    byDevice.get(id).push(report.body);
  }
  const lines = log.split(/\r?\n/);
  const seedLine = lines.find((line) => line.includes('Semilla de simulación')) ?? '(sin línea de semilla)';
  const tickCount = lines.filter((line) => /\[Monitoring\] Tick \d+/.test(line)).length;
  const offlineCount = lines.filter((line) => line.includes('[offline]')).length;
  console.log(`\n=== ${label} ===`);
  console.log(`  ${seedLine.trim()}`);
  console.log(`  reportes: ${reports.length}/${expected} · ticks en log: ${tickCount} · líneas [offline]: ${offlineCount}`);
  return { reports, byDevice, seedLine, complete: reports.length === expected };
}

const valuesOf = (body) => [body.resources.cpuUsagePercent, body.resources.memoryUsagePercent, body.resources.diskUsagePercent];
const valueMap = (result) => new Map([...result.byDevice].map(([id, bodies]) => [id, bodies.map(valuesOf)]));
const sameFor = (a, b, ids) => ids.every((id) => JSON.stringify(a.get(id)) === JSON.stringify(b.get(id)));

// ── Ejecuciones ────────────────────────────────────────────────────────────────
console.log(`Receptor simulado en http://127.0.0.1:${port} · ${TICKS} ticks por ejecución · intervalo ${INTERVAL_MS} ms`);
const A = await run('A · SIMULATION_SEED=12345 · ANOMALY_RATE=0', { ...NO_ANOMALIES, SIMULATION_SEED: '12345' }, 10);
const B = await run('B · SIMULATION_SEED=12345 · ANOMALY_RATE=0 (repetición)', { ...NO_ANOMALIES, SIMULATION_SEED: '12345' }, 10);
const C = await run('C · SIMULATION_SEED=12345 · ANOMALY_RATE=0 con cam-07 desconectada', {
  ...NO_ANOMALIES,
  SIMULATION_SEED: '12345',
  SCENARIO_DISCONNECTED_DEVICES: CAM_07,
}, 9);
const D = await run('D · sin SIMULATION_SEED · ANOMALY_RATE=0', { ...NO_ANOMALIES }, 10);
const generatedSeed = /Semilla de simulación: (\d+)/.exec(D.seedLine)?.[1];
const E = await run(`E · SIMULATION_SEED=${generatedSeed} (copiada del log de D) · ANOMALY_RATE=0`, { ...NO_ANOMALIES, SIMULATION_SEED: generatedSeed }, 10);
const F = await run('F · SIMULATION_SEED=54321 · ANOMALY_RATE=0', { ...NO_ANOMALIES, SIMULATION_SEED: '54321' }, 10);

// G y H: el ejemplo de tendencias (semilla 12345 del archivo) con el prefijo de la demostración.
const trendsDir = mkdtempSync(join(tmpdir(), 'followup-repro-'));
const trendsFile = join(trendsDir, 'tendencias.json');
writeFileSync(trendsFile, readFileSync(join(projectDir, 'scenarios', 'tendencias-cpu-disco.json'), 'utf8').replaceAll('followup-local-01-', `${PREFIX}-`));
let G;
let H;
try {
  G = await run('G · SCENARIO_FILE con tendencias (seed 12345 del archivo)', { SCENARIO_FILE: trendsFile }, 10);
  H = await run('H · SCENARIO_FILE con tendencias (repetición)', { SCENARIO_FILE: trendsFile }, 10);
} finally {
  rmSync(trendsDir, { recursive: true, force: true });
}
// I y J: comportamiento predeterminado de EA3-D5 (sin ANOMALY_RATE → tasa 0,20) con la semilla de A.
const I = await run(`I · SIMULATION_SEED=12345 · tasa predeterminada 0,20 (${ANOMALY_TICKS} ticks)`, { SIMULATION_SEED: '12345' }, 10, ANOMALY_TICKS);
const J = await run(`J · SIMULATION_SEED=12345 · tasa predeterminada (repetición)`, { SIMULATION_SEED: '12345' }, 10, ANOMALY_TICKS);
// Referencia sin anomalías con los mismos ticks que I, para comparar valor por valor.
const K = await run(`K · SIMULATION_SEED=12345 · ANOMALY_RATE=0 (${ANOMALY_TICKS} ticks)`, { ...NO_ANOMALIES, SIMULATION_SEED: '12345' }, 10, ANOMALY_TICKS);
server.close();

const [vA, vB, vC, vD, vE, vF, vG, vH, vI, vJ, vK] = [A, B, C, D, E, F, G, H, I, J, K].map(valueMap);

// Modelo de I: en los ticks de un episodio automático la métrica toma el valor del episodio; en el resto, el de K.
const METRIC_NAMES = ['cpu', 'memory', 'disk'];
let episodeSamples = 0;
let elevatedSamples = 0;
let modelMismatches = 0;
const episodeMetrics = new Set();
for (const [id, rows] of vK) {
  rows.forEach((row, index) => {
    const tick = index + 1;
    METRIC_NAMES.forEach((metric, m) => {
      const episode = anomalyEpisodeAt(DEFAULT_ANOMALY_SETTINGS, 12345, id, metric, tick);
      const expected = episode === null ? row[m] : anomalyValueAt(DEFAULT_ANOMALY_SETTINGS, 12345, episode, tick);
      if (episode !== null) {
        episodeSamples++;
        episodeMetrics.add(metric);
        if (tick >= episode.elevatedFrom && expected >= API_DEFAULT_THRESHOLDS[metric] + ELEVATED_MARGIN) elevatedSamples++;
      }
      if (vI.get(id)?.[index]?.[m] !== expected) modelMismatches++;
    });
  });
}
const ids = [...vA.keys()].sort();
const others = ids.filter((id) => id !== CAM_07);
const PC_01 = `${PREFIX}-pc-01`;
const CAM_03 = `${PREFIX}-cam-03`;
const column = (map, id, index) => map.get(id)?.map((v) => v[index]);
// CPU de pc-01 en los ticks 2–6 del ejemplo: 40, 50, 60, 70, 80 (sin ruido).
const expectedCpuRise = [40, 50, 60, 70, 80].slice(0, Math.max(0, Math.min(TICKS, 6) - 1));

const shown = Math.min(TICKS, 3);
console.log(`\n=== [CPU, RAM, Disco] por dispositivo en los ticks 1–${shown} (A y B) ===`);
for (const id of ids) {
  console.log(`  ${id.padEnd(12)} A: ${JSON.stringify(vA.get(id).slice(0, shown))}`);
  console.log(`  ${''.padEnd(12)} B: ${JSON.stringify(vB.get(id).slice(0, shown))}`);
}

// ── Verificaciones ─────────────────────────────────────────────────────────────
const normalRuns = [A, B, C, D, E, F];
const allNormal = normalRuns.flatMap((r) => r.reports.map((report) => report.body));
let outOfProfile = 0;
let atOrAboveThreshold = 0;
const maxima = { pc: { cpu: 0, memory: 0, disk: 0 }, cam: { cpu: 0, memory: 0, disk: 0 } };
for (const body of allNormal) {
  const type = body.daemonId.includes('-pc-') ? 'pc' : 'cam';
  const [cpu, memory, disk] = valuesOf(body);
  for (const [metric, value] of Object.entries({ cpu, memory, disk })) {
    const [min, max] = PROFILES[type][metric];
    if (value < min || value > max) outOfProfile++;
    if (value >= API_DEFAULT_THRESHOLDS[metric]) atOrAboveThreshold++;
    maxima[type][metric] = Math.max(maxima[type][metric], value);
  }
}

const tsA = new Set(A.reports.map((r) => r.body.resources.timestamp));
const contractKeys = new Set(
  normalRuns.flatMap((r) => r.reports).map((r) => JSON.stringify([Object.keys(r.body).sort(), Object.keys(r.body.resources).sort()])),
);
const EXPECTED_KEYS = JSON.stringify([
  ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt'],
  ['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp'],
]);

const checks = [
  ['Todas las ejecuciones completaron sus ticks', normalRuns.every((r) => r.complete)],
  [`A: 10 dispositivos × ${TICKS} ticks`, ids.length === 10 && ids.every((id) => vA.get(id).length === TICKS)],
  ['A = B: valores idénticos con la misma semilla', sameFor(vA, vB, ids)],
  ['A ≠ B en timestamps: siempre la hora real', B.reports.every((r) => !tsA.has(r.body.resources.timestamp))],
  ['C: cam-07 no envía reportes', !vC.has(CAM_07)],
  ['C: los otros 9 coinciden con A (independencia)', vC.size === 9 && sameFor(vA, vC, others)],
  ['D = E: semilla generada, registrada y reutilizada', generatedSeed !== undefined && sameFor(vD, vE, ids)],
  ['A ≠ F: otra semilla produce otros valores', !sameFor(vA, vF, ids)],
  [`Perfiles: ${allNormal.length * 3} métricas dentro de su rango por tipo`, outOfProfile === 0],
  ['Ninguna métrica normal alcanza los umbrales predeterminados de la API (85/85/90)', atOrAboveThreshold === 0],
  ['Payload: mismas claves del contrato ServerReport v1', contractKeys.size === 1 && [...contractKeys][0] === EXPECTED_KEYS],
  ['Envío: POST /api/v1/reports con Authorization Bearer', normalRuns.flatMap((r) => r.reports).every((r) => r.method === 'POST' && r.path === '/api/v1/reports' && r.bearer)],
  ['G = H: tendencias reproducibles con la semilla del archivo', G.complete && H.complete && sameFor(vG, vH, ids)],
  [`G: CPU de pc-01 sigue la subida programada (${expectedCpuRise.join(', ')})`, JSON.stringify(column(vG, PC_01, 0).slice(1, 1 + expectedCpuRise.length)) === JSON.stringify(expectedCpuRise)],
  ['G vs A (misma semilla): solo cambian CPU de pc-01 y disco de cam-03; todo lo demás es idéntico',
    sameFor(vA, vG, ids.filter((id) => id !== PC_01 && id !== CAM_03)) &&
      JSON.stringify([column(vA, PC_01, 1), column(vA, PC_01, 2), column(vA, CAM_03, 0), column(vA, CAM_03, 1)]) ===
        JSON.stringify([column(vG, PC_01, 1), column(vG, PC_01, 2), column(vG, CAM_03, 0), column(vG, CAM_03, 1)])],
  ['I = J: anomalías automáticas reproducibles con la misma semilla (tasa predeterminada)', I.complete && J.complete && sameFor(vI, vJ, ids)],
  [`I vs K: ${episodeSamples} muestras en episodios automáticos (${[...episodeMetrics].join(', ')}), ${elevatedSamples} elevadas; las ${ids.length * ANOMALY_TICKS * 3 - episodeSamples} restantes son idénticas a la ejecución sin anomalías`,
    K.complete && episodeSamples > 0 && modelMismatches === 0],
  ['K = A en los ticks comunes: ANOMALY_RATE=0 conserva exactamente los valores de EA3-D4',
    ids.every((id) => JSON.stringify(vK.get(id)?.slice(0, TICKS)) === JSON.stringify(vA.get(id)))],
];

console.log('\n=== Máximos observados en operación normal ===');
console.log(`  Computadores: CPU ${maxima.pc.cpu} · RAM ${maxima.pc.memory} · Disco ${maxima.pc.disk}`);
console.log(`  Cámaras IP:   CPU ${maxima.cam.cpu} · RAM ${maxima.cam.memory} · Disco ${maxima.cam.disk}`);

console.log('\n=== Verificaciones ===');
for (const [label, ok] of checks) console.log(`  ${ok ? 'OK   ' : 'FALLA'} ${label}`);
console.log('\n  Nota: los umbrales se verifican localmente con los valores predeterminados de followup-api;');
console.log('  esta demostración no ejecuta el motor de alertas de la API.');
console.log(`\n  Ejemplo de payload (A, primer reporte):\n${JSON.stringify(A.reports[0]?.body, null, 2).replace(/^/gm, '    ')}`);

process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
