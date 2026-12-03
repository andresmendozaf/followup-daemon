import { ConfigError, loadConfig, type DaemonConfig } from './config/index.js';
import { combineScenarios, loadScenarioFile, resolveAnomalySettings, resolveSeed, type ScenarioFile } from './config/scenarioFile.js';
import { describeAnomalySettings, describeEpisode } from './monitors/anomalies.js';
import { createDeviceRegistry } from './monitors/deviceRegistry.js';
import { readScenarioConfig, ScenarioController, unknownScenarioDeviceWarnings, type TickWindow } from './monitors/scenarioController.js';
import { describeTrend, METRIC_LABELS } from './monitors/trends.js';
import { MonitoringLoop } from './services/monitoringLoop.js';
import { MAX_REQUEST_TIMEOUT_MS, ReportSender, type SendResult } from './services/reportSender.js';
import { createSimulationTick, type AnomalyEdge, type Transition } from './services/simulationTick.js';
import type { SystemMetrics } from './types/metrics.js';
import { createLogger, type Logger } from './utils/logger.js';

// Código de salida (128 + número de señal) cuando una segunda señal fuerza la salida.
const FORCED_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

function formatMetrics(deviceId: string, metrics: SystemMetrics): string {
  return [
    deviceId,
    `CPU ${metrics.cpuUsagePercent.toFixed(1)} %`,
    `RAM ${metrics.memoryUsagePercent.toFixed(1)} %`,
    `Disco ${metrics.diskUsagePercent.toFixed(1)} %`,
    `muestra ${metrics.timestamp}`,
  ].join(' | ');
}

// DAEMON_API_KEY nunca se muestra (ApiKey se convierte en un marcador).
// API_BASE_URL se valida sin credenciales, query ni fragmentos.
function formatConfig(config: DaemonConfig): string {
  return [
    `DAEMON_ID=${config.daemonId}`,
    `MONITOR_INTERVAL_MS=${config.monitorIntervalMs}`,
    `API_BASE_URL=${config.apiBaseUrl}`,
    `DAEMON_API_KEY=${config.apiKey}`,
    `SIMULATION_MODE=${config.simulationMode}`,
    `LOG_LEVEL=${config.logLevel}`,
    `SIMULATION_SEED=${config.simulationSeed ?? '(no definida)'}`,
    `SCENARIO_FILE=${config.scenarioFile ?? '(no definida)'}`,
    `ANOMALY_RATE=${config.anomalyRate ?? '(no definida)'}`,
  ].join(', ');
}

function formatWindow(window: TickWindow): string {
  return window.fromTick === window.toTick ? `${window.fromTick}` : `${window.fromTick}–${window.toTick}`;
}

function formatTransition(deviceId: string, transition: Transition, tick: number): string {
  if (transition.kind === 'disconnected') {
    const { reason } = transition;
    return reason.source === 'static'
      ? `${deviceId}: desconectado en el tick ${tick} (SCENARIO_DISCONNECTED_DEVICES, toda la ejecución).`
      : `${deviceId}: desconectado en el tick ${tick} (ventana programada ${formatWindow(reason.window)}; ` +
          `reconexión automática en el tick ${reason.window.toTick + 1}).`;
  }
  const { previous } = transition;
  return previous.source === 'window'
    ? `${deviceId}: reconectado en el tick ${tick} (fin de la ventana programada ${formatWindow(previous.window)}).`
    : `${deviceId}: reconectado en el tick ${tick}.`;
}

// Episodio automático: el Daemon informa lo que genera; nunca afirma que la API detectó una alerta.
function formatAnomalyEdge(deviceId: string, edge: AnomalyEdge, tick: number): string {
  const { episode, application: a } = edge;
  const skipped = [
    a.byDisconnection > 0 ? `${a.byDisconnection} por desconexión` : '',
    a.byForced > 0 ? `${a.byForced} por carga forzada` : '',
    a.byTrend > 0 ? `${a.byTrend} por tendencia programada` : '',
  ].filter((text) => text !== '');
  const applied =
    a.applied === a.elevatedTicks
      ? `se aplican las ${a.elevatedTicks} muestras elevadas`
      : `se aplican ${a.applied} de ${a.elevatedTicks} muestras elevadas (anuladas: ${skipped.join(', ')})`;
  return edge.kind === 'started'
    ? `${deviceId}: inicia anomalía automática en el tick ${tick} · ${describeEpisode(episode)}; ${applied}.`
    : `${deviceId}: terminó la anomalía automática de ${describeEpisode(episode)}; recuperación desde el tick ${tick}.`;
}

