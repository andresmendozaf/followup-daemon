# FollowUP — IoT Monitoring Daemon

Agente local de monitoreo de infraestructura IoT para FollowUP, desarrollado con Node.js y TypeScript.

El Daemon genera muestras de estado de un equipo y las transmite a la API central (`followup-api`: NestJS + PostgreSQL), que las persiste y las expone al dashboard (`followup-dashboard`: Next.js). Cada componente es un proyecto separado y se comunican solo a través del contrato HTTP de la API.

```text
followup-daemon ──POST /api/v1/reports──▶ followup-api ──▶ PostgreSQL
                                               │
                     dashboard / curl ◀── GET /api/v1/servers
```

## Estado actual: integración con la API completada

Sobre la base de la Etapa 1, el Daemon **envía cada muestra simulada a la API** con el contrato `ServerReport` v1 y la clave compartida `DAEMON_API_KEY`. Las métricas siguen siendo simuladas.

### Implementado

- Configuración tipada mediante variables de entorno, con valores predeterminados y validación estricta, alineada con los límites de la API.
- Generación de métricas simuladas de CPU, RAM y disco.
- Monitoreo periódico: primera muestra inmediata, intervalo configurable y sin ejecuciones simultáneas.
- **Envío de cada muestra a `POST /api/v1/reports`** con `Authorization: Bearer <DAEMON_API_KEY>`, con tiempo máximo de espera y sin detener el ciclo ante fallos de red o de la API.
- Detención controlada con `Ctrl+C` (`SIGINT`) o `SIGTERM`, que espera a que termine el envío en curso.
- Logs en consola con niveles (`debug`, `info`, `warn`, `error`) y formato de una línea por registro. La clave nunca se registra.
- Pruebas automatizadas con `node:test`.

### Pendiente (próximas etapas)

- Lectura de métricas reales del sistema operativo (CPU, RAM, disco).
- Monitoreo de cámaras IoT.
- Varios equipos simulados por instancia.
- Cola local y reenvío de muestras no entregadas.
- Claves por Daemon (hoy la clave es única y compartida; ver H3 en `followup-api/docs/a1-cierre.md`).
- Ejecución en contenedores (Docker).

## Requisitos

- Node.js 26 o superior.
- npm 11 o superior.
- Para el envío: `followup-api` en ejecución (por defecto en `http://127.0.0.1:3001`) con la misma `DAEMON_API_KEY`.

TypeScript, tsx y los tipos de Node.js se instalan como dependencias de desarrollo del proyecto; no se requiere instalación global. El envío usa el `fetch` nativo de Node.js: no hay dependencias de ejecución.

## Instalación

```bash
npm install
```

## Configuración

El Daemon se configura mediante variables de entorno. Para usar un archivo local, copia la plantilla y completa `DAEMON_API_KEY`:

```bash
cp .env.example .env              # Linux, macOS o Git Bash
Copy-Item .env.example .env       # PowerShell
```

| Variable | Valores aceptados | Predeterminado |
|---|---|---|
| `DAEMON_ID` | 1 a 64 caracteres: letras sin tilde, dígitos, `.`, `_` o `-` | `followup-local-01` |
| `MONITOR_INTERVAL_MS` | Entero entre 1000 y 86400000 (1 s a 24 h) | `30000` |
| `API_BASE_URL` | URL `http` o `https`, sin credenciales, query ni fragmentos | `http://127.0.0.1:3001` |
| `DAEMON_API_KEY` | **Obligatoria.** 32 a 256 caracteres `A-Z a-z 0-9 - . _ ~ + /` (y `=` al final), con al menos 10 distintos; idéntica a la de la API | — |
| `SIMULATION_MODE` | `true` o `false` (sin distinguir mayúsculas) | `true` |
| `LOG_LEVEL` | `debug`, `info`, `warn` o `error` | `info` |

- El archivo `.env` es opcional y no se versiona. Las variables ausentes toman su valor predeterminado (salvo `DAEMON_API_KEY`, que no tiene); una variable definida pero vacía se considera un error.
- Las variables definidas en el entorno del sistema o la terminal tienen prioridad sobre las de `.env`.
- Si algún valor es inválido, el Daemon informa todos los errores a la vez y finaliza con código 1. Los motivos nunca incluyen la clave.
- Los rangos de `DAEMON_ID` y `MONITOR_INTERVAL_MS` son los del contrato de la API: un valor fuera de ellos haría que la API rechazara todos los reportes (400).
- Usa `127.0.0.1` y no `localhost`: en Windows, `localhost` puede resolverse a `::1` y la API escucha solo en IPv4.
- La clave se genera una sola vez y se configura igual en ambos proyectos (ver "Generar `DAEMON_API_KEY`" en el README de `followup-api`).

## Comandos

| Comando | Descripción |
|---|---|
| `npm run dev` | Ejecuta `src/index.ts` con tsx y lo reinicia ante cambios en el código. No detecta cambios en `.env`: tras modificarlo, detén y vuelve a iniciar el proceso. |
| `npm run build` | Compila el código TypeScript de `src/` hacia `dist/`. |
| `npm start` | Ejecuta el código compilado de `dist/` (requiere `npm run build` previo). |
| `npm test` | Ejecuta las pruebas de `tests/` (`*.test.ts`) con el runner nativo `node:test` mediante tsx. |

