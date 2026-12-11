// Utilidades compartidas por las demostraciones de integración con followup-api.
// Ninguna lee ni escribe archivos .env: los procesos se inician sin --env-file y con un entorno controlado.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const projectDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const daemonEntry = join(projectDir, 'dist', 'index.js');

/** Carpeta de followup-api: --api-dir <ruta> o ../followup-api. */
export function apiDirFromArgs(argv = process.argv) {
  const index = argv.indexOf('--api-dir');
  return resolve(index === -1 ? join(projectDir, '..', 'followup-api') : argv[index + 1]);
}

/**
 * Termina con código 1 si falta el Daemon compilado o la API compilada, o si la API compilada no
 * corresponde a su código fuente (ver checkApiBuildFresh).
 */
export function requireBuilds(apiDir) {
  const apiEntry = join(apiDir, 'dist', 'main.js');
  for (const [entry, hint] of [
    [daemonEntry, 'Ejecute primero: npm run build'],
    [apiEntry, `No se encontró la API compilada en ${apiDir}; compile followup-api o indique --api-dir`],
  ]) {
    if (!existsSync(entry)) {
      console.error(`No existe ${entry}. ${hint}`);
      process.exit(1);
    }
  }
  const freshness = checkApiBuildFresh(apiDir);
  if (!freshness.ok) {
    console.error(`La API compilada no corresponde a su código fuente (${freshness.reason}).`);
    console.error('Compile followup-api (npm run build en esa carpeta) antes de la demostración; esta no modifica la API.');
    process.exit(1);
  }
  console.log(`Vigencia de la API compilada: ${freshness.reason}`);
  return apiEntry;
}

/**
 * Comprueba que dist/ de followup-api corresponda a src/ comparando contenido, no fechas (las fechas
 * cambian al copiar o restaurar archivos). Transpila cada src/**\/*.ts (sin pruebas) con el TypeScript y
 * la configuración de la propia API, y lo compara con el .js de dist/. Solo lee archivos.
 * Las diferencias que dependen del análisis de tipos (metadatos de decoradores) se normalizan.
 */
export function checkApiBuildFresh(apiDir) {
  let ts;
  try {
    ts = createRequire(join(apiDir, 'package.json'))('typescript');
  } catch {
    return { ok: false, reason: 'no se encontró typescript en las dependencias de la API para verificar dist/' };
  }
  const configPath = join(apiDir, 'tsconfig.build.json');
  const raw = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(raw.config, ts.sys, apiDir);
  const normalize = (code) =>
    code
      .replace(/\/\/# sourceMappingURL=.*$/m, '')
      .split(/\r?\n/)
      .filter((line) => !/__metadata\("design:|^\s*var _[a-z](, _[a-z])*;$/.test(line))
      .map((line) => line.replace(/typeof \(_[a-z] = typeof (\S+) !== "undefined" && \1\) === "function" \? _[a-z] : Object/g, '$1'))
      .join('\n')
      .trim();
  const srcDir = join(apiDir, 'src');
  const stale = [];
  let compared = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
        const rel = relative(srcDir, path).replace(/\.ts$/, '.js');
        const built = join(apiDir, 'dist', rel);
        compared++;
        if (!existsSync(built)) {
          stale.push(`falta ${rel}`);
          continue;
        }
        const out = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: options, fileName: path }).outputText;
        if (normalize(out) !== normalize(readFileSync(built, 'utf8'))) stale.push(rel);
      }
    }
  };
  walk(srcDir);
  return stale.length === 0
    ? { ok: true, reason: `${compared} archivos de src/ coinciden con dist/ (comparación de contenido)` }
    : { ok: false, reason: `${stale.length} de ${compared} archivos difieren: ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', …' : ''}` };
}

/** Intervalo del barrido de conectividad de la API (ALERT_SWEEP_INTERVAL_MS); no tiene equivalente en el Daemon. */
export const API_SWEEP_INTERVAL_MS = 15_000;

/**
 * Referencia de alertas tomada del Daemon compilado (DEFAULT_ANOMALY_SETTINGS): una sola fuente para
 * los umbrales y las rachas de las demostraciones, alineada con los valores predeterminados de la API.
 * La API se inicia con estos valores fijados explícitamente (apiAlertEnv) y cada demostración
 * comprueba con las alertas reales que la API aplicó ese umbral: la validación sigue siendo independiente.
 */
export async function alertReference() {
  const { DEFAULT_ANOMALY_SETTINGS: s } = await importDist('monitors/anomalies.js');
  return Object.freeze({
    cpu: s.thresholds.cpu,
    memory: s.thresholds.memory,
    disk: s.thresholds.disk,
    open: s.openAfter,
    resolve: s.resolveAfter,
    sweepMs: API_SWEEP_INTERVAL_MS,
  });
}

