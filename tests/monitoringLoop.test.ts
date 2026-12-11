import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import { MonitoringLoop } from '../src/services/monitoringLoop.js';
import { MAX_TIMEOUT_MS } from '../src/utils/timers.js';

const INTERVAL_MS = 1000;

// setTimeout está simulado con mock.timers; setImmediate no, por lo que permite
// vaciar las promesas pendientes sin esperas reales.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function tick(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await flush();
}

// Promesa que la prueba resuelve manualmente para controlar cuándo termina una tarea.
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('MonitoringLoop', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test('ejecuta la primera tarea inmediatamente al iniciar', async () => {
    let calls = 0;
    const loop = new MonitoringLoop({ intervalMs: INTERVAL_MS, task: () => void calls++ });

    loop.start();
    assert.equal(calls, 1);

    await loop.stop();
  });

  test('repite la tarea según el intervalo configurado', async () => {
    let calls = 0;
    const loop = new MonitoringLoop({ intervalMs: INTERVAL_MS, task: () => void calls++ });

    loop.start();
    await flush();

    await tick(INTERVAL_MS - 1);
    assert.equal(calls, 1, 'no debe ejecutarse antes de cumplirse el intervalo');
    await tick(1);
    assert.equal(calls, 2);
    for (let expected = 3; expected <= 5; expected++) {
      await tick(INTERVAL_MS);
      assert.equal(calls, expected);
    }

    await loop.stop();
  });

  test('no ejecuta tareas simultáneas y mide el intervalo desde el término de la anterior', async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const runs: Array<() => void> = [];

    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        const run = deferred();
        runs.push(run.resolve);
        await run.promise;
        active--;
      },
    });

    loop.start();
    assert.equal(calls, 1);

    // La tarea tarda más que varios intervalos: no debe iniciarse otra.
    await tick(INTERVAL_MS * 5);
    assert.equal(calls, 1);

    runs[0]!();
    await flush();

    // El intervalo comienza a contar desde que terminó la tarea anterior.
    await tick(INTERVAL_MS - 1);
    assert.equal(calls, 1);
    await tick(1);
    assert.equal(calls, 2);
    assert.equal(maxActive, 1);

    runs[1]!();
    await loop.stop();
  });

  test('stop() cancela el temporizador pendiente y no hay ejecuciones posteriores', async () => {
    let calls = 0;
    const loop = new MonitoringLoop({ intervalMs: INTERVAL_MS, task: () => void calls++ });

    loop.start();
    await flush();
    await tick(INTERVAL_MS);
    assert.equal(calls, 2);

    await loop.stop();
    assert.equal(loop.state, 'idle');

    await tick(INTERVAL_MS * 10);
    assert.equal(calls, 2);
  });

  test('stop() durante una tarea espera a que termine y no programa otra', async () => {
    let calls = 0;
    let finished = false;
    const run = deferred();

    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async () => {
        calls++;
        await run.promise;
        finished = true;
      },
    });

    loop.start();

    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    assert.equal(loop.state, 'stopping');

    await flush();
    assert.equal(stopped, false, 'stop() no debe resolverse mientras la tarea sigue en curso');

    run.resolve();
    await stopping;
    assert.equal(finished, true);
    assert.equal(loop.state, 'idle');

    await tick(INTERVAL_MS * 10);
    assert.equal(calls, 1);
  });

  test('stop() llamado desde la propia tarea espera a que esa tarea termine', async () => {
    for (const stopOnRun of [1, 2]) {
      let calls = 0;
      let finished = false;
      let stopped = false;
      let stopping: Promise<void> | undefined;
      const run = deferred();

      const loop = new MonitoringLoop({
        intervalMs: INTERVAL_MS,
        task: async () => {
          calls++;
          if (calls === stopOnRun) {
            // Llamada síncrona, antes del primer await de la tarea.
            stopping = loop.stop().then(() => {
              stopped = true;
            });
            await run.promise;
            finished = true;
          }
        },
      });

      loop.start();
      await flush();
      if (stopOnRun === 2) {
        await tick(INTERVAL_MS);
      }
      assert.equal(calls, stopOnRun);

      assert.equal(stopped, false, `ejecución ${stopOnRun}: stop() no debe resolverse con la tarea en curso`);
      assert.equal(loop.state, 'stopping');
      assert.throws(() => loop.start(), /no puede iniciarse/);

      run.resolve();
      await stopping;
      assert.equal(finished, true);
      assert.equal(loop.state, 'idle');

      await tick(INTERVAL_MS * 10);
      assert.equal(calls, stopOnRun, 'no debe programarse otra ejecución');
    }
  });

  test('impide iniciar el ciclo más de una vez', async () => {
    let calls = 0;
    const run = deferred();
    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async () => {
        calls++;
        await run.promise;
      },
    });

    loop.start();
    assert.throws(() => loop.start(), /no puede iniciarse/);

    const stopping = loop.stop();
    assert.throws(() => loop.start(), /no puede iniciarse/, 'tampoco mientras se está deteniendo');

    run.resolve();
    await stopping;
    assert.equal(calls, 1);

    // Una vez detenido por completo, puede volver a iniciarse.
    loop.start();
    assert.equal(calls, 2);
    await loop.stop();
  });

  test('rechaza intervalos inválidos con RangeError', () => {
    const task = () => {};
    for (const intervalMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMEOUT_MS + 1]) {
      assert.throws(() => new MonitoringLoop({ intervalMs, task }), RangeError, `intervalo ${intervalMs}`);
    }
    assert.doesNotThrow(() => new MonitoringLoop({ intervalMs: 1, task }));
    assert.doesNotThrow(() => new MonitoringLoop({ intervalMs: MAX_TIMEOUT_MS, task }));
  });

  test('un error en la tarea se informa a onError y el ciclo continúa', async () => {
    let calls = 0;
    const errors: unknown[] = [];

    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async () => {
        calls++;
        if (calls === 1) throw new Error('fallo síncrono');
        if (calls === 2) await Promise.reject(new Error('fallo asíncrono'));
      },
      onError: (error) => errors.push(error),
    });

    loop.start();
    await flush();
    await tick(INTERVAL_MS);
    await tick(INTERVAL_MS);

    assert.equal(calls, 3);
    assert.deepEqual(
      errors.map((error) => (error as Error).message),
      ['fallo síncrono', 'fallo asíncrono'],
    );

    await loop.stop();
  });

  test('si onError falla, informa por el respaldo y el ciclo continúa', async (t) => {
    const fallback = t.mock.method(console, 'error', () => {});
    let calls = 0;
    let onErrorCalls = 0;

    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: () => {
        calls++;
        if (calls <= 2) throw new Error(`fallo de tarea ${calls}`);
      },
      onError: () => {
        onErrorCalls++;
        throw new Error('fallo del manejador');
      },
    });

    loop.start();
    await flush();
    assert.equal(loop.state, 'running');

    for (let expected = 2; expected <= 4; expected++) {
      await tick(INTERVAL_MS);
      assert.equal(calls, expected, 'el ciclo debe seguir ejecutando tareas');
    }

    assert.equal(onErrorCalls, 2);
    const messages = fallback.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(messages.length, 2);
    assert.match(messages[0]!, /onError falló \(Error: fallo del manejador\).*Error: fallo de tarea 1/);
    assert.match(messages[1]!, /Error: fallo de tarea 2/);

    await loop.stop();
  });

  test('emite mensajes de diagnóstico sobre el estado y la planificación', async () => {
    const diagnostics: string[] = [];
    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: () => {},
      onDiagnostic: (message) => diagnostics.push(message),
    });

    loop.start();
    await flush();
    await loop.stop();

    assert.deepEqual(diagnostics, [
      `Ciclo iniciado con intervalo de ${INTERVAL_MS} ms.`,
      `Próxima ejecución en ${INTERVAL_MS} ms.`,
      'Detención solicitada; se canceló la próxima ejecución.',
      'Ciclo detenido.',
    ]);
  });
});

