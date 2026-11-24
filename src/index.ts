import { ConfigError, loadConfig, type DaemonConfig } from './config/index.js';
import { createDeviceRegistry } from './monitors/deviceRegistry.js';
import { generateDeviceMetrics } from './monitors/simulatedMetrics.js';
import { readScenarioConfig, ScenarioController } from './monitors/scenarioController.js';
import { MonitoringLoop } from './services/monitoringLoop.js';
import {
  buildServerReport,
  MAX_REQUEST_TIMEOUT_MS,
  ReportSender,
  type SendResult,
} from './services/reportSender.js';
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
  ].join(', ');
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

  const sender = new ReportSender({
    apiBaseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    // Una petición nunca tarda más que el intervalo: así no retrasa la muestra siguiente
    // más allá de lo necesario ni la detención con Ctrl+C.
    timeoutMs: Math.min(MAX_REQUEST_TIMEOUT_MS, config.monitorIntervalMs),
  });

  const devices = createDeviceRegistry(config.daemonId);
  log.debug(`Dispositivos: ${devices.map((d) => d.deviceId).join(', ')}`);

  const scenarioConfig = readScenarioConfig();
  if (scenarioConfig.highCpuDevices.size > 0)
    log.info(`Escenario CPU elevada activo: ${[...scenarioConfig.highCpuDevices].join(', ')}`);
  if (scenarioConfig.highRamDevices.size > 0)
    log.info(`Escenario RAM elevada activo: ${[...scenarioConfig.highRamDevices].join(', ')}`);
  if (scenarioConfig.disconnectedDevices.size > 0)
    log.info(`Escenario desconectados activo: ${[...scenarioConfig.disconnectedDevices].join(', ')}`);
  const controller = new ScenarioController(scenarioConfig);

  const loop = new MonitoringLoop({
    intervalMs: config.monitorIntervalMs,
    task: async () => {
      const ticks = devices.map(async (device) => {
        const scenario = controller.getScenario(device.deviceId);
        if (!scenario.connected) {
          monitoringLog.info(`[offline] ${device.deviceId}`);
          return;
        }
        const metrics = generateDeviceMetrics(scenario.highCpu, scenario.highRam);
        monitoringLog.info(formatMetrics(device.deviceId, metrics));
        const report = buildServerReport(device.deviceId, config.monitorIntervalMs, metrics);
        logSendResult(apiLog, device.deviceId, metrics.timestamp, await sender.send(report));
      });
      const results = await Promise.allSettled(ticks);
      for (const result of results) {
        if (result.status === 'rejected') {
          monitoringLog.error('Error inesperado en tarea de dispositivo', result.reason);
        }
      }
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