/** Variables ALERT_* de la API a partir de la referencia (siempre explícitas). */
export function apiAlertEnv(ref) {
  return {
    ALERT_CPU_THRESHOLD: String(ref.cpu),
    ALERT_MEMORY_THRESHOLD: String(ref.memory),
    ALERT_DISK_THRESHOLD: String(ref.disk),
    ALERT_OPEN_AFTER_SAMPLES: String(ref.open),
    ALERT_RESOLVE_AFTER_SAMPLES: String(ref.resolve),
    ALERT_SWEEP_INTERVAL_MS: String(ref.sweepMs),
  };
}

export const METRICS = Object.freeze(['cpu', 'memory', 'disk']);
export const ALERT_KIND = Object.freeze({ cpu: 'cpu_high', memory: 'memory_high', disk: 'disk_high' });

/**
 * Regla de alertas de rendimiento de la API (anomaly-rules.ts), para prever los ticks de apertura y
 * resolución. `series[i]` es el valor del tick i + 1 o null si la API no recibió muestra en ese tick:
 * "consecutivas" se refiere a muestras recibidas, así que un tick sin muestra no corta ni completa
 * una racha. Devuelve [{ openTick, resolveTick | null }].
 */
export function modelAlerts(series, threshold, openAfter, resolveAfter) {
  const events = [];
  let elevated = 0;
  let normal = 0;
  let active;
  series.forEach((value, index) => {
    if (value === null || value === undefined) return;
    if (value >= threshold) {
      elevated++;
      normal = 0;
    } else {
      normal++;
      elevated = 0;
    }
    if (active === undefined && elevated >= openAfter) {
      active = { openTick: index + 1, resolveTick: null };
      events.push(active);
    } else if (active !== undefined && normal >= resolveAfter) {
      active.resolveTick = index + 1;
      active = undefined;
    }
  });
  return events;
}

/**
 * Evita que Windows entre en suspensión o en espera moderna mientras corre la demostración: un proceso
 * auxiliar llama a SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED).
 * Es una solicitud temporal: se libera al terminar ese proceso y no cambia ninguna configuración del sistema.
 * En EA3-D4 y EA3-D5 se observaron pausas de todos los procesos que coincidieron con entradas del equipo
 * en espera moderna (eventos Kernel-Power 506/507). Se desactiva con --no-keep-awake.
 */
export function keepAwake(argv = process.argv) {
  if (process.platform !== 'win32' || argv.includes('--no-keep-awake')) {
    return { active: false, stop: async () => {} };
  }
  const script =
    "Add-Type -Namespace FollowupDemo -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'; " +
    '[void][FollowupDemo.Power]::SetThreadExecutionState([uint32]2147483651); while ($true) { Start-Sleep -Seconds 30 }';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  child.on('error', () => {});
  return { active: true, stop: () => stopProcess({ child, exited }) };
}

/**
 * Eventos de suspensión del equipo (Windows: Kernel-Power 506 entra / 507 sale de la espera moderna;
 * 42 entra / 107 sale de la suspensión clásica) entre dos instantes. Solo lectura del registro de eventos.
 * Devuelve [] en otros sistemas o si el registro no es accesible.
 */