describe('MonitoringLoop: contador de ticks', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test('vale 0 antes de iniciar; la tarea recibe 1, 2, 3… y el getter coincide', async () => {
    const received: number[] = [];
    const observed: number[] = [];
    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: (tick) => {
        received.push(tick);
        observed.push(loop.tick);
      },
    });
    assert.equal(loop.tick, 0);

    loop.start();
    assert.equal(loop.tick, 1, 'la ejecución inmediata es el tick 1');
    await flush();
    for (let i = 0; i < 4; i++) await tick(INTERVAL_MS);

    assert.deepEqual(received, [1, 2, 3, 4, 5]);
    assert.deepEqual(observed, received);
    await loop.stop();
  });

  test('avanza aunque la tarea falle: ningún número se repite', async () => {
    const received: number[] = [];
    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async (tick) => {
        received.push(tick);
        if (tick === 1) throw new Error('fallo síncrono');
        if (tick === 2) await Promise.reject(new Error('fallo asíncrono'));
      },
      onError: () => {},
    });

    loop.start();
    await flush();
    await tick(INTERVAL_MS);
    await tick(INTERVAL_MS);

    assert.deepEqual(received, [1, 2, 3]);
    await loop.stop();
  });

  test('stop() lo congela y un nuevo start() vuelve a empezar en 1', async () => {
    const received: number[] = [];
    const loop = new MonitoringLoop({ intervalMs: INTERVAL_MS, task: (tick) => void received.push(tick) });

    loop.start();
    await flush();
    await tick(INTERVAL_MS);
    await tick(INTERVAL_MS);
    await loop.stop();
    assert.equal(loop.tick, 3);

    await tick(INTERVAL_MS * 10);
    assert.equal(loop.tick, 3, 'detenido, el contador no avanza');

    loop.start();
    assert.equal(loop.tick, 1);
    await flush();
    await tick(INTERVAL_MS);
    assert.deepEqual(received, [1, 2, 3, 1, 2]);
    await loop.stop();
  });

  test('detener y reiniciar con una tarea pendiente: sin ejecuciones superpuestas ni temporizadores duplicados', async () => {
    const received: number[] = [];
    let active = 0;
    let maxActive = 0;
    const pending = deferred();
    let blockFirst = true;

    const loop = new MonitoringLoop({
      intervalMs: INTERVAL_MS,
      task: async (tick) => {
        received.push(tick);
        active++;
        maxActive = Math.max(maxActive, active);
        if (blockFirst) {
          blockFirst = false;
          await pending.promise;
        }
        active--;
      },
    });

    loop.start();
    const stopping = loop.stop();
    assert.equal(loop.state, 'stopping');
    assert.throws(() => loop.start(), /no puede iniciarse/, 'no se reinicia mientras la tarea sigue en curso');

    // Mientras la tarea está pendiente no se programa nada, aunque pase mucho tiempo.
    await tick(INTERVAL_MS * 10);
    assert.deepEqual(received, [1]);

    // Reinicio encadenado al término de stop(), como haría un supervisor.
    const restarted = stopping.then(() => loop.start());
    pending.resolve();
    await restarted;
    assert.equal(loop.state, 'running');
    assert.deepEqual(received, [1, 1], 'el reinicio empieza en el tick 1');

    // Exactamente una ejecución por intervalo: un temporizador duplicado produciría dos.
    await flush();
    await tick(INTERVAL_MS - 1);
    assert.equal(received.length, 2, 'no debe ejecutarse antes del intervalo');
    for (let expected = 2; expected <= 6; expected++) {
      await tick(1);
      assert.deepEqual(received.slice(1), range(1, expected));
      await tick(INTERVAL_MS - 1);
    }
    assert.equal(maxActive, 1, 'nunca hay dos tareas simultáneas');
    await loop.stop();
  });

  test('detener con el temporizador pendiente y reiniciar de inmediato no deja el temporizador anterior', async () => {
    const received: number[] = [];
    const loop = new MonitoringLoop({ intervalMs: INTERVAL_MS, task: (tick) => void received.push(tick) });

    loop.start();
    await flush();
    await tick(INTERVAL_MS / 2);
    await loop.stop();
    loop.start();
    await flush();
    assert.deepEqual(received, [1, 1]);

    // El temporizador anterior habría vencido en INTERVAL_MS / 2: no debe ejecutarse nada.
    await tick(INTERVAL_MS / 2);
    assert.equal(received.length, 2);
    await tick(INTERVAL_MS / 2);
    assert.deepEqual(received, [1, 1, 2]);
    for (let n = 0; n < 5; n++) await tick(INTERVAL_MS);
    assert.deepEqual(received, [1, 1, 2, 3, 4, 5, 6, 7]);
    await loop.stop();
  });
});

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}
