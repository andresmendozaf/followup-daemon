export interface SystemMetrics {
  cpuUsagePercent: number;
  memoryUsagePercent: number;
  diskUsagePercent: number;
  /** Momento de la muestra en formato ISO 8601 UTC. */
  timestamp: string;
}