export function standbyEvents(fromMs, toMs) {
  if (process.platform !== 'win32') return [];
  const iso = (ms) => new Date(ms).toISOString();
  const script =
    `$e = Get-WinEvent -FilterHashtable @{ LogName='System'; ProviderName='Microsoft-Windows-Kernel-Power'; Id=506,507,42,107; ` +
    `StartTime=[datetime]::Parse('${iso(fromMs)}').ToLocalTime(); EndTime=[datetime]::Parse('${iso(toMs)}').ToLocalTime() } -ErrorAction SilentlyContinue; ` +
    `$e | Sort-Object TimeCreated | ForEach-Object { $_.TimeCreated.ToUniversalTime().ToString('o') + ' ' + $_.Id }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  const label = { 506: 'entra en espera moderna', 507: 'sale de la espera moderna', 42: 'entra en suspensión', 107: 'sale de la suspensión' };
  return (result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [at, id] = line.split(' ');
      return `${at} ${label[id] ?? id}`;
    });
}

/**
 * Mide el retraso del bucle de eventos de este proceso (la demostración): si el equipo completo se
 * pausa, también se retrasa este proceso. Sirve como evidencia para diagnosticar pausas entre ticks.
 */
export function startLagMonitor(periodMs = 250) {
  const samples = [];
  let expected = Date.now() + periodMs;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    if (lag > 200) samples.push({ at: now, lagMs: lag });
    expected = now + periodMs;
  }, periodMs);
  timer.unref();
  return {
    samples,
    stop: () => clearInterval(timer),
    maxLagMs: () => samples.reduce((max, s) => Math.max(max, s.lagMs), 0),
  };
}

/**
 * Proxy HTTP local entre el Daemon y la API, para inyectar fallos controlados y medir latencias.
 * `decide(body)` recibe el reporte (JSON) y devuelve true si esa petición debe fallar con 503 sin
 * llegar a la API. Registra cada petición: claves del payload, latencia hacia la API y estado.
 */
export async function startFaultProxy(targetBase, decide) {
  const target = new URL(targetBase);
  const requests = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        parsed = undefined;
      }
      const record = { at: Date.now(), path: req.url, method: req.method, body: parsed, injected: false, status: 0, latencyMs: 0 };
      requests.push(record);
      if (parsed !== undefined && decide(parsed)) {
        record.injected = true;
        record.status = 503;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 503, message: 'Fallo inyectado por la demostración' }));
        return;
      }
      const started = Date.now();
      const upstream = httpRequest(
        { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
        (answer) => {
          const parts = [];
          answer.on('data', (chunk) => parts.push(chunk));
          answer.on('end', () => {
            record.status = answer.statusCode ?? 0;
            record.latencyMs = Date.now() - started;
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            res.end(Buffer.concat(parts));
          });
        },
      );
      upstream.on('error', (error) => {
        record.status = 502;
        record.error = error.message;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 502, message: 'API no disponible para el proxy' }));
      });
      upstream.end(body);
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
    isListening: () => server.listening,
  };
}

/** Importa un módulo del Daemon compilado (dist/), para calcular valores esperados con el código de producción. */
export function importDist(path) {
  return import(pathToFileURL(join(projectDir, 'dist', path)).href);
}

/** Clave de prueba aleatoria con el formato que exigen la API y el Daemon (no es una credencial real). */
export function testKey() {
  for (;;) {
    const key = randomBytes(24).toString('base64url');
    if (new Set(key).size >= 10) return key;
  }
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

/** Entorno heredado sin variables que puedan cambiar el comportamiento de la API o del Daemon. */
export function baseEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(PG|ALERT_|ANOMALY_|DAEMON_|SCENARIO_|SIMULATION_|REPORT_|DASHBOARD_|DATABASE)/i.test(key) ||
      /^(STORAGE|PORT|HOST|CORS_ORIGINS|MAX_SERVERS|API_BASE_URL|MONITOR_INTERVAL_MS|LOG_LEVEL|NODE_OPTIONS)$/i.test(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

/** Inicia `node <entry>` y entrega cada línea de stdout y stderr a onLine. */
export function startProcess(entry, cwd, env, onLine) {
  const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  for (const stream of [child.stdout, child.stderr]) {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) onLine(line);
    });
  }
  return { child, exited };
}

export async function stopProcess(proc) {
  if (proc === undefined || proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  proc.child.kill();
  await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 5000))]);
}

export function isStopped(proc) {
  return proc === undefined || proc.child.exitCode !== null || proc.child.signalCode !== null;
}

/**
 * Inicia una instancia aislada de la API (STORAGE=memory, 127.0.0.1, puerto libre) y espera a que escuche.
 * `extraEnv` permite fijar explícitamente la configuración de alertas. Las líneas de alertas se guardan en apiLines.
 */
export async function startIsolatedApi(apiDir, apiEntry, key, extraEnv = {}) {
  const port = await freePort();
  const apiLines = [];
  let ready;
  const readyPromise = new Promise((r) => (ready = r));
  const proc = startProcess(
    apiEntry,
    apiDir,
    { ...baseEnv(), STORAGE: 'memory', HOST: '127.0.0.1', PORT: String(port), DAEMON_API_KEY: key, ...extraEnv },
    (line) => {
      if (line.includes('API escuchando')) ready(true);
      if (/Alerta (abierta|resuelta)|Configuración inválida|No se pudo/.test(line)) apiLines.push(line.replace(/\x1b\[[0-9;]*m/g, '').trim());
    },
  );
  const ok = await Promise.race([readyPromise, proc.exited.then(() => false), sleep(30_000).then(() => false)]);
  if (!ok) {
    await stopProcess(proc);
    throw new Error(`La API no arrancó. Registro: ${apiLines.join(' | ')}`);
  }
  return { proc, base: `http://127.0.0.1:${port}`, apiLines };
}

