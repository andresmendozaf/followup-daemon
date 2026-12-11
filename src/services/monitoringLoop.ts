import { MAX_TIMEOUT_MS } from '../utils/timers.js';

/**
 * Tarea periódica. Recibe el número de tick de la ejecución: 1 en la primera
 * después de start(), 2 en la siguiente, etc. Una tarea sin parámetros también es válida.
 */
export type MonitoringTask = (tick: number) => void | Promise<void>;

export interface MonitoringLoopOptions {
  /** Pausa entre el término de una ejecución y el inicio de la siguiente, en milisegundos. */
  intervalMs: number;
  task: MonitoringTask;
  /** Recibe los errores de la tarea; el ciclo continúa después de informarlos. */
  onError?: (error: unknown) => void;
  /** Recibe mensajes de diagnóstico sobre el estado y la planificación del ciclo. */
  onDiagnostic?: (message: string) => void;
}

type LoopState = 'idle' | 'running' | 'stopping';

// Descripción breve y en una sola línea, sin traza, para los mensajes propios del ciclo.
function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.replace(/\r\n|\r|\n/g, '\\n');
}

function defaultOnError(error: unknown): void {
  console.error(`[MonitoringLoop] Error en la tarea de monitoreo: ${describeError(error)}`);
}

// Respaldo independiente de onError (y del logger): escribe directamente en consola.
function reportOnErrorFailure(handlerError: unknown, taskError: unknown): void {
  try {
    console.error(
      `[MonitoringLoop] onError falló (${describeError(handlerError)}) al informar el error de la tarea: ${describeError(taskError)}`,
    );
  } catch {
    // Sin un canal disponible para informar; se descarta para no interrumpir el ciclo.
  }
}

/**
 * Ejecuta una tarea de forma periódica:
 * - La primera ejecución ocurre de inmediato al llamar a start().
 * - Cada ejecución siguiente se programa al terminar la anterior, por lo que
 *   nunca hay dos ejecuciones simultáneas.
 * - stop() cancela el temporizador pendiente y espera a que termine la tarea en curso.
 *   La tarea puede llamar a stop(), pero no debe esperarlo: estaría esperando su propio término.
 *
 * Contador de ticks:
 * - Vale 0 antes del primer start(). Cada start() lo reinicia y su ejecución inmediata es el tick 1.
 * - Aumenta en 1 justo antes de cada ejecución, aunque la tarea falle: un número nunca se repite.
 * - stop() lo congela en el último tick ejecutado. No se persiste: un nuevo proceso empieza en 1.
 * - Un tick es una ejecución, no una unidad de tiempo: cada una se programa al terminar la anterior.
 */
export class MonitoringLoop {
  readonly #intervalMs: number;
  readonly #task: MonitoringTask;
  readonly #onError: (error: unknown) => void;
  readonly #onDiagnostic: (message: string) => void;

  #state: LoopState = 'idle';
  #tick = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #currentRun: Promise<void> = Promise.resolve();
  #stopping: Promise<void> | undefined;

  constructor({ intervalMs, task, onError = defaultOnError, onDiagnostic = () => {} }: MonitoringLoopOptions) {
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_TIMEOUT_MS) {
      throw new RangeError(
        `El intervalo debe ser un entero entre 1 y ${MAX_TIMEOUT_MS} ms; se recibió ${intervalMs}`,
      );
    }
    this.#intervalMs = intervalMs;
    this.#task = task;
    this.#onError = onError;
    this.#onDiagnostic = onDiagnostic;
  }

  get state(): LoopState {
    return this.#state;
  }

  /** Número del último tick iniciado; 0 si el ciclo nunca se ha iniciado. */
  get tick(): number {
    return this.#tick;
  }

  start(): void {
    if (this.#state !== 'idle') {
      throw new Error(`El ciclo de monitoreo no puede iniciarse: su estado actual es "${this.#state}".`);
    }
    this.#state = 'running';
    this.#tick = 0;
    this.#onDiagnostic(`Ciclo iniciado con intervalo de ${this.#intervalMs} ms.`);
    this.#run();
  }

  stop(): Promise<void> {
    if (this.#state === 'idle') {
      return Promise.resolve();
    }
    if (this.#stopping === undefined) {
      this.#state = 'stopping';
      this.#onDiagnostic(
        this.#timer === undefined
          ? 'Detención solicitada; esperando a que termine la tarea en curso.'
          : 'Detención solicitada; se canceló la próxima ejecución.',
      );
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#stopping = this.#currentRun.then(() => {
        this.#state = 'idle';
        this.#stopping = undefined;
        this.#onDiagnostic('Ciclo detenido.');
      });
    }
    return this.#stopping;
  }

  // La promesa de la ejecución se registra antes de invocar la tarea: así, un stop()
  // llamado de forma síncrona desde la propia tarea espera a esta ejecución y no a la anterior.
  #run(): void {
    this.#timer = undefined;
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    this.#currentRun = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.#execute().then(settle.resolve, settle.reject);
  }

  async #execute(): Promise<void> {
    // Se incrementa de forma síncrona, antes de invocar la tarea: start() deja el tick en 1 al retornar.
    const tick = ++this.#tick;
    try {
      await this.#task(tick);
    } catch (error) {
      this.#reportError(error);
    }
    if (this.#state === 'running') {
      this.#timer = setTimeout(() => this.#run(), this.#intervalMs);
      this.#onDiagnostic(`Próxima ejecución en ${this.#intervalMs} ms.`);
    }
  }

  // Solo se protegen la tarea y su manejador de errores; los fallos del propio ciclo se propagan.
  #reportError(error: unknown): void {
    try {
      this.#onError(error);
    } catch (handlerError) {
      reportOnErrorFailure(handlerError, error);
    }
  }
}