function logSendResult(log: Logger, deviceId: string, measuredAt: string, result: SendResult): void {
  switch (result.kind) {
    case 'accepted': {
      const latest = result.latest === false ? ' (no es la más reciente)' : '';
      log.info(`${deviceId}: reporte enviado HTTP ${result.status} ${result.outcome}, muestra ${measuredAt}${latest}`);
      return;
    }
    case 'rejected': {
      const hint = result.status === 401 ? ' Revise que DAEMON_API_KEY coincida con la de la API.' : '';
      const detail = result.messages.length > 0 ? `: ${result.messages.join('; ')}` : '';
      log.error(`${deviceId}: reporte rechazado por la API (HTTP ${result.status}), muestra ${measuredAt}${detail}.${hint}`);
      return;
    }
    case 'unavailable': {
      const status = result.status === undefined ? '' : ` (HTTP ${result.status})`;
      log.warn(
        `${deviceId}: API no disponible${status}: ${result.reason}. La muestra ${measuredAt} no se reenvía; se intentará con la siguiente.`,
      );
      return;
    }
  }
}

/**
 * Registra un único manejador para SIGINT y SIGTERM.
 * La primera señal detiene el ciclo de forma controlada y deja que el proceso
 * finalice por sí mismo; una segunda señal fuerza la salida.
 */
function registerShutdownHandler(loop: MonitoringLoop, log: Logger): void {
  let shuttingDown = false;

  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      log.warn(`${signal} recibida nuevamente; forzando la salida.`);
      process.exit(FORCED_EXIT_CODES[signal] ?? 1);
    }
    shuttingDown = true;
    log.info(`${signal} recibida; deteniendo el monitoreo...`);

    void loop.stop().then(() => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      log.info('Monitoreo detenido. Servicio finalizado.');
    });
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  log.debug('Manejador de SIGINT y SIGTERM registrado.');
}