`npm run dev` y `npm start` cargan `.env` si existe. Cuando no existe, Node.js muestra el aviso `.env not found. Continuing without it.`, que no es un error.

## Ejecución de punta a punta (Daemon → API → PostgreSQL)

1. Inicia PostgreSQL y la API según el README de `followup-api` (migraciones aplicadas y `DAEMON_API_KEY` definida). La API debe informar `API escuchando en http://127.0.0.1:3001`.
2. En este proyecto, define `DAEMON_API_KEY` con el **mismo valor** que en la API (en `.env` o en la terminal) e inicia el Daemon:

   ```powershell
   $env:DAEMON_API_KEY = "<misma clave que la API>"; npm run dev    # PowerShell
   ```

   ```bash
   export DAEMON_API_KEY="<misma clave que la API>" && npm run dev  # Bash
   ```

3. Cada muestra produce dos registros:

   ```text
   2026-11-03T17:30:51.073Z INFO  [Monitoring] CPU 94.8 % | RAM 99.8 % | Disco 37.1 % | muestra 2026-11-03T17:30:51.073Z
   2026-11-03T17:30:51.149Z INFO  [Api] Reporte enviado: HTTP 201 created, muestra 2026-11-03T17:30:51.073Z
   ```

4. Consulta los equipos: `curl http://127.0.0.1:3001/api/v1/servers` (o `Invoke-RestMethod` en PowerShell). El equipo aparece con `status: "online"` y su `latestReport`.
5. Detén el Daemon con `Ctrl+C`. El equipo sigue `online` hasta que transcurren más de `MONITOR_INTERVAL_MS × 3` desde su último contacto (90 s con el valor predeterminado); desde entonces `GET /api/v1/servers` lo muestra `offline`. El campo `offlineAt` indica ese momento.

## Funcionamiento

### Métricas simuladas

Con `SIMULATION_MODE=true`, cada muestra contiene porcentajes aleatorios de uso de CPU, RAM y disco (entre 0 y 100, con un decimal) y el momento de la muestra en formato ISO 8601 UTC. Los valores no representan el estado real del equipo.

Con `SIMULATION_MODE=false` no se generan métricas ni se envían reportes: el Daemon informa que el monitoreo real todavía no está implementado y finaliza normalmente.

### Monitoreo periódico

- La primera muestra se genera inmediatamente al iniciar.
- Cada muestra siguiente se genera `MONITOR_INTERVAL_MS` milisegundos **después de terminar** la anterior (incluido su envío), por lo que nunca se ejecutan dos muestras a la vez.
- Si una muestra falla, el error se registra y el ciclo continúa con la siguiente.

### Envío a la API

