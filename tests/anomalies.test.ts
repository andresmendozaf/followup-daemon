import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ConfigError, loadConfig } from '../src/config/index.js';
import { combineScenarios, parseScenarioFile, resolveAnomalySettings } from '../src/config/scenarioFile.js';
import {
  ANOMALY_METRICS,
  anomalyEpisodeAt,
  anomalyEpisodesBetween,
  anomalySettingsIssues,
  anomalyValueAt,
  buildAnomalySettings,
  cycleTicks,
  DEFAULT_ANOMALY_SETTINGS,
  ELEVATED_MARGIN,
  episodeStartProbability,
  maxAnomalyRate,
  normalCeiling,
  type AnomalyEpisode,
  type AnomalyMetric,
  type AnomalySettings,
} from '../src/monitors/anomalies.js';
import { DEVICE_PROFILES } from '../src/monitors/deviceProfiles.js';
import { createDeviceRegistry } from '../src/monitors/deviceRegistry.js';
import { mergeWindows, ScenarioController, unknownScenarioDeviceWarnings, type ScenarioConfig } from '../src/monitors/scenarioController.js';
import type { Trend } from '../src/monitors/trends.js';
import type { SendResult } from '../src/services/reportSender.js';
import {
  anomalyEdgesAt,
  createSimulationTick,
  episodeApplication,
  metricDecisionAt,
  type MetricOrigin,
} from '../src/services/simulationTick.js';
import type { ServerReport } from '../src/types/report.js';

const SEED = 12345;
const DEVICES = createDeviceRegistry('an');
const IDS = DEVICES.map((d) => d.deviceId);
const PC1 = 'an-pc-01';
const CAM7 = 'an-cam-07';
const ACCEPTED: SendResult = { kind: 'accepted', status: 201, outcome: 'created', latest: true };
const METRIC_INDEX: Record<AnomalyMetric, 0 | 1 | 2> = { cpu: 0, memory: 1, disk: 2 };

function controller(
  anomalies: AnomalySettings | undefined,
  extra: Partial<ScenarioConfig> & { windows?: Record<string, Array<{ fromTick: number; toTick: number }>>; trendList?: Trend[] } = {},
) {
  const trends = new Map<string, Trend[]>();
  for (const t of extra.trendList ?? []) trends.set(t.device, [...(trends.get(t.device) ?? []), t]);
  return new ScenarioController({
    highCpuDevices: extra.highCpuDevices ?? new Set(),
    highRamDevices: extra.highRamDevices ?? new Set(),
    disconnectedDevices: extra.disconnectedDevices ?? new Set(),
    disconnectionWindows: new Map(Object.entries(extra.windows ?? {}).map(([id, w]) => [id, mergeWindows(w).windows])),
    trends,
    ...(anomalies !== undefined && { anomalies }),
  });
}

type Values = [number, number, number];

/** Ejecuta los ticks 1..n con el tick de producción; null = sin reporte en ese tick. */
async function run(ctrl: ScenarioController, ticks: number, seed = SEED) {
  const reports: ServerReport[] = [];
  const edges: string[] = [];
  const runTick = createSimulationTick({
    devices: DEVICES,
    scenarios: ctrl,
    seed,
    intervalMs: 5000,
    sender: { send: async (r: ServerReport) => (reports.push(r), ACCEPTED) },
    observer: { onAnomalyEdge: (id, e, t) => edges.push(`${id} ${e.episode.metric} ${e.kind} ${t}`) },
  });
  const values = new Map<string, Array<Values | null>>(IDS.map((id) => [id, []]));
  const origins = new Map<string, Array<Record<AnomalyMetric, MetricOrigin> | null>>(IDS.map((id) => [id, []]));
  for (let t = 1; t <= ticks; t++) {
    for (const r of (await runTick(t)).devices) {
      values.get(r.deviceId)!.push(r.status === 'sent' ? [r.metrics.cpuUsagePercent, r.metrics.memoryUsagePercent, r.metrics.diskUsagePercent] : null);
      origins.get(r.deviceId)!.push(r.status === 'sent' ? { ...r.origins } : null);
    }
  }
  return { values, origins, reports, edges };
}

/**
 * Regla de alertas de followup-api (anomaly-rules.ts), reimplementada aquí como validación
 * independiente: abrir con N muestras recibidas consecutivas ≥ umbral; resolver con M < umbral.
 * Las muestras ausentes (null) no cortan ni completan rachas.
 */