function main(): void {
  let config: DaemonConfig;
  try {
    config = loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    // Sin configuración válida se usa el nivel predeterminado; los errores se muestran siempre.
    const bootstrapLog = createLogger('Daemon', { level: 'info' });
    for (const issue of error.issues) {
      bootstrapLog.error(`Configuración inválida: ${issue}`);
    }
    process.exitCode = 1;
    return;
  }

  const log = createLogger('Daemon', { level: config.logLevel });
  const monitoringLog = createLogger('Monitoring', { level: config.logLevel });
  const apiLog = createLogger('Api', { level: config.logLevel });

  log.info('Agente local de monitoreo de infraestructura IoT iniciado.');
  log.info(`Configuración: ${formatConfig(config)}`);

  if (!config.simulationMode) {
    log.warn('El monitoreo real todavía no está implementado; no se generaron métricas.');
    return;
  }

  const devices = createDeviceRegistry(config.daemonId);
  log.debug(`Dispositivos: ${devices.map((d) => `${d.deviceId} (${d.deviceType})`).join(', ')}`);

  // SCENARIO_FILE se valida con los dispositivos ya creados: sus identificadores deben existir.
  let scenarioFile: ScenarioFile | undefined;
  if (config.scenarioFile !== undefined) {
    try {
      scenarioFile = loadScenarioFile(config.scenarioFile, new Set(devices.map((d) => d.deviceId)));
    } catch (error) {
      if (!(error instanceof ConfigError)) {
        throw error;
      }
      for (const issue of error.issues) {
        log.error(`Configuración inválida: ${issue}`);
      }
      process.exitCode = 1;
      return;
    }
    log.info(
      `Archivo de escenarios: ${scenarioFile.path}` +
        (scenarioFile.description === undefined ? '.' : ` (${scenarioFile.description}).`),
    );
  }

  const { seed, origin, warning: seedWarning } = resolveSeed(config.simulationSeed, scenarioFile?.seed);
  if (seedWarning !== undefined) log.warn(seedWarning);
  log.info(
    origin === 'generated'
      ? `Semilla de simulación: ${seed} (generada; defina SIMULATION_SEED=${seed} para reproducir esta ejecución).`
      : `Semilla de simulación: ${seed} (${origin}).`,
  );

  const sender = new ReportSender({
    apiBaseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    // Una petición nunca tarda más que el intervalo: así no retrasa la muestra siguiente
    // más allá de lo necesario ni la detención con Ctrl+C.
    timeoutMs: Math.min(MAX_REQUEST_TIMEOUT_MS, config.monitorIntervalMs),
  });

  const anomalyResolution = resolveAnomalySettings(config.anomalyRate, scenarioFile?.anomalies);
  if (anomalyResolution.issues.length > 0) {
    const where = scenarioFile === undefined ? '' : ` (SCENARIO_FILE ${scenarioFile.path})`;
    for (const issue of anomalyResolution.issues) log.error(`Configuración inválida de anomalías automáticas${where}: ${issue}`);
    process.exitCode = 1;
    return;
  }
  if (anomalyResolution.warning !== undefined) log.warn(anomalyResolution.warning);
  const anomalySettings = anomalyResolution.settings;
  const rateOrigin = {
    ANOMALY_RATE: 'ANOMALY_RATE',
    SCENARIO_FILE: 'SCENARIO_FILE',
    default: 'predeterminada; ANOMALY_RATE=0 las desactiva',
  }[anomalyResolution.rateOrigin];
  log.info(`Anomalías automáticas (${rateOrigin}): ${describeAnomalySettings(anomalySettings)}.`);

  const envScenarios = readScenarioConfig();
  const { config: scenarioConfig, warnings } = combineScenarios(envScenarios, scenarioFile, anomalySettings);
  for (const warning of unknownScenarioDeviceWarnings(envScenarios, new Set(devices.map((d) => d.deviceId)))) {
    log.warn(`Escenario: ${warning}`);
  }
  for (const warning of warnings) log.warn(`Escenario: ${warning}`);
  if (scenarioConfig.highCpuDevices.size > 0)
    log.info(`Anomalía forzada · CPU elevada (SCENARIO_HIGH_CPU_DEVICES): ${[...scenarioConfig.highCpuDevices].join(', ')}`);
  if (scenarioConfig.highRamDevices.size > 0)
    log.info(`Anomalía forzada · RAM elevada (SCENARIO_HIGH_RAM_DEVICES): ${[...scenarioConfig.highRamDevices].join(', ')}`);
  if (scenarioConfig.disconnectedDevices.size > 0)
    log.info(`Escenario desconectados activo: ${[...scenarioConfig.disconnectedDevices].join(', ')}`);
  for (const [deviceId, windows] of scenarioConfig.disconnectionWindows ?? []) {
    log.info(`Desconexión programada: ${deviceId} en los ticks ${windows.map(formatWindow).join(', ')}`);
  }
  for (const [deviceId, trends] of scenarioConfig.trends ?? []) {
    for (const trend of trends) log.info(`Tendencia programada: ${deviceId} · ${describeTrend(trend)}`);
  }
  if (anomalySettings.rate > 0 && (scenarioConfig.highCpuDevices.size > 0 || scenarioConfig.highRamDevices.size > 0 || (scenarioConfig.trends?.size ?? 0) > 0)) {
    log.info(
      'Precedencia por métrica: desconexión > anomalía forzada > tendencia programada > anomalía automática > perfil. ' +
        'Los episodios automáticos anulados por una regla de mayor prioridad se registran como planificados pero no aplicados.',
    );
  }
  const controller = new ScenarioController(scenarioConfig);

  const runTick = createSimulationTick({
    devices,
    scenarios: controller,
    seed,
    intervalMs: config.monitorIntervalMs,
    sender,
    observer: {
      onTransition: (deviceId, transition, tick) => monitoringLog.info(formatTransition(deviceId, transition, tick)),
      onTrendEdge: (deviceId, edge, tick) =>
        monitoringLog.info(
          edge.kind === 'started'
            ? `${deviceId}: inicia tendencia en el tick ${tick} · ${describeTrend(edge.trend)}.`
            : `${deviceId}: terminó la tendencia de ${METRIC_LABELS[edge.trend.metric]} ${formatWindow(edge.trend)}; ` +
                `desde el tick ${tick} rige el escenario correspondiente.`,
        ),
      // Un episodio totalmente anulado (por ejemplo, la CPU de un dispositivo con carga forzada) se
      // registra en debug para no llenar el log con episodios que no cambian ninguna muestra.
      onAnomalyEdge: (deviceId, edge, tick) => {
        const message = formatAnomalyEdge(deviceId, edge, tick);
        if (edge.application.applied > 0) monitoringLog.info(message);
        else monitoringLog.debug(message);
      },
      onOffline: (deviceId) => monitoringLog.info(`[offline] ${deviceId}`),
      onMetrics: (deviceId, metrics) => monitoringLog.info(formatMetrics(deviceId, metrics)),
      onSendResult: (deviceId, metrics, result) => logSendResult(apiLog, deviceId, metrics.timestamp, result),
      onDeviceError: (deviceId, error) => monitoringLog.error(`Error inesperado en tarea de dispositivo ${deviceId}`, error),
    },
  });

  const loop = new MonitoringLoop({
    intervalMs: config.monitorIntervalMs,
    task: async (tick) => {
      monitoringLog.debug(`Tick ${tick}`);
      await runTick(tick);
    },
    onError: (error) => monitoringLog.error('Error en la tarea de monitoreo', error),
    onDiagnostic: (message) => monitoringLog.debug(message),
  });
  registerShutdownHandler(loop, log);
  log.info(
    `Monitoreo simulado de ${devices.length} dispositivos cada ${config.monitorIntervalMs} ms` +
      ` con envío a ${sender.url}. Presiona Ctrl+C para detener.`,
  );
  loop.start();
}

main();
