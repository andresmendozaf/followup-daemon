import { randomInt } from 'node:crypto';

/**
 * Fuente de números pseudoaleatorios con la misma forma que Math.random:
 * cada llamada devuelve un valor en [0, 1).
 */
export type RandomSource = () => number;

/** Semilla máxima admitida: los generadores trabajan con enteros sin signo de 32 bits. */
export const MAX_SEED = 0xffff_ffff;

/** true si el valor es una semilla válida: entero entre 0 y MAX_SEED. */
export function isValidSeed(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_SEED;
}

/**
 * Mezcla de 32 bits (finalizador de MurmurHash3). Distribuye cada bit de entrada
 * sobre todos los de salida, de modo que entradas cercanas producen salidas sin relación.
 */
export function mix32(value: number): number {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85eb_ca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2_ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Hash FNV-1a de 32 bits del identificador de un dispositivo. */
export function hashDeviceId(deviceId: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < deviceId.length; i++) {
    h ^= deviceId.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193);
  }
  return h >>> 0;
}

/**
 * Generador mulberry32: rápido, de 32 bits y sin dependencias. No es criptográfico;
 * se usa solo para simular métricas. Con la misma semilla produce siempre la misma secuencia.
 */
export function createSeededRandom(seed: number): RandomSource {
  if (!isValidSeed(seed)) {
    throw new RangeError(`La semilla debe ser un entero entre 0 y ${MAX_SEED}; se recibió ${seed}`);
  }
  let state = seed;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Crea la fuente aleatoria de un dispositivo para un tick, derivada solo de
 * (semilla, deviceId, tick). No comparte estado con ninguna otra fuente, por lo que:
 * - los valores de un dispositivo no dependen de si otro está conectado ni del orden de ejecución;
 * - los valores de un dispositivo en un tick no dependen de sus ticks anteriores.
 *
 * El tick se reduce a 32 bits al mezclarse: la secuencia se repetiría a partir del
 * tick 2^32 (unos 136 años con un intervalo de 1 s).
 */
export function createTickRandom(seed: number, deviceId: string, tick: number): RandomSource {
  if (!isValidSeed(seed)) {
    throw new RangeError(`La semilla debe ser un entero entre 0 y ${MAX_SEED}; se recibió ${seed}`);
  }
  if (!Number.isSafeInteger(tick) || tick < 1) {
    throw new RangeError(`El tick debe ser un entero mayor o igual que 1; se recibió ${tick}`);
  }
  let h = mix32(seed ^ 0x9e37_79b9);
  h = mix32(h ^ hashDeviceId(deviceId));
  h = mix32(h ^ (tick >>> 0));
  return createSeededRandom(h);
}

export type SeedSource = 'configured' | 'generated';

export interface ResolvedSeed {
  readonly seed: number;
  readonly source: SeedSource;
}

/**
 * Devuelve la semilla configurada o, si no hay ninguna, genera una nueva.
 * La semilla generada debe registrarse para poder reproducir la ejecución.
 */
export function resolveSimulationSeed(
  configured: number | undefined,
  generate: () => number = () => randomInt(0, MAX_SEED + 1),
): ResolvedSeed {
  if (configured !== undefined) {
    return { seed: configured, source: 'configured' };
  }
  const seed = generate();
  if (!isValidSeed(seed)) {
    throw new RangeError(`La semilla generada no es válida: ${seed}`);
  }
  return { seed, source: 'generated' };
}
