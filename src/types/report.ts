import type { SystemMetrics } from './metrics.js';

/** Versión del contrato ServerReport que acepta followup-api. */
export const REPORT_SCHEMA_VERSION = 1;

/**
 * Reporte que el Daemon envía a POST /api/v1/reports
 * (contrato versión 1 de followup-api: src/reports/dto/server-report.dto.ts).
 * Compone SystemMetrics en `resources` sin modificarlo.
 */
export interface ServerReport {
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  daemonId: string;
  /** Momento del envío en formato ISO 8601 UTC; nunca anterior a resources.timestamp. */
  sentAt: string;
  /** Intervalo de monitoreo en ms; la API declara offline al servidor tras 3 intervalos sin contacto. */
  intervalMs: number;
  resources: SystemMetrics;
}