function alertEvents(series: Array<number | null>, threshold: number, openAfter: number, resolveAfter: number) {
  const events: Array<{ open: number; resolve: number | null }> = [];
  let elevated = 0;
  let normal = 0;
  let active: { open: number; resolve: number | null } | undefined;
  series.forEach((value, index) => {
    if (value === null) return;
    if (value >= threshold) {
      elevated++;
      normal = 0;
    } else {
      normal++;
      elevated = 0;
    }
    if (active === undefined && elevated >= openAfter) {
      active = { open: index + 1, resolve: null };
      events.push(active);
    } else if (active !== undefined && normal >= resolveAfter) {
      active.resolve = index + 1;
      active = undefined;
    }
  });
  return events;
}

const elevatedCount = (episode: AnomalyEpisode, toTick: number) => Math.max(0, Math.min(episode.endTick, toTick) - episode.elevatedFrom + 1);

/** Proporción planificada: ticks de meseta / (dispositivos × métricas × ticks). */
function plannedRate(settings: AnomalySettings, seeds: readonly number[], ticks: number) {
  let elevated = 0;
  const perSeed: number[] = [];
  for (const seed of seeds) {
    let seedElevated = 0;
    for (const id of IDS) {
      for (const metric of ANOMALY_METRICS) {
        for (const episode of anomalyEpisodesBetween(settings, seed, id, metric, 1, ticks)) seedElevated += elevatedCount(episode, ticks);
      }
    }
    perSeed.push(seedElevated / (IDS.length * 3 * ticks));
    elevated += seedElevated;
  }
  return { aggregate: elevated / (seeds.length * IDS.length * 3 * ticks), perSeed };
}

const SEEDS = Array.from({ length: 20 }, (_, i) => 1000 + i * 7919);