Cada muestra se envía en una petición `POST {API_BASE_URL}/api/v1/reports` con el cuerpo `ServerReport` v1 (ver [Contrato de envío](#contrato-de-envío-serverreport-v1)) y los encabezados `Content-Type: application/json` y `Authorization: Bearer <DAEMON_API_KEY>`.

| Respuesta | Significado | Log |
|---|---|---|
| `201` | Reporte nuevo guardado | `INFO` `Reporte enviado: HTTP 201 created` |
| `200` | Duplicado idéntico; renueva el último contacto | `INFO` `Reporte enviado: HTTP 200 duplicate` |
| `400`, `401`, `409`, `413`, `422` | Reporte rechazado: contrato, clave, conflicto, tamaño o reglas temporales (reloj) | `ERROR` con los motivos que devuelve la API; con `401`, recuerda revisar la clave |
| `503`, otros `5xx`, sin conexión o sin respuesta | API o PostgreSQL no disponibles | `WARN` `API no disponible: <motivo>` |

- **Sin reintentos ni cola:** una muestra que no se entrega se descarta y la siguiente muestra del ciclo vuelve a intentar el contacto. Mientras la API no reciba reportes, el equipo pasará a `offline` según su regla.
- **Tiempo máximo de espera:** 10 s por petición, o `MONITOR_INTERVAL_MS` si es menor. Así un envío lento no bloquea indefinidamente el ciclo ni la detención.
- **Sin redirecciones:** si la API respondiera con una redirección, el envío falla en lugar de reenviar la clave a otro destino.
- **Reloj:** la API rechaza (422) reportes con fechas más de 5 minutos en el futuro o muestras con más de 24 h. El reloj del equipo debe estar razonablemente sincronizado.
- El estado `online`/`offline` lo calcula la API en cada consulta con su propio reloj: `online` si `now − lastContactAt ≤ intervalMs × 3`. El Daemon no lo envía.

### Detener el Daemon

- Presiona `Ctrl+C` (o envía `SIGTERM`): el Daemon termina la muestra en curso (incluido su envío), cancela la siguiente y finaliza normalmente con código 0.
- Una segunda señal durante la detención fuerza la salida inmediata (código 130 para `SIGINT`, 143 para `SIGTERM`).
- En Windows, al usar `npm start` o `npm run dev`, la consola puede preguntar "¿Desea terminar el trabajo por lotes (S/N)?" después de que el Daemon ya se detuvo; es un comportamiento de `cmd`, no del Daemon.

### Logs

El Daemon escribe sus registros **solamente en consola** (no genera archivos de log ni los rota). Cada registro ocupa una sola línea con el formato `timestamp nivel [componente] mensaje`. Los componentes son `Daemon` (ciclo de vida), `Monitoring` (muestras) y `Api` (resultado de cada envío).

`LOG_LEVEL` define el nivel mínimo que se muestra, según la jerarquía `debug < info < warn < error`:

| Nivel | Qué registra | Canal |
|---|---|---|
| `debug` | Diagnóstico del ciclo (estado, próxima ejecución) y trazas completas de los errores | stdout |
| `info` | Inicio, configuración, cada muestra, cada envío aceptado y detención | stdout |
| `warn` | API no disponible, monitoreo real no implementado o salida forzada | stderr |
| `error` | Errores de configuración, reportes rechazados por la API y errores de monitoreo | stderr |

- Con `LOG_LEVEL=warn` o `error`, el Daemon no muestra las muestras ni los envíos exitosos aunque los siga realizando.
- Los errores de configuración se muestran siempre, incluso si el propio `LOG_LEVEL` es inválido.
- Fuera del nivel `debug`, los errores se registran sin traza (solo tipo y mensaje).
- `DAEMON_API_KEY` nunca se registra: la configuración la muestra como `[clave oculta]`, también al convertirla a JSON o inspeccionarla.

## Estructura del proyecto

```text
src/
├── index.ts                       Punto de entrada: configuración, logger, ciclo, envío y señales
├── config/index.ts                Lectura y validación de variables de entorno (loadConfig, ApiKey)
├── monitors/simulatedMetrics.ts   Generador de métricas simuladas
├── services/monitoringLoop.ts     Ciclo periódico con detención controlada
├── services/reportSender.ts       Armado de ServerReport y envío HTTP a la API
├── types/metrics.ts               Contrato SystemMetrics
├── types/report.ts                Contrato ServerReport v1
└── utils/
    ├── logger.ts                  Logger por componente con niveles
    └── timers.ts                  Límite de los temporizadores de Node.js
tests/                             Pruebas automatizadas (node:test)
```

## Contrato de datos: `SystemMetrics`

Cada muestra de métricas cumple la siguiente interfaz ([src/types/metrics.ts](src/types/metrics.ts)):

```ts
export interface SystemMetrics {
  cpuUsagePercent: number;     // 0–100, un decimal
  memoryUsagePercent: number;  // 0–100, un decimal
  diskUsagePercent: number;    // 0–100, un decimal
  /** Momento de la muestra en formato ISO 8601 UTC. */
  timestamp: string;           // p. ej. "2026-10-31T20:42:24.735Z"
}
```

Las restricciones de rango y decimales las garantiza el generador simulado y las verifican las pruebas; el tipo no las expresa por sí mismo.

## Contrato de envío: `ServerReport` v1

Es el cuerpo que exige `POST /api/v1/reports` de `followup-api` (`src/reports/dto/server-report.dto.ts`, la fuente de verdad). El Daemon lo define en [src/types/report.ts](src/types/report.ts) y compone `SystemMetrics` sin modificarlo:

```json
{
  "schemaVersion": 1,
  "daemonId": "followup-local-01",
  "sentAt": "2026-10-31T20:42:25.012Z",
  "intervalMs": 30000,
  "resources": {
    "cpuUsagePercent": 25.4,
    "memoryUsagePercent": 89.3,
    "diskUsagePercent": 9.5,
    "timestamp": "2026-10-31T20:42:24.735Z"
  }
}
```

- `sentAt` se toma justo antes del envío, después de generar la muestra, por lo que nunca es anterior a `resources.timestamp` (la API lo exige).
- `intervalMs` es `MONITOR_INTERVAL_MS`; la API lo usa para calcular el estado `offline`.
- La API identifica cada muestra por `daemonId` + `resources.timestamp` y rechaza propiedades no declaradas. Cualquier cambio en el contrato debe hacerse primero en la API.

## Limitaciones actuales

- Las métricas son simuladas; no reflejan el estado real del equipo.
- Un solo equipo por instancia del Daemon.
- No hay reintentos ni cola local: si la API no está disponible, esas muestras se pierden.
- La clave es única y compartida por todos los Daemons.
- Los logs se escriben solo en consola, sin archivos ni rotación.
- `SIGTERM` no existe como señal real en Windows; su manejo está pensado para Linux y contenedores.
- La tarea de monitoreo puede llamar a `stop()` del propio ciclo, pero no debe esperarlo (`await`): estaría esperando su propio término y la detención quedaría bloqueada.
- `npm run build` solo compila `src/`; los tipos de las pruebas no se verifican en el build.
