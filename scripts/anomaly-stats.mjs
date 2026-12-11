// Evidencia estadística de la tasa de anomalías automáticas (EA3-D5), con simulación acelerada:
// usa el motor compilado (dist/) sin enviar reportes ni esperar entre ticks.
//
// Definición (ver README, "Anomalías automáticas"):
//   numerador   = pares (dispositivo, métrica, tick) con una muestra elevada planificada por el motor
//                 (ticks de meseta), en los ticks 1..N;
//   denominador = dispositivos × 3 métricas × N;
//   período     = ticks 1..N de una ejecución; se agregan varias semillas.
// Para cada configuración informa la proporción observada, su valor esperado exacto (que descuenta el
// ciclo parcial inicial, que nunca tiene episodio), la desviación estándar y el puntaje z.
//
// Uso:  npm run stats:anomalies
//       node scripts/anomaly-stats.mjs [--ticks 2000] [--seeds 20]   (requiere npm run build previo)

import { importDist } from './lib/demo-utils.mjs';

const argValue = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : Number(process.argv[index + 1]);
};
const TICKS = argValue('--ticks', 2000);
const SEED_COUNT = argValue('--seeds', 20);
const SEEDS = Array.from({ length: SEED_COUNT }, (_, i) => 1000 + i * 7919);

const A = await importDist('monitors/anomalies.js');
const { createDeviceRegistry } = await importDist('monitors/deviceRegistry.js');
const IDS = createDeviceRegistry('followup-local-01').map((d) => d.deviceId);

const clip = (e) => Math.max(0, Math.min(e.endTick, TICKS) - e.elevatedFrom + 1);

function analyse(settings) {
  const p = A.episodeStartProbability(settings);
  // Con la tasa máxima (p = 1) cada ciclo completo tiene episodio: así se obtienen todos los ciclos candidatos.
  const everyCycle = A.buildAnomalySettings({ ...settings, rate: A.maxAnomalyRate(settings) });
  let observed = 0;
  let expected = 0;
  let variance = 0;
  const perSeed = [];
  for (const seed of SEEDS) {
    let seedObserved = 0;
    for (const id of IDS) {
      for (const metric of A.ANOMALY_METRICS) {
        for (const e of A.anomalyEpisodesBetween(settings, seed, id, metric, 1, TICKS)) seedObserved += clip(e);
        for (const c of A.anomalyEpisodesBetween(everyCycle, seed, id, metric, 1, TICKS)) {
          expected += p * clip(c);
          variance += p * (1 - p) * clip(c) ** 2;
        }
      }
    }
    observed += seedObserved;
    perSeed.push(seedObserved / (IDS.length * 3 * TICKS));
  }
  const total = SEEDS.length * IDS.length * 3 * TICKS;
  const sd = Math.sqrt(variance) / total;
  return { p, observed: observed / total, expected: expected / total, sd, z: (observed / total - expected / total) / sd, min: Math.min(...perSeed), max: Math.max(...perSeed) };
}

const cases = [
  ['Predeterminada (tasa 0,20; meseta 6; recuperación 4)', {}],
  ['Tasa 0', { rate: 0 }],
  ['Tasa 0,05', { rate: 0.05 }],
  ['Tasa 0,10', { rate: 0.1 }],
  ['Tasa 0,35', { rate: 0.35 }],
  ['Tasa 0,50', { rate: 0.5 }],
  ['Tasa 0,60 (máxima con los valores predeterminados)', { rate: 0.6 }],
  ['Tasa 0,20 con rampa 2, meseta 8, recuperación 12', { rampTicks: 2, episodeTicks: 8, recoveryTicks: 12 }],
  ['Tasa 0,20 con apertura 10 y resolución 5 (meseta 11, recuperación 6)', { openAfter: 10, resolveAfter: 5 }],
];

console.log(`Semillas: ${SEEDS.length} (${SEEDS[0]}, ${SEEDS[1]}, …) · ${IDS.length} dispositivos × 3 métricas × ${TICKS} ticks = ${(SEEDS.length * IDS.length * 3 * TICKS).toLocaleString('es-CL')} pares-tick\n`);
console.log('Configuración                                                    | tasa | p ciclo | observada | esperada  | desv.  | z     | por semilla (mín–máx)');
let ok = true;
for (const [label, input] of cases) {
  const settings = A.buildAnomalySettings(input);
  const issues = A.anomalySettingsIssues(settings);
  if (issues.length > 0) {
    console.log(`${label}: configuración inválida: ${issues.join('; ')}`);
    ok = false;
    continue;
  }
  const r = analyse(settings);
  const within = settings.rate === 0 ? r.observed === 0 : Math.abs(r.observed - settings.rate) <= 0.01;
  ok &&= within;
  console.log(
    `${label.padEnd(64)} | ${settings.rate.toFixed(2)} | ${r.p.toFixed(4)}  | ${r.observed.toFixed(5)}   | ${r.expected.toFixed(5)}   | ${Number.isFinite(r.sd) ? r.sd.toFixed(4) : '  -   '} | ${Number.isFinite(r.z) ? r.z.toFixed(2).padStart(5) : '  -  '} | ${r.min.toFixed(4)}–${r.max.toFixed(4)}${within ? '' : '  FUERA DE ±0,01'}`,
  );
}
console.log('\nTolerancia: |observada − tasa| ≤ 0,01. La esperada exacta es algo menor que la tasa porque el ciclo parcial');
console.log('anterior al primer ciclo completo nunca tiene episodio; el sesgo tiende a 0 al aumentar los ticks.');
process.exitCode = ok ? 0 : 1;