describe('anomalías automáticas: configuración', () => {
  test('valores predeterminados alineados con la API y derivados de la meseta y la recuperación', () => {
    assert.deepEqual(DEFAULT_ANOMALY_SETTINGS, {
      rate: 0.2,
      thresholds: { cpu: 85, memory: 85, disk: 90 },
      openAfter: 5,
      resolveAfter: 3,
      episodeTicks: 6,
      recoveryTicks: 4,
      rampTicks: 0,
    });
    assert.deepEqual(anomalySettingsIssues(DEFAULT_ANOMALY_SETTINGS), []);
    assert.equal(cycleTicks(DEFAULT_ANOMALY_SETTINGS), 10);
    assert.equal(maxAnomalyRate(DEFAULT_ANOMALY_SETTINGS), 0.6);
    assert.ok(Math.abs(episodeStartProbability(DEFAULT_ANOMALY_SETTINGS) - 1 / 3) < 1e-12, 'p = r × B / E = 0,2 × 10 / 6');
    const derived = buildAnomalySettings({ openAfter: 8, resolveAfter: 6 });
    assert.equal(derived.episodeTicks, 9, 'sin episodeTicks: openAfter + 1');
    assert.equal(derived.recoveryTicks, 7, 'sin recoveryTicks: resolveAfter + 1');
  });

  test('tasa: 0 y 1 son límites válidos; fuera de 0–1 o no numérica es un error', () => {
    assert.deepEqual(anomalySettingsIssues(buildAnomalySettings({ rate: 0 })), []);
    assert.deepEqual(anomalySettingsIssues(buildAnomalySettings({ rate: 1, episodeTicks: 6, recoveryTicks: 3, openAfter: 5, resolveAfter: 3 })).length, 1, '1 supera la tasa máxima 6/9');
    for (const rate of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.match(anomalySettingsIssues(buildAnomalySettings({ rate }))[0]!, /^rate: debe ser un número entre 0 y 1/, String(rate));
    }
  });

  test('configuraciones incompatibles: umbral bajo el techo de los perfiles, meseta o recuperación cortas, tasa inalcanzable', () => {
    assert.equal(normalCeiling('cpu'), 75);
    assert.equal(normalCeiling('memory'), 80);
    assert.equal(normalCeiling('disk'), 80);
    const issue = (input: Parameters<typeof buildAnomalySettings>[0]) => anomalySettingsIssues(buildAnomalySettings(input));
    assert.match(issue({ thresholds: { cpu: 75 } })[0]!, /thresholds\.cpu: 75 no es compatible con los perfiles: .*llega hasta 75 %/);
    assert.match(issue({ thresholds: { memory: 60 } })[0]!, /thresholds\.memory: 60 no es compatible/);
    assert.deepEqual(issue({ thresholds: { memory: 80.1 } }), [], 'basta con superar el techo');
    assert.match(issue({ thresholds: { disk: 99.5 } })[0]!, /no deja valores elevados posibles: debe ser como máximo 99/);
    assert.match(issue({ thresholds: { cpu: 85.25 } })[0]!, /un decimal como máximo/);
    assert.match(issue({ episodeTicks: 4 })[0]!, /episodeTicks: 4 ticks elevados no alcanzan para abrir una alerta, que requiere 5/);
    assert.match(issue({ recoveryTicks: 2 })[0]!, /recoveryTicks: 2 ticks normales no alcanzan para resolver una alerta, que requiere 3/);
    assert.match(issue({ rampTicks: 101 })[0]!, /rampTicks: debe ser un entero entre 0 y 100/);
    assert.match(issue({ openAfter: 0 })[0]!, /openAfter: debe ser un entero entre 1 y 100/);
    assert.match(issue({ rate: 0.7 })[0]!, /rate: 0.7 no es alcanzable: con episodios de 6 ticks en ciclos de 10 .* la tasa máxima es 60 %/);
    assert.deepEqual(issue({ rate: 0.6 }), [], 'la tasa máxima exacta es alcanzable');
  });

  test('ANOMALY_RATE: opcional, 0 a 1 con punto decimal; vacía o con otro formato es un error', () => {
    const base = { DAEMON_API_KEY: 'test-key_0123456789abcdefghijklmnopqrstuv' };
    assert.equal(loadConfig(base).anomalyRate, undefined);
    for (const [raw, value] of [['0', 0], ['0.2', 0.2], ['0.05', 0.05], ['1', 1], [' 0.25 ', 0.25]] as const) {
      assert.equal(loadConfig({ ...base, ANOMALY_RATE: raw }).anomalyRate, value, raw);
    }
    for (const raw of ['', '0,2', '20%', '1.5', '-0.1', '.2', '2e-1', 'abc']) {
      assert.throws(() => loadConfig({ ...base, ANOMALY_RATE: raw }), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.startsWith('ANOMALY_RATE:')), raw);
    }
  });

  test('precedencia de la tasa: ANOMALY_RATE > SCENARIO_FILE > 0,20, con aviso si difieren', () => {
    assert.deepEqual(
      { ...resolveAnomalySettings(undefined, undefined), settings: undefined },
      { settings: undefined, rateOrigin: 'default', warning: undefined, issues: [] },
    );
    assert.equal(resolveAnomalySettings(undefined, undefined).settings.rate, 0.2);
    const fromFile = resolveAnomalySettings(undefined, { rate: 0.1, episodeTicks: 8 });
    assert.equal(fromFile.rateOrigin, 'SCENARIO_FILE');
    assert.equal(fromFile.settings.rate, 0.1);
    assert.equal(fromFile.settings.episodeTicks, 8);
    const fromEnv = resolveAnomalySettings(0, { rate: 0.1 });
    assert.equal(fromEnv.rateOrigin, 'ANOMALY_RATE');
    assert.equal(fromEnv.settings.rate, 0);
    assert.match(fromEnv.warning!, /ANOMALY_RATE=0 tiene prioridad sobre "anomalies.rate": 0.1/);
    assert.equal(resolveAnomalySettings(0.2, { rate: 0.2 }).warning, undefined, 'mismo valor: sin aviso');
    assert.match(resolveAnomalySettings(0.9, undefined).issues[0]!, /^ANOMALY_RATE: 0.9 no es alcanzable/);
    assert.match(resolveAnomalySettings(undefined, { thresholds: { disk: 70 } }).issues[0]!, /^anomalies\.thresholds\.disk: 70 no es compatible/);
  });

  test('identificadores inexistentes en SCENARIO_*: aviso, no error', () => {
    const known = new Set(IDS);
    const config: ScenarioConfig = {
      highCpuDevices: new Set([PC1, 'an-pc-99']),
      highRamDevices: new Set(),
      disconnectedDevices: new Set(['followup-local-01-cam-07']),
    };
    const warnings = unknownScenarioDeviceWarnings(config, known);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /^SCENARIO_HIGH_CPU_DEVICES: "an-pc-99" no corresponde a ningún dispositivo y no tiene efecto/);
    assert.match(warnings[1]!, /^SCENARIO_DISCONNECTED_DEVICES: "followup-local-01-cam-07"/);
    assert.deepEqual(unknownScenarioDeviceWarnings({ ...config, highCpuDevices: new Set([PC1]), disconnectedDevices: new Set() }, known), []);
  });
});