export async function getJson(base, path) {
  const response = await fetch(`${base}${path}`);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

/**
 * Mayor separación entre el inicio de dos ticks consecutivos (hasta lastTick + 1), en ms.
 * Sirve para detectar pausas ajenas al Daemon (equipo suspendido, carga extrema): si un tick tarda
 * mucho más que el intervalo, la API puede declarar offline a los dispositivos aunque el escenario no lo indique.
 */
export function maxTickGap(log, lastTick) {
  let max = { gapMs: 0, afterTick: undefined };
  for (let tick = 1; tick <= lastTick; tick++) {
    const a = log.tickStartedAt.get(tick);
    const b = log.tickStartedAt.get(tick + 1);
    if (a !== undefined && b !== undefined && b - a > max.gapMs) max = { gapMs: b - a, afterTick: tick };
  }
  return max;
}

/**
 * Lector del log del Daemon: tick en curso, inicio de cada tick, métricas por dispositivo y tick,
 * ticks [offline], transiciones y HTTP 201 aceptados.
 */
export function createDaemonLogReader() {
  const state = {
    currentTick: 0,
    tickStartedAt: new Map(),
    logged: new Map(),
    offlineTicks: new Map(),
    transitions: [],
    trendEdges: [],
    /** [deviceId, 'inicia' | 'terminó', métrica (cpu | memory | disk), tick] */
    anomalyEdges: [],
    accepted: new Map(),
    unavailable: new Map(),
    rejected: new Map(),
    /** Resultados (enviado, no disponible, rechazado u offline) registrados mientras corría cada tick. */
    tickResults: new Map(),
    /** Momento del último resultado de cada tick: tickEndedAt − tickStartedAt es la duración del tick. */
    tickEndedAt: new Map(),
    warnings: [],
    errors: [],
    diagnostics: [],
    lines: [],
  };
  const push = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  const result = () => {
    state.tickResults.set(state.currentTick, (state.tickResults.get(state.currentTick) ?? 0) + 1);
    state.tickEndedAt.set(state.currentTick, Date.now());
  };
  const METRIC_OF = { CPU: 'cpu', RAM: 'memory', Disco: 'disk' };
  state.onLine = (line) => {
    state.lines.push(line);
    let m;
    if ((m = /\[Monitoring\] Tick (\d+)$/.exec(line))) {
      state.currentTick = Number(m[1]);
      state.tickStartedAt.set(state.currentTick, Date.now());
    } else if ((m = /\[Monitoring\] (\S+) \| CPU ([\d.]+) % \| RAM ([\d.]+) % \| Disco ([\d.]+) %/.exec(line))) {
      if (!state.logged.has(m[1])) state.logged.set(m[1], new Map());
      state.logged.get(m[1]).set(state.currentTick, [Number(m[2]), Number(m[3]), Number(m[4])]);
    } else if ((m = /\[Monitoring\] \[offline\] (\S+)/.exec(line))) {
      push(state.offlineTicks, m[1], state.currentTick);
      result();
    } else if ((m = /\[Monitoring\] (\S+): (desconectado|reconectado) en el tick (\d+)/.exec(line))) {
      state.transitions.push([m[1], m[2], Number(m[3])]);
    } else if ((m = /\[Monitoring\] (\S+): (inicia tendencia|terminó la tendencia)/.exec(line))) {
      state.trendEdges.push([m[1], m[2], state.currentTick]);
    } else if ((m = /\[Monitoring\] (\S+): inicia anomalía automática en el tick (\d+) · (CPU|RAM|Disco) /.exec(line))) {
      state.anomalyEdges.push([m[1], 'inicia', METRIC_OF[m[3]], Number(m[2])]);
    } else if ((m = /\[Monitoring\] (\S+): terminó la anomalía automática de (CPU|RAM|Disco) .*recuperación desde el tick (\d+)/.exec(line))) {
      state.anomalyEdges.push([m[1], 'terminó', METRIC_OF[m[2]], Number(m[3])]);
    } else if ((m = /\[Api\] (\S+): reporte enviado HTTP 201/.exec(line))) {
      push(state.accepted, m[1], state.currentTick);
      result();
    } else if ((m = /\[Api\] (\S+): API no disponible/.exec(line))) {
      push(state.unavailable, m[1], state.currentTick);
      result();
    } else if ((m = /\[Api\] (\S+): reporte rechazado/.exec(line))) {
      push(state.rejected, m[1], state.currentTick);
      result();
    } else if (/ ERROR /.test(line)) {
      state.errors.push(line);
    } else if (/ WARN /.test(line)) {
      state.warnings.push(line);
    } else if (/ DEBUG \[Monitoring\] (?!Tick \d+$)/.test(line)) {
      state.diagnostics.push(line);
    }
  };
  return state;
}
