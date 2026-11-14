export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_PRIORITY: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// Ancho fijo para alinear la columna del mensaje (el nivel más largo tiene 5 caracteres).
const LEVEL_LABEL_WIDTH = 5;

/** Destino de las líneas de log, separado por canal. */
export interface LogSink {
  log(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

// Resuelve console en cada llamada para respetar reemplazos posteriores (por ejemplo, en pruebas).
const consoleSink: LogSink = {
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

const CHANNEL_BY_LEVEL: Record<LogLevel, keyof LogSink> = {
  debug: 'log',
  info: 'log',
  warn: 'warn',
  error: 'error',
};

export interface LoggerOptions {
  /** Nivel mínimo que se registra. */
  level: LogLevel;
  /** Reloj usado para el timestamp; inyectable para pruebas deterministas. */
  now?: () => Date;
  sink?: LogSink;
}

/**
 * Logger de un componente. Cada registro ocupa una sola línea con el formato:
 * `<timestamp ISO UTC> <NIVEL> [<componente>] <mensaje>[: <error>]`
 *
 * Nunca se deben pasar secretos (credenciales, tokens) en el mensaje ni en el error.
 */
export interface Logger {
  readonly component: string;
  readonly level: LogLevel;
  debug(message: string, error?: unknown): void;
  info(message: string, error?: unknown): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

// La traza completa solo se incluye cuando se pide explícitamente (LOG_LEVEL=debug).
function describeError(error: unknown, includeStack: boolean): string {
  if (error instanceof Error) {
    if (includeStack && error.stack) {
      return error.stack;
    }
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

// Escapa los saltos de línea para que ningún contenido pueda partir un registro en varias líneas.
function toSingleLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\\n');
}

export function createLogger(
  component: string,
  { level, now = () => new Date(), sink = consoleSink }: LoggerOptions,
): Logger {
  const includeStack = level === 'debug';

  function write(entryLevel: LogLevel, message: string, error: unknown): void {
    if (LEVEL_PRIORITY[entryLevel] < LEVEL_PRIORITY[level]) {
      return;
    }
    const label = entryLevel.toUpperCase().padEnd(LEVEL_LABEL_WIDTH);
    let line = `${now().toISOString()} ${label} [${component}] ${message}`;
    if (error !== undefined) {
      line += `: ${describeError(error, includeStack)}`;
    }
    sink[CHANNEL_BY_LEVEL[entryLevel]](toSingleLine(line));
  }

  return {
    component,
    level,
    debug: (message, error) => write('debug', message, error),
    info: (message, error) => write('info', message, error),
    warn: (message, error) => write('warn', message, error),
    error: (message, error) => write('error', message, error),
  };
}