describe('SCENARIO_FILE: sección anomalies', () => {
  const parse = (data: unknown) => parseScenarioFile(JSON.stringify(data), '/tmp/escenario.json', new Set(IDS));

  test('sección completa, parcial o vacía; los campos ausentes toman el valor predeterminado', () => {
    const full = {
      rate: 0.15,
      thresholds: { cpu: 88, memory: 86.5, disk: 93 },
      openAfter: 4,
      resolveAfter: 2,
      episodeTicks: 7,
      recoveryTicks: 5,
      rampTicks: 2,
    };
    assert.deepEqual(parse({ version: 1, anomalies: full }).file?.anomalies, full);
    const partial = parse({ version: 1, anomalies: { thresholds: { disk: 95 } } }).file!;
    const resolved = resolveAnomalySettings(undefined, partial.anomalies).settings;
    assert.deepEqual(resolved.thresholds, { cpu: 85, memory: 85, disk: 95 });
    assert.equal(resolved.rate, 0.2);
    assert.equal(parse({ version: 1 }).file?.anomalies, undefined, 'sin sección: undefined');
  });

  test('errores de estructura, campos y tipos', () => {
    const issues = (anomalies: unknown) => parse({ version: 1, anomalies }).issues;
    assert.match(issues([])[0]!, /^anomalies: debe ser un objeto/);
    assert.match(issues({ rate: 0.2, ratio: 1 })[0]!, /^anomalies: campo no admitido "ratio"/);
    assert.match(issues({ rate: '0.2' })[0]!, /^anomalies\.rate: debe ser un número; se recibió "0.2"/);
    assert.match(issues({ episodeTicks: null })[0]!, /^anomalies\.episodeTicks: debe ser un número; se recibió null/);
    assert.match(issues({ thresholds: 85 })[0]!, /^anomalies\.thresholds: debe ser un objeto/);
    assert.match(issues({ thresholds: { gpu: 90 } })[0]!, /^anomalies\.thresholds: campo no admitido "gpu"/);
    assert.match(issues({ thresholds: { cpu: '90' } })[0]!, /^anomalies\.thresholds\.cpu: debe ser un número/);
  });

  test('compatibilidad: los archivos de EA3-D3 y EA3-D4 siguen siendo válidos y desactivan las anomalías', () => {
    for (const name of ['desconexion-cam-07.json', 'tendencias-cpu-disco.json']) {
      const content = readFileSync(join('scenarios', name), 'utf8');
      const known = new Set(createDeviceRegistry('followup-local-01').map((d) => d.deviceId));
      const { file, issues } = parseScenarioFile(content, name, known);
      assert.deepEqual(issues, [], name);
      assert.equal(file?.anomalies?.rate, 0, `${name}: tasa 0 explícita`);
      assert.equal(resolveAnomalySettings(undefined, file?.anomalies).settings.rate, 0);
    }
    const legacy = parse({ version: 1, seed: 1, disconnections: [{ device: CAM7, fromTick: 5, toTick: 10 }] });
    assert.deepEqual(legacy.issues, [], 'un archivo sin la sección sigue siendo válido');
    assert.equal(resolveAnomalySettings(undefined, legacy.file?.anomalies).settings.rate, 0.2, 'y usa la tasa predeterminada');
  });

  test('el ejemplo scenarios/anomalias-demo.json es válido y compatible', () => {
    const content = readFileSync(join('scenarios', 'anomalias-demo.json'), 'utf8');
    const known = new Set(createDeviceRegistry('followup-local-01').map((d) => d.deviceId));
    const { file, issues } = parseScenarioFile(content, 'anomalias-demo.json', known);
    assert.deepEqual(issues, []);
    assert.deepEqual(resolveAnomalySettings(undefined, file?.anomalies).issues, []);
  });
});

