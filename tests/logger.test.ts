import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import { createLogger, LOG_LEVELS, type LogLevel, type LogSink } from '../src/utils/logger.js';

const FIXED_DATE = new Date('2026-01-01T00:00:00.000Z');
const fixedNow = () => FIXED_DATE;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Channel = keyof LogSink;

// Sink en memoria que registra el canal y la línea de cada escritura.
function memorySink(): { sink: LogSink; entries: Array<{ channel: Channel; line: string }> } {
  const entries: Array<{ channel: Channel; line: string }> = [];
  const sink: LogSink = {
    log: (line) => entries.push({ channel: 'log', line }),
    warn: (line) => entries.push({ channel: 'warn', line }),
    error: (line) => entries.push({ channel: 'error', line }),
  };
  return { sink, entries };
}

function logAllLevels(level: LogLevel) {
  const { sink, entries } = memorySink();
  const log = createLogger('Test', { level, now: fixedNow, sink });
  for (const entryLevel of LOG_LEVELS) {
    log[entryLevel](`mensaje ${entryLevel}`);
  }
  return entries.map(({ line }) => line.split(' ')[1]);
}

describe('createLogger', () => {
  test('filtra los registros según la jerarquía debug < info < warn < error', () => {
    assert.deepEqual(logAllLevels('debug'), ['DEBUG', 'INFO', 'WARN', 'ERROR']);
    assert.deepEqual(logAllLevels('info'), ['INFO', 'WARN', 'ERROR']);
    assert.deepEqual(logAllLevels('warn'), ['WARN', 'ERROR']);
    assert.deepEqual(logAllLevels('error'), ['ERROR']);
  });

  test('usa el formato: timestamp ISO UTC, nivel, componente y mensaje', () => {
    const { sink, entries } = memorySink();
    const log = createLogger('Daemon', { level: 'debug', now: fixedNow, sink });

    log.debug('diagnóstico');
    log.info('Servicio iniciado.');
    log.warn('advertencia');
    log.error('falla');

    assert.deepEqual(
      entries.map(({ line }) => line),
      [
        '2026-01-01T00:00:00.000Z DEBUG [Daemon] diagnóstico',
        '2026-01-01T00:00:00.000Z INFO  [Daemon] Servicio iniciado.',
        '2026-01-01T00:00:00.000Z WARN  [Daemon] advertencia',
        '2026-01-01T00:00:00.000Z ERROR [Daemon] falla',
      ],
    );
  });

  test('sin reloj inyectado, el timestamp es la hora actual en formato ISO UTC', () => {
    const { sink, entries } = memorySink();
    const before = Date.now();
    createLogger('Daemon', { level: 'info', sink }).info('hola');
    const after = Date.now();

    const timestamp = entries[0]!.line.split(' ')[0]!;
    assert.match(timestamp, ISO_UTC_PATTERN);
    const time = Date.parse(timestamp);
    assert.ok(time >= before && time <= after);
  });

  test('incluye el componente de cada logger', () => {
    const { sink, entries } = memorySink();
    createLogger('Daemon', { level: 'info', now: fixedNow, sink }).info('a');
    createLogger('Monitoring', { level: 'info', now: fixedNow, sink }).info('b');

    assert.match(entries[0]!.line, / \[Daemon\] a$/);
    assert.match(entries[1]!.line, / \[Monitoring\] b$/);
  });

  test('envía cada nivel al canal de consola correspondiente', (t) => {
    const calls = {
      log: t.mock.method(console, 'log', () => {}),
      warn: t.mock.method(console, 'warn', () => {}),
      error: t.mock.method(console, 'error', () => {}),
    };
    const log = createLogger('Daemon', { level: 'debug', now: fixedNow });

    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');

    const linesOf = (channel: Channel) =>
      calls[channel].mock.calls.map((call) => String(call.arguments[0]).split(' ').slice(1).join(' '));
    assert.deepEqual(linesOf('log'), ['DEBUG [Daemon] d', 'INFO  [Daemon] i']);
    assert.deepEqual(linesOf('warn'), ['WARN  [Daemon] w']);
    assert.deepEqual(linesOf('error'), ['ERROR [Daemon] e']);
  });

  test('mantiene cada registro en una sola línea', () => {
    const { sink, entries } = memorySink();
    const log = createLogger('Daemon', { level: 'info', now: fixedNow, sink });

    log.info('línea 1\nlínea 2\r\nlínea 3');
    log.error('falla', new Error('detalle\nINFO  [Daemon] registro falso'));

    for (const { line } of entries) {
      assert.doesNotMatch(line, /[\r\n]/);
    }
    assert.equal(entries[0]!.line, '2026-01-01T00:00:00.000Z INFO  [Daemon] línea 1\\nlínea 2\\nlínea 3');
  });

  test('describe el error sin traza cuando el nivel no es debug', () => {
    const { sink, entries } = memorySink();
    const log = createLogger('Monitoring', { level: 'info', now: fixedNow, sink });

    log.error('Error en la tarea', new TypeError('valor inesperado'));
    log.error('Error en la tarea', 'motivo en texto');

    assert.equal(entries[0]!.line, '2026-01-01T00:00:00.000Z ERROR [Monitoring] Error en la tarea: TypeError: valor inesperado');
    assert.equal(entries[1]!.line, '2026-01-01T00:00:00.000Z ERROR [Monitoring] Error en la tarea: motivo en texto');
  });

  test('incluye la traza, en una sola línea, solo con nivel debug', () => {
    const { sink, entries } = memorySink();
    const log = createLogger('Monitoring', { level: 'debug', now: fixedNow, sink });

    log.error('Error en la tarea', new Error('falla'));

    const { line } = entries[0]!;
    assert.match(line, /Error en la tarea: Error: falla\\n\s+at /);
    assert.doesNotMatch(line, /[\r\n]/);
  });
});