describe('anomalías automáticas: episodios', () => {
  test('tasa 0 o sin configuración: ningún episodio y valores idénticos a EA3-D4', async () => {
    const zero = buildAnomalySettings({ rate: 0 });
    for (const id of IDS) {
      for (const metric of ANOMALY_METRICS) {
        assert.deepEqual(anomalyEpisodesBetween(zero, SEED, id, metric, 1, 500), []);
        assert.equal(anomalyEpisodeAt(undefined, SEED, id, metric, 3), null);
      }
    }
    const withZero = await run(controller(zero), 40);
    const without = await run(controller(undefined), 40);
    assert.deepEqual(withZero.values, without.values);
    assert.deepEqual(withZero.edges, []);
    assert.ok([...withZero.origins.values()].flat().every((o) => o !== null && Object.values(o).every((v) => v === 'profile')));
  });

  test('estructura: meseta ≥ openAfter sobre el umbral, recuperación ≥ resolveAfter y ningún episodio truncado al inicio', () => {
    for (const settings of [DEFAULT_ANOMALY_SETTINGS, buildAnomalySettings({ rate: 0.5, rampTicks: 3, episodeTicks: 7, recoveryTicks: 5 })]) {
      for (const seed of SEEDS.slice(0, 5)) {
        for (const id of IDS) {
          for (const metric of ANOMALY_METRICS) {
            const episodes = anomalyEpisodesBetween(settings, seed, id, metric, 1, 400);
            for (const [i, e] of episodes.entries()) {
              assert.ok(e.startTick >= 1);
              assert.equal(e.elevatedFrom - e.startTick, settings.rampTicks);
              assert.equal(e.endTick - e.elevatedFrom + 1, settings.episodeTicks);
              assert.ok(settings.episodeTicks >= settings.openAfter);
              const next = episodes[i + 1];
              if (next !== undefined) assert.ok(next.elevatedFrom - e.endTick - 1 >= settings.recoveryTicks, 'muestras normales entre mesetas');
            }
          }
        }
      }
    }
  });

  test('valores: meseta en [umbral + 1, 100] y rampa creciente bajo el umbral, con umbrales diferenciados', () => {
    const settings = buildAnomalySettings({ rate: 0.4, rampTicks: 3, thresholds: { cpu: 90, memory: 82, disk: 95 } });
    assert.deepEqual(anomalySettingsIssues(settings), []);
    let plateaus = 0;
    for (const seed of SEEDS.slice(0, 4)) {
      for (const id of IDS) {
        for (const metric of ANOMALY_METRICS) {
          const threshold = settings.thresholds[metric];
          for (const e of anomalyEpisodesBetween(settings, seed, id, metric, 1, 200)) {
            const ramp: number[] = [];
            for (let t = e.startTick; t <= e.endTick; t++) {
              const value = anomalyValueAt(settings, seed, e, t);
              assert.ok(Number.isInteger(Math.round(value * 10)) && Math.abs(value * 10 - Math.round(value * 10)) < 1e-9, 'un decimal');
              if (t < e.elevatedFrom) {
                assert.ok(value < threshold && value >= normalCeiling(metric), `rampa ${value} < ${threshold}`);
                ramp.push(value);
              } else {
                assert.ok(value >= threshold + ELEVATED_MARGIN && value <= 100, `meseta ${metric} ${value}`);
                plateaus++;
              }
            }
            assert.ok(ramp.every((v, i) => i === 0 || v > ramp[i - 1]!), 'rampa creciente');
          }
        }
      }
    }
    assert.ok(plateaus > 1000);
    assert.throws(() => anomalyValueAt(settings, SEED, { device: PC1, metric: 'cpu', startTick: 5, elevatedFrom: 5, endTick: 10, threshold: 90 }, 11), RangeError);
  });

  test('proporción automática: 20 semillas × 10 dispositivos × 3 métricas × 2000 ticks, dentro de ±0,01 de la tasa', () => {
    // Tolerancia: cada par aporta ~200 ciclos de Bernoulli(p) con E muestras; la desviación estándar
    // de la proporción agregada es ≈ E·√(p(1−p)·ciclos) / ticks / √pares ≈ 0,0008 con los valores
    // predeterminados, por lo que ±0,01 es más de 10 desviaciones. El sesgo del ciclo parcial inicial
    // (sin episodio) es ≤ (B − 1)/2000. Las semillas son fijas: la prueba es determinista.
    const cases: Array<[string, AnomalySettings]> = [
      ['predeterminada (0,20)', DEFAULT_ANOMALY_SETTINGS],
      ['0,05', buildAnomalySettings({ rate: 0.05 })],
      ['0,50', buildAnomalySettings({ rate: 0.5 })],
      ['0,20 con rampa y episodios largos', buildAnomalySettings({ rampTicks: 2, episodeTicks: 8, recoveryTicks: 12 })],
    ];
    for (const [label, settings] of cases) {
      const { aggregate, perSeed } = plannedRate(settings, SEEDS, 2000);
      assert.ok(Math.abs(aggregate - settings.rate) <= 0.01, `${label}: ${aggregate}`);
      // Por semilla (30 pares): desviación ≈ 0,004 → ±0,02 son 5 desviaciones.
      assert.ok(perSeed.every((r) => Math.abs(r - settings.rate) <= 0.02), `${label}: ${perSeed.join(', ')}`);
    }
  });

  test('la proporción no se fuerza en cada ciclo: varía entre ticks', () => {
    const perTick: number[] = [];
    for (let tick = 1; tick <= 200; tick++) {
      let elevated = 0;
      for (const id of IDS) {
        for (const metric of ANOMALY_METRICS) {
          const e = anomalyEpisodeAt(DEFAULT_ANOMALY_SETTINGS, SEED, id, metric, tick);
          if (e !== null && tick >= e.elevatedFrom) elevated++;
        }
      }
      perTick.push(elevated / 30);
    }
    assert.ok(Math.min(...perTick) < 0.15 && Math.max(...perTick) > 0.25, `${Math.min(...perTick)}–${Math.max(...perTick)}`);
    const mean = perTick.reduce((a, b) => a + b, 0) / perTick.length;
    assert.ok(Math.abs(mean - 0.2) < 0.05, `media ${mean}`);
  });

  test('reproducibilidad e independencia entre dispositivos y métricas', () => {
    const plan = (seed: number, ids: readonly string[]) =>
      ids.flatMap((id) => ANOMALY_METRICS.map((m) => JSON.stringify(anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, seed, id, m, 1, 300))));
    assert.deepEqual(plan(SEED, IDS), plan(SEED, IDS), 'misma semilla, mismos episodios');
    assert.notDeepEqual(plan(SEED, IDS), plan(SEED + 1, IDS), 'otra semilla, otros episodios');
    assert.deepEqual(plan(SEED, [PC1]), plan(SEED, IDS).slice(0, 3), 'los episodios de un dispositivo no dependen de los demás');
    const cpu = anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, PC1, 'cpu', 1, 300).map((e) => e.startTick);
    const ram = anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, PC1, 'memory', 1, 300).map((e) => e.startTick);
    assert.notDeepEqual(cpu, ram, 'cada métrica tiene su propio calendario');
    const starts = new Set(IDS.map((id) => anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, id, 'cpu', 1, 100)[0]?.startTick));
    assert.ok(starts.size > 3, 'el desfase evita que todos los pares comiencen a la vez');
  });

  test('regla de alertas: cada episodio completo abre una alerta y la resuelve en la recuperación', async () => {
    const settings = DEFAULT_ANOMALY_SETTINGS;
    const { values } = await run(controller(settings), 150);
    let opened = 0;
    for (const id of IDS) {
      for (const metric of ANOMALY_METRICS) {
        const series = values.get(id)!.map((v) => (v === null ? null : v[METRIC_INDEX[metric]]));
        const events = alertEvents(series, settings.thresholds[metric], settings.openAfter, settings.resolveAfter);
        const episodes = anomalyEpisodesBetween(settings, SEED, id, metric, 1, 150).filter((e) => e.endTick + settings.resolveAfter <= 150);
        const expected = episodes.map((e) => ({ open: e.elevatedFrom + settings.openAfter - 1, resolve: e.endTick + settings.resolveAfter }));
        assert.deepEqual(events.slice(0, expected.length), expected, `${id} ${metric}`);
        opened += expected.length;
      }
    }
    assert.ok(opened > 100, `${opened} alertas previstas`);
  });
});

describe('anomalías automáticas: precedencia y tick de producción', () => {
  const findEpisode = (id: string, metric: AnomalyMetric, after = 1) =>
    anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, id, metric, after, 500)[0]!;

  test('desconexión > carga forzada > tendencia > anomalía automática > perfil', () => {
    const e = findEpisode(PC1, 'cpu', 2);
    const t = e.elevatedFrom;
    const trend: Trend = { device: PC1, metric: 'cpu', fromTick: t, toTick: t, fromValue: 50, toValue: 50, noise: 0 };
    const auto = controller(DEFAULT_ANOMALY_SETTINGS);
    assert.equal(metricDecisionAt(auto, PC1, 'cpu', t, SEED).origin, 'anomaly');
    assert.equal(metricDecisionAt(auto, PC1, 'cpu', t, SEED).episode?.startTick, e.startTick);
    assert.equal(metricDecisionAt(auto, PC1, 'cpu', e.endTick + 1, SEED).origin, 'profile');
    assert.equal(metricDecisionAt(controller(DEFAULT_ANOMALY_SETTINGS, { trendList: [trend] }), PC1, 'cpu', t, SEED).origin, 'trend');
    const forced = controller(DEFAULT_ANOMALY_SETTINGS, { trendList: [trend], highCpuDevices: new Set([PC1]) });
    assert.equal(metricDecisionAt(forced, PC1, 'cpu', t, SEED).origin, 'forced');
    assert.deepEqual(episodeApplication(forced, e, SEED), { elevatedTicks: 6, applied: 0, byDisconnection: 0, byForced: 6, byTrend: 0 });
    assert.deepEqual(episodeApplication(controller(DEFAULT_ANOMALY_SETTINGS, { trendList: [trend] }), e, SEED), {
      elevatedTicks: 6, applied: 5, byDisconnection: 0, byForced: 0, byTrend: 1,
    });
    const windowed = controller(DEFAULT_ANOMALY_SETTINGS, { windows: { [PC1]: [{ fromTick: t, toTick: t + 1 }] } });
    assert.deepEqual(episodeApplication(windowed, e, SEED), { elevatedTicks: 6, applied: 4, byDisconnection: 2, byForced: 0, byTrend: 0 });
  });

  test('las anomalías forzadas y las tendencias no se cuentan como automáticas y no alteran otras métricas', async () => {
    const TICKS = 120;
    assert.ok(anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, PC1, 'cpu', 1, TICKS).length > 0, 'precondición: hay episodios de CPU planificados');
    const plain = await run(controller(DEFAULT_ANOMALY_SETTINGS), TICKS);
    const trendList: Trend[] = [{ device: PC1, metric: 'disk', fromTick: 1, toTick: TICKS, fromValue: 50, toValue: 50, noise: 0 }];
    const mixed = await run(controller(DEFAULT_ANOMALY_SETTINGS, { highCpuDevices: new Set([PC1]), trendList }), TICKS);
    const origins = mixed.origins.get(PC1)!;
    assert.ok(origins.every((o) => o!.cpu === 'forced' && o!.disk === 'trend'), 'CPU forzada y disco programado en todos los ticks');
    for (let i = 0; i < TICKS; i++) {
      assert.equal(mixed.values.get(PC1)![i]![1], plain.values.get(PC1)![i]![1], 'la RAM de pc-01 no cambia');
      assert.equal(origins[i]!.memory, plain.origins.get(PC1)![i]!.memory);
    }
    for (const id of IDS.filter((x) => x !== PC1)) assert.deepEqual(mixed.values.get(id), plain.values.get(id), `${id} no cambia`);
    const autoCpu = plain.origins.get(PC1)!.filter((o) => o!.cpu === 'anomaly').length;
    assert.ok(autoCpu > 0 && origins.filter((o) => o!.cpu === 'anomaly').length === 0, 'los episodios de CPU quedan planificados pero no aplicados');
  });

  test('desconexión durante un episodio: no envía; al volver retoma el tick actual y la API vería la racha completa', async () => {
    const e = findEpisode(CAM7, 'disk', 3);
    const window = { fromTick: e.elevatedFrom + 1, toTick: e.elevatedFrom + 2 };
    const ctrl = controller(DEFAULT_ANOMALY_SETTINGS, { windows: { [CAM7]: [window] } });
    const reference = await run(controller(DEFAULT_ANOMALY_SETTINGS), e.endTick + 6);
    const { values } = await run(ctrl, e.endTick + 6);
    const cam = values.get(CAM7)!;
    for (let t = 1; t <= e.endTick + 6; t++) {
      if (t >= window.fromTick && t <= window.toTick) assert.equal(cam[t - 1], null, `sin reporte en el tick ${t}`);
      else assert.deepEqual(cam[t - 1], reference.values.get(CAM7)![t - 1], `tick ${t}: mismo valor que sin desconexión`);
    }
    const series = cam.map((v) => (v === null ? null : v[2]));
    const events = alertEvents(series, 90, 5, 3);
    // Racha de muestras recibidas: 6 − 2 = 4 < 5 → no abre (planificado, aplicado parcialmente).
    assert.deepEqual(events.filter((x) => x.open >= e.startTick && x.open <= e.endTick), []);
    assert.deepEqual(episodeApplication(ctrl, e, SEED).applied, 4);
  });

  test('recuperación después de una desconexión: los episodios siguientes se aplican completos', async () => {
    const e = findEpisode(CAM7, 'cpu', 15);
    const ctrl = controller(DEFAULT_ANOMALY_SETTINGS, { windows: { [CAM7]: [{ fromTick: 3, toTick: e.startTick - 1 }] } });
    const { values, edges } = await run(ctrl, e.endTick + 4);
    const cam = values.get(CAM7)!.map((v) => (v === null ? null : v[0]));
    assert.ok(cam.slice(e.elevatedFrom - 1, e.endTick).every((v) => v !== null && v >= 86));
    assert.deepEqual(alertEvents(cam, 85, 5, 3).at(-1), { open: e.elevatedFrom + 4, resolve: e.endTick + 3 });
    assert.ok(edges.includes(`${CAM7} cpu started ${e.startTick}`) && edges.includes(`${CAM7} cpu ended ${e.endTick + 1}`));
  });

  test('bordes: inicio y fin de cada episodio una sola vez, también si se anula', () => {
    const ctrl = controller(DEFAULT_ANOMALY_SETTINGS, { disconnectedDevices: new Set([CAM7]) });
    const episodes = anomalyEpisodesBetween(DEFAULT_ANOMALY_SETTINGS, SEED, CAM7, 'memory', 1, 100);
    const seen: string[] = [];
    for (let t = 1; t <= 100; t++) {
      for (const edge of anomalyEdgesAt(ctrl, CAM7, t, SEED)) {
        if (edge.episode.metric !== 'memory') continue;
        seen.push(`${edge.kind} ${t}`);
        assert.equal(edge.application.applied, 0, 'desconexión estática: nunca se aplica');
        assert.equal(edge.application.byDisconnection, 6);
      }
    }
    const expected = episodes.flatMap((e) => [`started ${e.startTick}`, ...(e.endTick + 1 <= 100 ? [`ended ${e.endTick + 1}`] : [])]);
    assert.deepEqual(seen.sort(), expected.sort());
    assert.deepEqual(anomalyEdgesAt(controller(undefined), CAM7, 5, SEED), []);
  });

  test('combineScenarios incorpora la configuración sin descartar episodios por dispositivo', () => {
    const env: ScenarioConfig = { highCpuDevices: new Set([PC1]), highRamDevices: new Set(), disconnectedDevices: new Set() };
    assert.equal(combineScenarios(env, undefined).config.anomalies, undefined, 'sin tercer argumento: sin anomalías (compatibilidad)');
    const { config, warnings } = combineScenarios(env, undefined, DEFAULT_ANOMALY_SETTINGS);
    assert.equal(config.anomalies, DEFAULT_ANOMALY_SETTINGS);
    assert.deepEqual(warnings, []);
  });

  test('contrato: los reportes con anomalías conservan ServerReport v1 y valores de 0 a 100 con un decimal', async () => {
    const { reports, origins } = await run(controller(DEFAULT_ANOMALY_SETTINGS, { highRamDevices: new Set([CAM7]) }), 40);
    assert.equal(reports.length, 400);
    assert.ok([...origins.values()].flat().some((o) => o !== null && Object.values(o).includes('anomaly')));
    for (const r of reports) {
      assert.deepEqual(Object.keys(r).sort(), ['daemonId', 'intervalMs', 'resources', 'schemaVersion', 'sentAt']);
      assert.deepEqual(Object.keys(r.resources).sort(), ['cpuUsagePercent', 'diskUsagePercent', 'memoryUsagePercent', 'timestamp']);
      assert.equal(r.schemaVersion, 1);
      for (const v of [r.resources.cpuUsagePercent, r.resources.memoryUsagePercent, r.resources.diskUsagePercent]) {
        assert.ok(v >= 0 && v <= 100 && Math.abs(v * 10 - Math.round(v * 10)) < 1e-9, String(v));
      }
    }
  });

  test('las métricas sin episodio siguen el perfil exactamente igual que sin anomalías', async () => {
    const withAnomalies = await run(controller(DEFAULT_ANOMALY_SETTINGS), 50);
    const without = await run(controller(undefined), 50);
    let compared = 0;
    for (const device of DEVICES) {
      const profile = DEVICE_PROFILES[device.deviceType];
      withAnomalies.values.get(device.deviceId)!.forEach((v, i) => {
        for (const metric of ANOMALY_METRICS) {
          const origin = withAnomalies.origins.get(device.deviceId)![i]![metric];
          const value = v![METRIC_INDEX[metric]];
          if (origin === 'profile') {
            assert.equal(value, without.values.get(device.deviceId)![i]![METRIC_INDEX[metric]]);
            assert.ok(value >= profile[metric].min && value <= profile[metric].max);
            compared++;
          } else {
            assert.equal(origin, 'anomaly');
          }
        }
      });
    }
    assert.ok(compared > 1000);
  });
});
