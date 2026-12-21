# FollowUP — IoT Monitoring Daemon

Agente local de monitoreo de infraestructura IoT para FollowUP, desarrollado con Node.js y TypeScript.

El Daemon simula **10 dispositivos** (2 computadores y 8 cámaras IP) y envía las métricas de cada uno a la API central (`followup-api`: NestJS + PostgreSQL), que las persiste y las expone al dashboard (`followup-dashboard`: Next.js). Cada componente es un proyecto separado y se comunican solo a través del contrato HTTP de la API.

```text
followup-daemon ──POST /api/v1/reports──▶ followup-api ──▶ PostgreSQL
 (10 dispositivos)    (un reporte por            │
                       dispositivo y tick)        ▼
                     dashboard / curl ◀── GET /api/v1/servers
```

## Estado actual

### Implementado

- Configuración tipada mediante variables de entorno, con valores predeterminados y validación estricta, alineada con los límites de la API.
- **10 dispositivos simulados por instancia**, con identificadores derivados de `DAEMON_ID`. Cada uno envía su propio reporte y la API lo trata como un equipo independiente.
- **Perfiles por tipo de dispositivo:** computadores y cámaras IP generan CPU, RAM y disco en rangos distintos, siempre bajo los umbrales predeterminados de alerta de la API.
- **Anomalías automáticas** (EA3-D5): episodios reproducibles de CPU, RAM o disco elevados, con una tasa configurable (**0,20 por defecto**) medida como proporción del tiempo. Cada episodio dura lo suficiente para que la API abra la alerta, y lo sigue un período normal que permite resolverla. Ver [Anomalías automáticas](#anomalías-automáticas).
- **Anomalías forzadas** (`SCENARIO_HIGH_*`): CPU o RAM elevadas durante toda la ejecución, y dispositivos desconectados (`SCENARIO_DISCONNECTED_DEVICES`).
- **Desconexiones programadas con recuperación automática** mediante un archivo JSON (`SCENARIO_FILE`): un dispositivo deja de reportar durante una ventana de ticks y vuelve solo, sin reiniciar el Daemon.
- **Tendencias graduales** (`SCENARIO_FILE`): subidas, bajadas y valores sostenidos de CPU, RAM o disco por dispositivo, con ruido opcional reproducible.
- **Simulación reproducible** con `SIMULATION_SEED`: la misma semilla y la misma configuración producen los mismos valores por dispositivo y tick, incluidos los episodios automáticos.
- Monitoreo periódico: primera muestra inmediata, intervalo configurable, sin ejecuciones simultáneas y con un contador de ticks.
- Envío de cada reporte a `POST /api/v1/reports` con `Authorization: Bearer <DAEMON_API_KEY>`, con tiempo máximo de espera. Un fallo en un dispositivo no afecta a los demás ni detiene el ciclo.
- Detención controlada con `Ctrl+C` (`SIGINT`) o `SIGTERM`, que espera a que terminen los envíos en curso.
- Logs en consola con niveles (`debug`, `info`, `warn`, `error`) y formato de una línea por registro. La clave nunca se registra.
- Pruebas automatizadas con `node:test`, chequeo de tipos de las pruebas, validación de sintaxis de los scripts y demostraciones contra un receptor simulado y contra una instancia aislada de la API real.

> **Cambio de comportamiento desde EA3-D5.** Sin configuración adicional, el Daemon genera anomalías automáticas con una tasa de 0,20. Por eso, en una ejecución normal, la API abrirá y resolverá alertas de rendimiento periódicamente. Para volver al comportamiento anterior (solo perfiles), define `ANOMALY_RATE=0` o agrega `"anomalies": { "rate": 0 }` al archivo de escenarios.

### Pendiente (fuera del alcance de EA3)

- Lectura de métricas reales del sistema operativo (CPU, RAM, disco).
- Cola local y reenvío de muestras no entregadas.
- Claves por Daemon (hoy la clave es única y compartida; ver H3 en `followup-api/docs/a1-cierre.md`).
- Recarga de escenarios sin reiniciar el Daemon.
- Ejecución en contenedores (Docker).

## Requisitos

- Node.js 26 o superior.
- npm 11 o superior.
- Para el envío: `followup-api` en ejecución (por defecto en `http://127.0.0.1:3001`) con la misma `DAEMON_API_KEY`.

TypeScript, tsx y los tipos de Node.js se instalan como dependencias de desarrollo del proyecto; no se requiere instalación global. El envío usa el `fetch` nativo de Node.js: no hay dependencias de ejecución.

## Instalación

```bash
npm ci
```

## Configuración

El Daemon se configura mediante variables de entorno. Para usar un archivo local, copia la plantilla. Trae una `DAEMON_API_KEY` de **demostración**, idéntica a la del `.env.example` de `followup-api`, válida solo para una instalación local de evaluación; en cualquier otro entorno, reemplázala en ambos componentes por una clave propia:

```bash
cp .env.example .env              # Linux, macOS o Git Bash
Copy-Item .env.example .env       # PowerShell
```

### Variables generales

| Variable | Valores aceptados | Predeterminado |
|---|---|---|
| `DAEMON_ID` | Prefijo de los 10 dispositivos: 1 a **57** caracteres, letras sin tilde, dígitos, `.`, `_` o `-` | `followup-local-01` |
| `MONITOR_INTERVAL_MS` | Entero entre 1000 y 86400000 (1 s a 24 h) | `30000` |
| `API_BASE_URL` | URL `http` o `https`, sin credenciales, query ni fragmentos | `http://127.0.0.1:3001` |
| `DAEMON_API_KEY` | **Obligatoria.** 32 a 256 caracteres `A-Z a-z 0-9 - . _ ~ + /` (y `=` al final), con al menos 10 distintos; idéntica a la de la API | — |
| `SIMULATION_MODE` | `true` o `false` (sin distinguir mayúsculas) | `true` |
| `LOG_LEVEL` | `debug`, `info`, `warn` o `error` | `info` |
| `SIMULATION_SEED` | Opcional. Entero entre 0 y 4294967295 | Sin definir: se genera una semilla al iniciar y se registra |
| `ANOMALY_RATE` | Opcional. Tasa de [anomalías automáticas](#anomalías-automáticas): número entre 0 y 1 con punto decimal y hasta 6 decimales (`0`, `0.2`, `0.35`, `1`). `0` las desactiva | Sin definir: `anomalies.rate` del archivo de escenarios o, si no existe, **0.2** |

### Variables de escenario (opcionales)

Listas de identificadores de dispositivo separados por comas (los espacios alrededor de las comas se ignoran). Vacías o sin definir, el escenario no se aplica. Se leen al iniciar: para cambiarlas hay que reiniciar el Daemon.

| Variable | Efecto en los dispositivos indicados |
|---|---|
| `SCENARIO_HIGH_CPU_DEVICES` | Anomalía forzada: CPU entre 85 % y 100 % en cada muestra, sin importar el perfil |
| `SCENARIO_HIGH_RAM_DEVICES` | Anomalía forzada: RAM entre 85 % y 100 % en cada muestra, sin importar el perfil |
| `SCENARIO_DISCONNECTED_DEVICES` | No generan métricas ni envían reportes durante toda la ejecución. La API los muestra `offline` después de 3 intervalos sin contacto |
| `SCENARIO_FILE` | Ruta de un [archivo de escenarios](#archivo-de-escenarios-scenario_file) JSON: desconexiones programadas, tendencias, configuración de anomalías automáticas y semilla. Definida pero vacía, inexistente o inválida es un error de configuración |

Ejemplo: `SCENARIO_HIGH_CPU_DEVICES=followup-local-01-pc-01,followup-local-01-cam-03`.

Un identificador que no corresponde a ninguno de los 10 dispositivos (por ejemplo, con otro `DAEMON_ID`) no tiene efecto. Al iniciar se registra una **advertencia** con la lista de identificadores desconocidos, sin detener el Daemon, para mantener la compatibilidad con configuraciones anteriores.

### Notas

- El archivo `.env` es opcional y no se versiona. Las variables ausentes toman su valor predeterminado (salvo `DAEMON_API_KEY`, que no tiene); una variable general definida pero vacía se considera un error.
- Las variables definidas en el entorno del sistema o la terminal tienen prioridad sobre las de `.env`.
- Si algún valor es inválido, el Daemon informa todos los errores a la vez y finaliza con código 1. Los motivos nunca incluyen la clave.
- `DAEMON_ID` admite hasta 57 caracteres porque el sufijo más largo (`-cam-08`) tiene 7: así los identificadores derivados no superan los 64 caracteres del contrato de la API. El rango de `MONITOR_INTERVAL_MS` también es el de la API: un valor fuera de él haría que la API rechazara todos los reportes (400).
- Usa `127.0.0.1` y no `localhost`: en Windows, `localhost` puede resolverse a `::1` y la API escucha solo en IPv4.
- La clave se genera una sola vez y se configura igual en ambos proyectos (ver "Generar `DAEMON_API_KEY`" en el README de `followup-api`).

## Comandos

| Comando | Descripción |
|---|---|
| `npm run dev` | Ejecuta `src/index.ts` con tsx y lo reinicia ante cambios en el código. No detecta cambios en `.env`: tras modificarlo, detén y vuelve a iniciar el proceso. |
| `npm run build` | Compila el código TypeScript de `src/` hacia `dist/`. |
| `npm start` | Ejecuta el código compilado de `dist/` (requiere `npm run build` previo). |
| `npm test` | Ejecuta las pruebas de `tests/` (`*.test.ts`) con el runner nativo `node:test` mediante tsx. |
| `npm run typecheck` | Verifica los tipos de `src/` **y de `tests/`** sin generar archivos (`tsconfig.test.json`). tsx no verifica tipos al ejecutar las pruebas, por eso este comando es aparte. |
| `npm run demo:repro` | Compila y ejecuta la [demostración reproducible](#demostración-reproducible) contra un receptor simulado. |
| `npm run demo:integration` | Compila y ejecuta la [demostración de integración](#demostración-de-integración-desconexión-y-recuperación) contra una instancia aislada de `followup-api` (`STORAGE=memory`). |
| `npm run demo:trends` | Compila y ejecuta la [demostración de tendencias](#demostración-de-tendencias-alertas-reales) contra una instancia aislada de `followup-api` (`STORAGE=memory`). |
| `npm run demo:anomalies` | Compila y ejecuta la [demostración integral de anomalías](#demostración-integral-de-anomalías-automáticas) (2 ejecuciones aisladas de 30 ticks, ≈ 5,5 min). |
| `npm run demo:soak` | La misma demostración en una [validación prolongada](#validación-prolongada) de 100 ticks (≈ 8,5 min). |
| `npm run stats:anomalies` | Compila y muestra la [evidencia estadística](#evidencia-estadística-de-la-tasa) de la tasa de anomalías automáticas (simulación acelerada, sin esperas). |
| `npm run check:scripts` | Valida la sintaxis de todos los scripts `.mjs` (`node --check`), que no pasan por el compilador. |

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

3. Al iniciar se registran la configuración, la semilla y los escenarios activos. En cada tick, cada dispositivo produce dos registros:

   ```text
   INFO  [Daemon] Semilla de simulación: 12345 (SIMULATION_SEED).
   INFO  [Monitoring] followup-local-01-pc-01 | CPU 24.3 % | RAM 75.7 % | Disco 57.9 % | muestra 2026-11-24T22:43:26.416Z
   INFO  [Api] followup-local-01-pc-01: reporte enviado HTTP 201 created, muestra 2026-11-24T22:43:26.416Z
   ```

   Con la tasa predeterminada de anomalías automáticas (0,20), también aparecen líneas `inicia anomalía automática` y `terminó la anomalía automática`, y la API abre y resuelve alertas de rendimiento (`GET /api/v1/alerts`). Con `ANOMALY_RATE=0` no hay episodios automáticos.

4. Consulta los equipos: `curl http://127.0.0.1:3001/api/v1/servers` (o `Invoke-RestMethod` en PowerShell). Aparecen los 10 dispositivos con `status: "online"` y su `latestReport`.
5. Detén el Daemon con `Ctrl+C`. Cada dispositivo sigue `online` hasta que transcurren más de `MONITOR_INTERVAL_MS × 3` desde su último contacto (90 s con el valor predeterminado); desde entonces `GET /api/v1/servers` lo muestra `offline`. El campo `offlineAt` indica ese momento.

## Funcionamiento

### Dispositivos simulados

Los identificadores se derivan de `DAEMON_ID` (con el valor predeterminado `followup-local-01`):

| Tipo | Identificadores |
|---|---|
| `computer` (2) | `{DAEMON_ID}-pc-01`, `{DAEMON_ID}-pc-02` |
| `ip-camera` (8) | `{DAEMON_ID}-cam-01` … `{DAEMON_ID}-cam-08` |

Cada identificador es el `daemonId` del reporte: la API registra 10 equipos independientes, cada uno con su propio estado `online`/`offline`.

### Perfiles por tipo de dispositivo

Con `SIMULATION_MODE=true`, cada muestra se genera dentro del rango del perfil de su tipo ([src/monitors/deviceProfiles.ts](src/monitors/deviceProfiles.ts)), con un decimal y distribución uniforme:

| Tipo | CPU | RAM | Disco |
|---|---|---|---|
| Computador | 15–75 % | 30–80 % | 25–75 % |
| Cámara IP | 10–40 % | 20–45 % | 40–80 % |
| Umbral predeterminado de alerta de la API | 85 % | 85 % | 90 % |

- **Computador:** carga variable de usuario y aplicaciones, con rangos amplios.
- **Cámara IP:** codificación de video con carga baja y estable; el disco es mayor porque guarda grabaciones.
- **Bajo los umbrales:** todos los máximos quedan al menos 5 puntos por debajo de los umbrales predeterminados de la API (`ALERT_CPU_THRESHOLD`, `ALERT_MEMORY_THRESHOLD` y `ALERT_DISK_THRESHOLD` en su `.env.example`). Una muestra de perfil nunca es "elevada": los valores elevados provienen solo de una [anomalía automática](#anomalías-automáticas), de una anomalía forzada (`SCENARIO_HIGH_*`) o de una [tendencia](#tendencias-graduales). Si la API usa otros umbrales, esta garantía puede no cumplirse.
- **Alta carga forzada:** `SCENARIO_HIGH_CPU_DEVICES` y `SCENARIO_HIGH_RAM_DEVICES` reemplazan el perfil solo en la métrica afectada (85–100 %). Las demás métricas siguen el perfil.
- Con `SIMULATION_MODE=false` no se generan métricas ni se envían reportes: el Daemon informa que el monitoreo real todavía no está implementado y finaliza normalmente.

### Simulación reproducible (`SIMULATION_SEED`)

Los valores simulados se obtienen de un generador pseudoaleatorio con semilla (mulberry32, 32 bits, sin dependencias). Con la misma semilla, dos ejecuciones producen **los mismos valores de CPU, RAM y disco para cada dispositivo en cada tick**.

- **Al iniciar** se registra la semilla usada:

  ```text
  INFO  [Daemon] Semilla de simulación: 12345 (SIMULATION_SEED).
  INFO  [Daemon] Semilla de simulación: 3141592653 (generada; defina SIMULATION_SEED=3141592653 para reproducir esta ejecución).
  ```

- **Sin `SIMULATION_SEED`** se genera una semilla aleatoria en cada arranque. Para repetir una ejecución, copia la semilla del log y defínela.
- **Independencia:** los valores de cada dispositivo se derivan solo de `(semilla, daemonId, tick)`. No dependen de que otro dispositivo esté desconectado, de un fallo de red ni del orden de los envíos. Tampoco dependen de los ticks anteriores del propio dispositivo.
- **Escenarios:** cada métrica consume siempre un valor aleatorio, en el orden CPU, RAM y disco, por lo que activar un escenario no altera las otras métricas.
- **Lo que no se reproduce:** `resources.timestamp` y `sentAt` son siempre la hora real. El contrato `ServerReport` v1 no cambia.
- Los valores dependen también del perfil: si un perfil cambia, la misma semilla produce otros valores. Por eso las pruebas fijan vectores de referencia por tipo.
- El generador no es criptográfico: se usa solo para simular métricas.

#### Contador de ticks

Un tick es una ejecución del ciclo de monitoreo:

| Momento | Valor |
|---|---|
| Antes de iniciar | 0 |
| Primera muestra (inmediata al iniciar) | 1 |
| Cada muestra siguiente | +1, aunque la muestra anterior haya fallado |
| Al detener (`Ctrl+C`) | Queda en el último tick ejecutado |
| Al reiniciar el Daemon | Vuelve a 1. El contador no se guarda en disco ni en la base de datos |

Por eso, reiniciar con la misma semilla repite la misma secuencia desde el tick 1, con timestamps nuevos. Un tick no es una unidad de tiempo: cada muestra se programa al terminar la anterior. Con `LOG_LEVEL=debug`, cada tick se registra como `DEBUG [Monitoring] Tick N`.

### Archivo de escenarios (`SCENARIO_FILE`)

Archivo JSON opcional con desconexiones programadas y, si se desea, la semilla. Ejemplo incluido: [scenarios/desconexion-cam-07.json](scenarios/desconexion-cam-07.json) (para `DAEMON_ID=followup-local-01`):

```json
{
  "version": 1,
  "description": "cam-07 se desconecta en los ticks 5 a 10 y se recupera sola en el tick 11 (sin anomalías automáticas)",
  "seed": 12345,
  "disconnections": [
    { "device": "followup-local-01-cam-07", "fromTick": 5, "toTick": 10 }
  ],
  "anomalies": { "rate": 0 }
}
```

| Campo | Obligatorio | Regla |
|---|---|---|
| `version` | Sí | Exactamente `1` |
| `description` | No | Texto; se muestra en el log al iniciar |
| `seed` | No | Entero entre 0 y 4294967295 |
| `disconnections` | No | Arreglo de ventanas `{ device, fromTick, toTick }` |
| `device` | Sí, en cada ventana | Identificador de uno de los 10 dispositivos (derivado de `DAEMON_ID`) |
| `fromTick`, `toTick` | Sí, en cada ventana | Enteros ≥ 1, con `fromTick ≤ toTick`. **Ambos extremos se incluyen** |
| `trends` | No | Arreglo de [tendencias](#tendencias-graduales) `{ device, metric, fromTick, toTick, fromValue, toValue, noise? }` |
| `anomalies` | No | Objeto de configuración de las [anomalías automáticas](#anomalías-automáticas); todos sus campos son opcionales |

**Validación estricta**, sin dependencias: cualquier campo no declarado, tipo incorrecto, tick inválido o dispositivo inexistente es un error de configuración. El Daemon informa **todos** los problemas a la vez (cada uno con el prefijo `SCENARIO_FILE` y la ruta) y finaliza con código 1. La ruta relativa se resuelve desde el directorio en que se inicia el Daemon. Se acepta la marca BOM que agregan algunos editores en Windows.

| Situación | Resultado |
|---|---|
| `SCENARIO_FILE` sin definir | Sin archivo: solo variables `SCENARIO_*` |
| Definida pero vacía | Error: `SCENARIO_FILE: está definida pero vacía` |
| Ruta inexistente o directorio | Error con la ruta absoluta |
| JSON inválido o contenido inválido | Error con el detalle de cada problema |

#### Ventanas de desconexión y recuperación

- Durante una ventana, el dispositivo **no genera métricas ni envía reportes**. Los demás dispositivos siguen normalmente y el contador de ticks sigue avanzando.
- En el tick siguiente al final de la ventana, el dispositivo **vuelve a reportar solo**, sin reiniciar el Daemon. Sus métricas son las de su semilla, perfil y tick actual: las mismas que habría tenido sin la desconexión.
- Los valores de los demás dispositivos no cambian por la desconexión (ver [Simulación reproducible](#simulación-reproducible-simulation_seed)).
- **Ventanas consecutivas** (5–7 y 8–10) se tratan como una sola (5–10): no hay reconexión intermedia.
- **Ventanas superpuestas** (5–8 y 7–12) se fusionan en su unión (5–12) y se registra una advertencia, porque suele ser un error de configuración.
- Las transiciones se registran en `info`, solo en los bordes:

  ```text
  INFO  [Daemon] Desconexión programada: followup-local-01-cam-07 en los ticks 5–10
  INFO  [Monitoring] followup-local-01-cam-07: desconectado en el tick 5 (ventana programada 5–10; reconexión automática en el tick 11).
  INFO  [Monitoring] [offline] followup-local-01-cam-07
  INFO  [Monitoring] followup-local-01-cam-07: reconectado en el tick 11 (fin de la ventana programada 5–10).
  ```

- **Detección en la API.** Con una ventana de *n* ticks, el dispositivo pasa unos `(n + 1) × MONITOR_INTERVAL_MS` sin contacto (desde su último reporte hasta el siguiente):
  - `GET /api/v1/servers` lo muestra `offline` cuando pasan más de `3 × MONITOR_INTERVAL_MS`, así que hacen falta **al menos 3 ticks** (se recomiendan 4 o más para tener margen).
  - La **alerta de conectividad** la abre el barrido periódico de la API (`ALERT_SWEEP_INTERVAL_MS`, 15 s por defecto). Para que se abra siempre, el tiempo en offline, `(n − 2) × MONITOR_INTERVAL_MS`, debe superar el intervalo del barrido: **n > 2 + ALERT_SWEEP_INTERVAL_MS / MONITOR_INTERVAL_MS**. Con 5 s y 15 s, al menos **6 ticks** (por ejemplo 5–10, que deja unos 20 s en offline).
  - La alerta se resuelve con el primer reporte después de la ventana.

#### Tendencias graduales

Una tendencia fija la evolución de **una métrica** (`cpu`, `memory` o `disk`) de **un dispositivo** entre dos ticks. Ejemplo incluido: [scenarios/tendencias-cpu-disco.json](scenarios/tendencias-cpu-disco.json):

```json
{
  "version": 1,
  "seed": 12345,
  "trends": [
    { "device": "followup-local-01-pc-01", "metric": "cpu", "fromTick": 2, "toTick": 6, "fromValue": 40, "toValue": 80 },
    { "device": "followup-local-01-pc-01", "metric": "cpu", "fromTick": 7, "toTick": 12, "fromValue": 92, "toValue": 92, "noise": 1.5 },
    { "device": "followup-local-01-pc-01", "metric": "cpu", "fromTick": 13, "toTick": 17, "fromValue": 80, "toValue": 40 },
    { "device": "followup-local-01-cam-03", "metric": "disk", "fromTick": 2, "toTick": 8, "fromValue": 60, "toValue": 95 },
    { "device": "followup-local-01-cam-03", "metric": "disk", "fromTick": 9, "toTick": 20, "fromValue": 95, "toValue": 95, "noise": 1 }
  ]
}
```

| Campo | Regla |
|---|---|
| `device` | Uno de los 10 dispositivos |
| `metric` | `cpu`, `memory` o `disk` |
| `fromTick`, `toTick` | Enteros ≥ 1, `fromTick ≤ toTick`, ambos incluidos |
| `fromValue`, `toValue` | 0 a 100, con un decimal como máximo |
| `noise` | Opcional, 0 a 20 con un decimal como máximo (0 o ausente = sin ruido) |

**Fórmula.** En décimas enteras, para `fromTick ≤ t ≤ toTick`:

```text
base(t)  = fromValue + redondeo((toValue − fromValue) × (t − fromTick) / (toTick − fromTick))
ruido(t) = redondeo((2u − 1) × noise)          u ∈ [0, 1) de una fuente propia de (semilla, dispositivo, métrica, tick)
valor(t) = acotar(base(t) + ruido(t), 0, 100)   con un decimal
```

- **Extremos exactos:** sin ruido, el valor es exactamente `fromValue` en `fromTick` y `toValue` en `toTick`. El redondeo es a la décima más cercana (las mitades hacia arriba).
- **Ascendente, descendente o sostenida:** según `fromValue` y `toValue`. Con valores iguales, el valor se mantiene durante toda la ventana. El crecimiento del almacenamiento es una tendencia ascendente de `disk`.
- **Un solo tick** (`fromTick = toTick`): vale `fromValue`. Se exige `fromValue = toValue`; si difieren, el archivo se rechaza por ambiguo.
- **Ruido:** uniforme en ±`noise`, reproducible con la semilla. Sale de una fuente propia de cada dispositivo, métrica y tick, por lo que activarlo o cambiarlo no altera ninguna otra métrica ni ningún otro dispositivo. El resultado siempre queda entre 0 y 100.
- **Antes y después** de la ventana rige la regla que corresponda a ese tick: otra tendencia, la carga forzada o el perfil normal. Al terminar una tendencia, el valor vuelve al perfil, aunque eso implique un salto. Para mantener un valor, se encadena una tendencia sostenida.
- **Tendencias consecutivas** de la misma métrica (una termina en *t* y la siguiente empieza en *t + 1*) se admiten y no necesitan ser continuas.
- **Tendencias simultáneas** en distintas métricas o dispositivos se admiten, y cada una es independiente.
- **Superposiciones:** dos tendencias del mismo dispositivo y métrica que comparten algún tick se **rechazan** como error de configuración, indicando ambas entradas. No se elige una en silencio.
- **Desconexiones:** durante una desconexión no se envía nada, haya o no tendencia. Al volver, el valor es el de la tendencia **en el tick actual**: la tendencia no se reinicia ni depende de los reportes omitidos.
- **Independencia:** cada métrica sigue consumiendo un valor aleatorio de la fuente principal aunque tenga una tendencia, por lo que las otras métricas del dispositivo y los demás dispositivos no cambian.
- **Logs (`info`):** al iniciar, `Tendencia programada: <dispositivo> · CPU en los ticks 2–6: 40 → 80 %`. Además, solo en los bordes: `inicia tendencia en el tick N` y `terminó la tendencia de CPU 2–6; desde el tick 7 rige el escenario correspondiente`. No se agrega nada a cada muestra.

#### Anomalías automáticas

El motor ([src/monitors/anomalies.ts](src/monitors/anomalies.ts)) genera **episodios** reproducibles de CPU, RAM o disco elevados en cada par dispositivo × métrica, sin intervención manual. Está **activo por defecto con una tasa de 0,20**.

**Modelo.** Para cada par, la línea de ticks se divide en ciclos de `B` ticks. Cada ciclo contiene un episodio con probabilidad `p`, que se decide por separado para cada ciclo. Si lo contiene, el episodio ocupa el comienzo del ciclo:

```text
B = rampTicks + episodeTicks + recoveryTicks

ciclo con episodio:  [ rampa (bajo el umbral) ][ meseta: episodeTicks ≥ umbral ][ recuperación: recoveryTicks normales ]
ciclo sin episodio:  [ B ticks normales (perfil) ]
```

**Tasa (proporción de tiempo en anomalía).** Cada ciclo aporta `episodeTicks` muestras elevadas con probabilidad `p`, de modo que, a largo plazo:

```text
r = p × episodeTicks / B        ⇒        p = r × B / episodeTicks        (tasa máxima: episodeTicks / B, con p = 1)
```

- **No confundir `p` con `r`.** `p` es la probabilidad de que un ciclo contenga un episodio y `r` es la proporción del tiempo en anomalía. Con los valores predeterminados (`B = 10`, `episodeTicks = 6`), `r = 0,20` requiere `p = 1/3`, y la tasa máxima alcanzable es 0,60.
- **Numerador:** pares (dispositivo, métrica, tick) con una muestra elevada **planificada** por el motor (ticks de meseta). Las muestras de la rampa forman parte del episodio, pero quedan bajo el umbral y no se cuentan.
- **Denominador:** dispositivos × 3 métricas × ticks observados.
- **Período de observación:** los ticks 1 a N de una ejecución. Pueden agregarse varias semillas.
- **No es exacto por ciclo:** en un tick dado puede haber más o menos del 20 % de pares en anomalía. La tasa es un valor esperado y converge al aumentar los ticks y los pares. El ciclo parcial anterior al primer ciclo completo nunca tiene episodio, porque quedaría truncado: eso introduce un sesgo de, como máximo, `(B − 1) / N` por par, que tiende a 0.
- **Tolerancia estadística:** se acepta `|observada − r| ≤ 0,01` con 20 semillas × 10 dispositivos × 3 métricas × 2000 ticks (1,2 millones de pares-tick). Con los valores predeterminados, la desviación estándar de la proporción agregada es de unas 0,0008, así que la tolerancia equivale a más de 10 desviaciones. Por semilla (30 pares), se acepta ±0,02, unas 5 desviaciones. Las semillas son fijas: las pruebas son deterministas y no fallan al azar. Ver [Evidencia estadística de la tasa](#evidencia-estadística-de-la-tasa).
- **Planificado frente a aplicado:** la tasa mide lo que **planifica** el motor. La proporción **aplicada** es menor cuando una regla de mayor prioridad anula una parte de los episodios (ver la precedencia más abajo) y la **reportada** a la API también descuenta los envíos fallidos.

**Garantías de cada episodio:**

| Garantía | Cómo se cumple |
|---|---|
| Suficientes muestras elevadas para abrir la alerta | Meseta de `episodeTicks ≥ openAfter` ticks consecutivos |
| Suficientes muestras normales para resolverla | Al menos `recoveryTicks ≥ resolveAfter` ticks normales entre dos mesetas |
| La variación aleatoria no corta la racha elevada | Las muestras de la meseta son uniformes en `[umbral + 1, 100]` |
| La variación aleatoria no corta la racha normal | Las rampas quedan bajo el umbral, y los umbrales deben superar el máximo de todos los perfiles |
| Sin episodios truncados al inicio | El ciclo parcial anterior al tick 1 nunca tiene episodio |

**Salto o rampa.** Con `rampTicks = 0` (predeterminado), la métrica salta del perfil a la meseta. Con `rampTicks = k`, los `k` ticks anteriores a la meseta suben linealmente, en décimas, desde el techo de los perfiles hacia el umbral, siempre por debajo de él:

```text
rampa(i) = techo + ⌊(umbral − techo) × i / (k + 1)⌋     i = 1 … k
```

`techo` es el máximo normal de la métrica en cualquier perfil: CPU 75, RAM 80 y disco 80.

**Determinismo e independencia.** Todo depende solo de `(semilla, dispositivo, métrica, ciclo o tick)`, mediante fuentes aleatorias propias que no comparten estado con la fuente principal ni entre sí:
- desfase del par: `"<id>/anomaly/<métrica>/phase"`;
- decisión del ciclo: `"<id>/anomaly/<métrica>/block"`;
- valor de la meseta: `"<id>/anomaly/<métrica>"`.

El desfase evita que todos los pares comiencen sus ciclos en el mismo tick. Activar, desactivar o anular un episodio no cambia ningún otro valor, y cada métrica sigue consumiendo su valor de la fuente principal.

**Reproducibilidad.** Una ejecución se reproduce con la misma **versión del simulador**, la misma **semilla** y la **configuración completa**: `DAEMON_ID` (los identificadores intervienen en el cálculo), `ANOMALY_RATE`, el archivo de escenarios y las variables `SCENARIO_*`. Cambiar `B`, por ejemplo con otro `episodeTicks`, cambia el calendario de episodios. Subir la tasa sin cambiar `B` conserva los episodios anteriores y agrega otros.

**Configuración (`"anomalies"` en `SCENARIO_FILE` y `ANOMALY_RATE`).** Ejemplo incluido: [scenarios/anomalias-demo.json](scenarios/anomalias-demo.json).

```json
"anomalies": {
  "rate": 0.2,
  "thresholds": { "cpu": 85, "memory": 85, "disk": 90 },
  "openAfter": 5,
  "resolveAfter": 3,
  "episodeTicks": 6,
  "recoveryTicks": 4,
  "rampTicks": 0
}
```

| Campo | Regla | Predeterminado |
|---|---|---|
| `rate` | 0 a 1; `ANOMALY_RATE` tiene prioridad | `0.2` |
| `thresholds.cpu` / `.memory` / `.disk` | Umbral de referencia del simulador, con un decimal como máximo. Debe ser **mayor que el techo de los perfiles** (75 / 80 / 80) y como máximo 99 | `85` / `85` / `90` |
| `openAfter` | Muestras elevadas consecutivas para abrir una alerta (referencia), de 1 a 100 | `5` |
| `resolveAfter` | Muestras normales consecutivas para resolverla (referencia), de 1 a 100 | `3` |
| `episodeTicks` | Duración de la meseta: entero ≥ `openAfter`, hasta 1000 | `openAfter + 1` (6) |
| `recoveryTicks` | Período normal tras la meseta: entero ≥ `resolveAfter`, hasta 1000 | `resolveAfter + 1` (4) |
| `rampTicks` | Ticks de rampa antes de la meseta: entero de 0 a 100 (0 = salto) | `0` |

- **Valores de referencia:** son los valores predeterminados de alerta de `followup-api`, pero el Daemon **no consulta ni modifica** la configuración de la API, ni consume sus alertas. El envío sigue siendo unidireccional. Si la API usa otros umbrales, conviene configurar los mismos aquí.
- **Un tick de margen:** la meseta y la recuperación predeterminadas duran un tick más que el mínimo. Así, una muestra perdida (un envío fallido) no impide abrir ni resolver la alerta.
- **Configuraciones incompatibles son errores, nunca correcciones silenciosas.** El Daemon informa todos los problemas y finaliza con código 1 en estos casos:
  - un umbral menor o igual que el techo de los perfiles (los períodos normales podrían alcanzarlo y la alerta no se resolvería);
  - un umbral mayor que 99 (no quedan valores elevados posibles);
  - `episodeTicks < openAfter` o `recoveryTicks < resolveAfter`;
  - una tasa mayor que la máxima alcanzable con esa duración (`episodeTicks / B`).
- **Compatibilidad:** un archivo sin la sección `anomalies` sigue siendo válido y usa la tasa predeterminada. Los ejemplos de EA3-D3 y EA3-D4 incluyen `"anomalies": { "rate": 0 }` para aislar lo que demuestran.

**Logs.** Ningún log se agrega por métrica ni por tick:
- Al iniciar (`info`): `Anomalías automáticas (predeterminada; ANOMALY_RATE=0 las desactiva): tasa 0.2 (20 % del tiempo de cada dispositivo y métrica) · umbrales CPU 85 / RAM 85 / Disco 90 % · episodio: salto + 6 ticks elevados · recuperación 4 ticks · ciclo 10 ticks · probabilidad de episodio por ciclo 0.3333 · tasa máxima 60 % · …`. El origen de la tasa es `ANOMALY_RATE`, `SCENARIO_FILE` o `predeterminada`.
- En los bordes de cada episodio:
  - `inicia anomalía automática en el tick N · CPU en los ticks 12–17 (≥ 86 %); se aplican las 6 muestras elevadas` o `…; se aplican 4 de 6 muestras elevadas (anuladas: 2 por desconexión)`;
  - `terminó la anomalía automática de CPU en los ticks 12–17 (≥ 86 %); recuperación desde el tick 18`.
- Los episodios totalmente anulados (por ejemplo, la CPU de un dispositivo con carga forzada) se registran en `debug`.
- El origen de cada anomalía se distingue en el log: `Anomalía forzada · CPU elevada (SCENARIO_HIGH_CPU_DEVICES)`, `Tendencia programada: …` y `anomalía automática`.
- El Daemon **nunca afirma que la API detectó una alerta**. Esa comprobación corresponde a las demostraciones de integración.

#### Precedencia entre variables y archivo

**Precedencia definitiva por dispositivo y métrica** (en cada tick):

| Prioridad | Regla | Efecto |
|---|---|---|
| 1 | Desconexión (`SCENARIO_DISCONNECTED_DEVICES` o ventana programada) | No hay muestra ni envío |
| 2 | Anomalía forzada (`SCENARIO_HIGH_CPU_DEVICES` / `SCENARIO_HIGH_RAM_DEVICES`) | 85–100 % en esa métrica |
| 3 | Tendencia programada que cubre el tick | Valor de la tendencia |
| 4 | Episodio de anomalía automática planificado en el tick | Valor de la rampa o la meseta |
| 5 | Perfil normal del tipo de dispositivo | Uniforme en el rango del perfil |

- Las anomalías forzadas y las tendencias **no se cuentan como anomalías automáticas**. Un episodio automático anulado, total o parcialmente, por una regla de mayor prioridad queda **planificado pero no aplicado** en esos ticks, y el log indica cuántas muestras elevadas se aplican.
- Los episodios no se reprograman ni se desplazan. Una regla de mayor prioridad tampoco altera la secuencia de otros dispositivos ni de otras métricas.
- **Desconexión durante un episodio:** no hay envío. Al volver, si el episodio sigue en curso, la métrica toma el valor del **tick actual**. La API cuenta las muestras recibidas, así que un episodio con muestras omitidas puede no alcanzar `openAfter` y no abrir alerta. La prueba correspondiente lo verifica.

**Configuración y conflictos:**

| Dato | Precedencia | Conflicto |
|---|---|---|
| Semilla | `SIMULATION_SEED` > `seed` del archivo > generada al iniciar | Si ambas están definidas y difieren, se usa `SIMULATION_SEED` y se registra una advertencia |
| Tasa de anomalías automáticas | `ANOMALY_RATE` > `anomalies.rate` del archivo > 0,20 | Si ambas están definidas y difieren, se usa `ANOMALY_RATE` y se registra una advertencia |
| Desconexión de un dispositivo | `SCENARIO_DISCONNECTED_DEVICES` (toda la ejecución) > ventanas del archivo | Las ventanas de ese dispositivo se ignoran y se registra una advertencia |
| Envío de reportes | Una desconexión (estática o programada) impide el envío | Las tendencias de un dispositivo en `SCENARIO_DISCONNECTED_DEVICES` se ignoran con una advertencia |
| Tendencia de una métrica forzada | La anomalía forzada prevalece | La tendencia se ignora con una advertencia; las de las otras métricas se mantienen |

El log de inicio indica el origen de la semilla: `(SIMULATION_SEED)`, `(SCENARIO_FILE)` o `(generada; …)`.

La versión 1 del archivo creció por etapas sin cambiar las secciones existentes: `disconnections` (EA3-D3), `trends` (EA3-D4) y `anomalies` (EA3-D5). Los archivos anteriores siguen siendo válidos. La única diferencia es que, sin `anomalies`, rige la tasa predeterminada de 0,20.

### Monitoreo periódico

- La primera muestra se genera inmediatamente al iniciar.
- En cada tick, los 10 dispositivos generan y envían su reporte en paralelo. El tick termina cuando terminan todos los envíos.
- El tick siguiente comienza `MONITOR_INTERVAL_MS` milisegundos **después de terminar** el anterior, por lo que nunca se ejecutan dos ticks a la vez.
- Si un dispositivo falla, el error se registra y los demás dispositivos y el ciclo continúan.

### Envío a la API

Cada reporte se envía en una petición `POST {API_BASE_URL}/api/v1/reports` con el cuerpo `ServerReport` v1 (ver [Contrato de envío](#contrato-de-envío-serverreport-v1)) y los encabezados `Content-Type: application/json` y `Authorization: Bearer <DAEMON_API_KEY>`.

| Respuesta | Significado | Log |
|---|---|---|
| `201` | Reporte nuevo guardado | `INFO` `{dispositivo}: reporte enviado HTTP 201 created` |
| `200` | Duplicado idéntico; renueva el último contacto | `INFO` `{dispositivo}: reporte enviado HTTP 200 duplicate` |
| `400`, `401`, `409`, `413`, `422` | Reporte rechazado: contrato, clave, conflicto, tamaño o reglas temporales (reloj) | `ERROR` con los motivos que devuelve la API; con `401`, recuerda revisar la clave |
| `503`, otros `5xx`, sin conexión o sin respuesta | API o PostgreSQL no disponibles | `WARN` `{dispositivo}: API no disponible: <motivo>` |

- **Sin reintentos ni cola:** un reporte que no se entrega se descarta y el tick siguiente vuelve a intentar el contacto. Mientras la API no reciba reportes de un dispositivo, este pasará a `offline` según su regla.
- **Tiempo máximo de espera:** 10 s por petición, o `MONITOR_INTERVAL_MS` si es menor. Así un envío lento no bloquea indefinidamente el ciclo ni la detención.
- **Sin redirecciones:** si la API respondiera con una redirección, el envío falla en lugar de reenviar la clave a otro destino.
- **Reloj:** la API rechaza (422) reportes con fechas más de 5 minutos en el futuro o muestras con más de 24 h. El reloj del equipo debe estar razonablemente sincronizado.
- El estado `online`/`offline` lo calcula la API en cada consulta con su propio reloj: `online` si `now − lastContactAt ≤ intervalMs × 3`. El Daemon no lo envía.

### Detener el Daemon

- Presiona `Ctrl+C` (o envía `SIGTERM`): el Daemon termina el tick en curso (incluidos sus envíos), cancela el siguiente y finaliza normalmente con código 0.
- Una segunda señal durante la detención fuerza la salida inmediata (código 130 para `SIGINT`, 143 para `SIGTERM`).
- En Windows, al usar `npm start` o `npm run dev`, la consola puede preguntar "¿Desea terminar el trabajo por lotes (S/N)?" después de que el Daemon ya se detuvo; es un comportamiento de `cmd`, no del Daemon.

### Logs

El Daemon escribe sus registros **solamente en consola** (no genera archivos de log ni los rota). Cada registro ocupa una sola línea con el formato `timestamp nivel [componente] mensaje`. Los componentes son `Daemon` (ciclo de vida, semilla y escenarios), `Monitoring` (muestras y dispositivos desconectados) y `Api` (resultado de cada envío).

`LOG_LEVEL` define el nivel mínimo que se muestra, según la jerarquía `debug < info < warn < error`:

| Nivel | Qué registra | Canal |
|---|---|---|
| `debug` | Diagnóstico del ciclo (estado, número de tick, próxima ejecución), lista de dispositivos con su tipo, episodios automáticos totalmente anulados y trazas completas de los errores | stdout |
| `info` | Inicio, configuración, archivo de escenarios, semilla y su origen, tasa y configuración efectiva de las anomalías automáticas, anomalías forzadas, desconexiones y tendencias programadas, transiciones (`desconectado` / `reconectado en el tick N`), inicio y fin de cada tendencia y de cada episodio automático, cada muestra, `[offline] {dispositivo}` por cada desconectado, cada envío aceptado y detención | stdout |
| `warn` | API no disponible, identificadores desconocidos en `SCENARIO_*`, conflictos de precedencia (semilla, tasa, desconexiones, tendencias anuladas por carga forzada) o ventanas superpuestas en los escenarios, monitoreo real no implementado o salida forzada | stderr |
| `error` | Errores de configuración, reportes rechazados por la API y errores de monitoreo | stderr |

- Con `LOG_LEVEL=warn` o `error`, el Daemon no muestra las muestras ni los envíos exitosos aunque los siga realizando.
- Los errores de configuración se muestran siempre, incluso si el propio `LOG_LEVEL` es inválido.
- Fuera del nivel `debug`, los errores se registran sin traza (solo tipo y mensaje).
- `DAEMON_API_KEY` nunca se registra: la configuración la muestra como `[clave oculta]`, también al convertirla a JSON o inspeccionarla.

## Demostración reproducible

[scripts/repro-demo.mjs](scripts/repro-demo.mjs) ejecuta el Daemon compilado varias veces contra un **receptor HTTP simulado** local que responde `201` a cada reporte. No usa la API, PostgreSQL ni credenciales reales, y no lee `.env`: el Daemon se inicia sin `--env-file`, con un entorno controlado y una clave ficticia.

```bash
npm run demo:repro                 # compila y ejecuta 5 ticks por ejecución (≈ 40 s)
npm run demo:repro -- --ticks 50   # 50 ticks por ejecución (≈ 5 min)
```

| Ejecución | Configuración |
|---|---|
| A y B | `SIMULATION_SEED=12345` |
| C | `SIMULATION_SEED=12345` con `demo-cam-07` desconectada |
| D | Sin semilla (se genera y se registra) |
| E | La semilla generada en D |
| F | `SIMULATION_SEED=54321` |
| G y H | El ejemplo de tendencias (semilla 12345 del archivo) |
| I y J | `SIMULATION_SEED=12345` con la **tasa predeterminada** de anomalías automáticas (15 ticks) |
| K | `SIMULATION_SEED=12345` con `ANOMALY_RATE=0` (15 ticks), como referencia de I |

A–H verifican las garantías de EA3-D1 a EA3-D4 y, por eso, **desactivan explícitamente** las anomalías automáticas (`ANOMALY_RATE=0` o `"anomalies": { "rate": 0 }` en el archivo de tendencias). La demostración verifica:
- que A y B sean idénticas, con timestamps reales distintos;
- que en C los otros 9 dispositivos coincidan con A;
- que D y E sean idénticas y que F sea distinta;
- que todas las métricas queden dentro de su perfil y bajo los umbrales predeterminados de la API;
- que el payload conserve el contrato v1, y que las tendencias se reproduzcan y solo cambien lo programado;
- que I y J sean idénticas;
- que I difiera de K exactamente en las muestras de los episodios planificados, y que el resto sea idéntico;
- que K coincida con A en los ticks comunes.

Termina con código 0 si todo se cumple y 1 si algo falla.

La verificación de umbrales es local: la demostración **no ejecuta el motor de alertas de la API**.

## Demostración de integración (desconexión y recuperación)

[scripts/integration-demo.mjs](scripts/integration-demo.mjs) valida la desconexión programada contra el **motor real de alertas** de `followup-api`:

```bash
npm run demo:integration                                   # unos 75 s
node scripts/integration-demo.mjs --api-dir ../followup-api  # otra ubicación de la API (requiere npm run build)
```

- Inicia una **instancia aislada** de la API compilada (`followup-api/dist/main.js`) con `STORAGE=memory`, en un puerto libre de `127.0.0.1`. La configuración de alertas se fija **explícitamente** con la referencia del Daemon (umbrales 85/85/90, 5 y 3 muestras, barrido de 15 s). No usa PostgreSQL, no lee ni modifica archivos `.env` y genera una **clave de prueba aleatoria** para cada ejecución. Requiere que `followup-api` esté compilada (`dist/`) y [vigente](#vigencia-de-la-api-compilada).
- Inicia el Daemon con `MONITOR_INTERVAL_MS=5000` y un `SCENARIO_FILE` temporal: semilla 12345, `integ-cam-07` desconectada en los ticks 5–10 y `"anomalies": { "rate": 0 }` para aislar la desconexión. Consulta `GET /api/v1/servers` y `GET /api/v1/alerts` cada segundo durante 14 ticks.
- Verifica que `cam-07` no reporte en los ticks 5–10, que la API la muestre `offline` y abra la alerta de conectividad antes de la recuperación, que vuelva a `online` desde el tick 11 y que la alerta quede resuelta. También verifica que los otros 9 dispositivos sigan `online`, que todas las métricas coincidan con las esperadas por `(semilla, dispositivo, tick)` y que no aparezcan otras alertas.
- **Ticks evaluados: 1–14.** La consulta termina cuando el Daemon registra `Tick 15`, lo que confirma que el tick 14 terminó. La última fila de la salida (`tick 15 (iniciado; no se evalúa)`) es el estado de la API en ese momento, y las muestras del tick 15 no se cuentan. Se esperan 10 × 14 − 6 = **134 muestras** (cam-07 no reporta en los 6 ticks de la ventana).
- Al terminar, incluso si algo falla, detiene la API y el Daemon y borra el archivo de escenario temporal. Termina con código 0 si todo se cumple y 1 si algo falla.

## Demostración de tendencias (alertas reales)

[scripts/trends-demo.mjs](scripts/trends-demo.mjs) valida las tendencias contra el **motor real de alertas** de `followup-api`:

```bash
npm run demo:trends                                   # unos 95 s
node scripts/trends-demo.mjs --api-dir ../followup-api  # otra ubicación de la API (requiere npm run build)
```

- Usa el ejemplo [scenarios/tendencias-cpu-disco.json](scenarios/tendencias-cpu-disco.json) con `DAEMON_ID=trend`. En pc-01, la CPU sube de 40 a 80 (ticks 2–6), se mantiene en 92 ± 1,5 (7–12) y baja de 80 a 40 (13–17). En cam-03, el disco crece de 60 a 95 (2–8) y se mantiene en 95 ± 1 (9–20).
- Inicia una instancia aislada de la API (`STORAGE=memory`) con la **configuración de alertas fijada explícitamente** en sus valores predeterminados: umbrales 85/85/90, abrir tras 5 muestras elevadas, resolver tras 3 normales y barrido cada 15 s. Sin PostgreSQL, sin `.env` y con una clave de prueba aleatoria.
- Calcula con el código compilado del Daemon el valor esperado de cada dispositivo y tick, y con la regla de la API el tick esperado de apertura y resolución de cada alerta. **El diseño tiene margen:** la meseta de CPU (≥ 90,5) y el disco (≥ 94 desde el tick 8) quedan siempre sobre el umbral aunque haya ruido, y la subida y la bajada (≤ 80) siempre debajo. No depende de que el ruido supere el umbral por azar.
- Muestra la evolución tick a tick y verifica: las 180 muestras iguales al modelo; la subida, la meseta y la bajada; `cpu_high` abierta en el tick 11 (5.ª muestra elevada) y resuelta en el tick 15 (3.ª normal); `disk_high` abierta en el tick 12; que no haya otras alertas; que las métricas sin tendencia sean idénticas al perfil; y que se conserve el contrato v1.
- Evalúa los ticks 1–18 y al terminar detiene la API y el Daemon y borra el archivo temporal.
- El ejemplo incluye `"anomalies": { "rate": 0 }`, así que las anomalías automáticas no interfieren con las alertas de las tendencias.
- **Verificación de ritmo** (también en `demo:integration` y `demo:anomalies`): informa la mayor separación entre dos ticks. Si el equipo se pausa 15 s o más (por suspensión o carga extrema), la API declara `offline` a los dispositivos y abre alertas de conectividad que el escenario no prevé. La demostración lo marca como falla y no lo oculta. Conviene ejecutarla sin otras tareas pesadas en paralelo.

## Demostración integral de anomalías automáticas

[scripts/anomalies-demo.mjs](scripts/anomalies-demo.mjs) valida las anomalías automáticas, junto con las demás capacidades, contra el **motor real de alertas** de `followup-api`:

```bash
npm run demo:anomalies                                    # 2 ejecuciones aisladas de 30 ticks (≈ 5,5 min)
node scripts/anomalies-demo.mjs --ticks 40 --runs 2 --report salida.json   # requiere npm run build
```

- **Escenario:** [scenarios/anomalias-demo.json](scenarios/anomalias-demo.json) con el `DAEMON_ID` predeterminado, es decir, lo mismo que obtiene quien ejecuta el ejemplo. Incluye:
  - anomalías automáticas con tasa 0,20 y la configuración de referencia;
  - la tendencia de CPU de pc-01 (sube en 2–6, meseta en 7–12, baja en 13–17);
  - la desconexión programada de cam-07 en los ticks 12–19;
  - `SCENARIO_HIGH_CPU_DEVICES=followup-local-01-cam-02` (anomalía forzada).
- **Aislamiento de fallos:** un proxy local entre el Daemon y la API responde `503` a `cam-05` en ticks puntuales (8, 47 y 83 si están dentro de la ejecución). Sirve para comprobar que un fallo no afecta a los demás dispositivos, y además mide la latencia de cada envío.
- **API aislada** en cada ejecución: `STORAGE=memory`, clave de prueba aleatoria y configuración de alertas explícita. No usa PostgreSQL ni lee `.env`.
- **Modelo:** con el código de producción compilado (`dist/`) calcula los valores de cada dispositivo y tick, los episodios planificados y su aplicación. Con la regla de la API (sobre las muestras que efectivamente recibe) calcula las alertas esperadas. El escenario no depende de coincidencias: cada caso se verifica contra el modelo.
- **Verifica en cada ejecución:**
  - ritmo y ausencia de ejecuciones superpuestas (cada tick registra sus 10 resultados antes de que empiece el siguiente);
  - todas las métricas iguales al modelo y las muestras de perfil dentro del rango de su tipo;
  - inicio y fin de cada episodio registrados por el Daemon;
  - alertas de rendimiento de la API iguales al modelo en **dispositivo, tipo, tick de apertura y tick de resolución**, y con el umbral de referencia;
  - alertas automáticas de CPU, RAM y disco abiertas y resueltas;
  - la anomalía forzada (alerta abierta en el tick 5 y episodios automáticos de esa CPU anulados) y la alerta de la tendencia (tick 11 → 15);
  - la alerta de conectividad de cam-07, detectada por el barrido durante la ventana y resuelta al reconectarse;
  - los fallos inyectados, solo en cam-05;
  - el contrato v1 en **todas** las peticiones, la ausencia de errores y advertencias, y la limpieza de los procesos.
- **Entre ejecuciones:** compara las métricas y las alertas de rendimiento por dispositivo, tipo y ticks. **No exige timestamps, identificadores internos ni tiempos de barrido idénticos.** Para las alertas de conectividad compara el dispositivo y el tick de resolución, y acepta cualquier tick de apertura dentro de la ventana, porque depende del momento del barrido de la API.
- Imprime la evolución tick a tick (muestras elevadas por origen y alertas abiertas y resueltas por la API), la proporción planificada y la aplicada, y las alertas registradas.

### Validación prolongada

```bash
npm run demo:soak        # 1 ejecución de 100 ticks de 5 s (≈ 8,5 min)
```

Es la misma demostración con `--ticks 100 --runs 1`, y verifica la continuidad de los ciclos, la ausencia de ejecuciones superpuestas, el aislamiento de fallos, la ausencia de desconexiones involuntarias, los episodios y la limpieza. También informa:
- la separación máxima entre ticks;
- la duración máxima de un tick;
- la latencia de la API a través del proxy (p50, p99 y máximo);
- el retraso máximo del propio proceso de la demostración. Si este también se retrasó, la pausa afectó a todo el equipo.

Si se produce una pausa de 10 s o más, imprime la evidencia disponible **sin atribuir una causa**:
- la duración del tick;
- los retrasos del propio proceso;
- las latencias cercanas;
- los diagnósticos del ciclo del Daemon.

En cada ejecución también lista los **eventos de suspensión del equipo** registrados por Windows: `Kernel-Power` 506 y 507 (espera moderna) y 42 y 107 (suspensión). Los obtiene leyendo el registro de eventos del sistema.

**Equipo en espera.** Las pausas largas observadas en EA3-D4 y EA3-D5 coincidieron con entradas del equipo en la espera moderna de Windows. Durante la espera se suspenden todos los procesos (Daemon, API y la propia demostración). Al volver, la API ve muchos segundos sin contacto y declara `offline` a todos los dispositivos. No es un fallo del Daemon, pero invalida la demostración, que lo informa como falla.

Por eso, en Windows, `demo:integration`, `demo:trends`, `demo:anomalies` y `demo:soak` piden al sistema que no entre en suspensión mientras corren:
- usan `SetThreadExecutionState` desde un proceso auxiliar;
- la solicitud es temporal, se libera al terminar y no cambia ninguna configuración;
- se desactiva con `--no-keep-awake`.

Cerrar la tapa del equipo o suspenderlo manualmente sigue interrumpiendo la demostración.

### Evidencia estadística de la tasa

```bash
npm run stats:anomalies                      # 20 semillas × 10 dispositivos × 3 métricas × 2000 ticks
node scripts/anomaly-stats.mjs --ticks 5000 --seeds 50
```

Es una simulación acelerada con el motor compilado, sin enviar reportes ni esperar. Para varias configuraciones (tasas 0 a 0,60, rampas, otras rachas) informa la proporción observada, el valor esperado exacto (que descuenta el ciclo parcial inicial), la desviación estándar, el puntaje z y el rango por semilla. Termina con código 1 si alguna configuración queda fuera de la tolerancia de ±0,01.

### Vigencia de la API compilada

Antes de iniciar la API, las demostraciones de integración comprueban que `followup-api/dist/` corresponda a `src/`:
- transpilan cada archivo de `src/` (sin pruebas) con el TypeScript y la configuración de la propia API, y comparan el resultado con el `.js` de `dist/`;
- normalizan solo los metadatos de decoradores, que dependen del análisis de tipos;
- comparan contenido, no fechas: las fechas cambian al copiar o restaurar archivos sin que cambie el código.

Si algún archivo difiere o falta, la demostración se detiene y pide compilar la API. Solo lee archivos y no modifica la API.

## Guía de demostración académica

Permite reproducir las **seis mejoras** sin editar código. Requiere `npm ci` una vez. Para las demostraciones con la API real, `followup-api` debe estar compilada en `../followup-api`: se inicia aislada en memoria, sin PostgreSQL. Cada comando compila el Daemon, ejecuta la demostración, imprime las verificaciones y termina con código 0 si todas se cumplen.

| # | Mejora | Comando | Qué observar |
|---|---|---|---|
| 1 | Anomalías controladas (tasa configurable, 20 % por defecto) | `npm run demo:anomalies` y `npm run stats:anomalies` | Episodios automáticos de CPU, RAM y disco que abren y resuelven alertas reales; proporción observada ≈ 0,20 con 20 semillas; reproducibilidad entre dos ejecuciones aisladas |
| 2 | Tendencias de consumo | `npm run demo:trends` | La CPU de pc-01 sube, se mantiene sobre 85 y baja (alerta abierta en el tick 11 y resuelta en el 15); el disco de cam-03 crece hasta superar 90 |
| 3 | Fallos individuales programados | `npm run demo:integration` | cam-07 deja de reportar exactamente en los ticks 5–10; la API la muestra `offline` y abre la alerta de conectividad |
| 4 | Recuperación automática | `npm run demo:integration` | cam-07 vuelve a reportar en el tick 11 sin reiniciar el Daemon; la alerta queda resuelta |
| 5 | Perfiles por tipo de dispositivo | `npm run demo:repro` | Máximos observados por tipo (computador frente a cámara IP), siempre dentro de su rango |
| 6 | Patrones reproducibles | `npm run demo:repro` | Ejecuciones con la misma semilla idénticas, incluidas las tendencias (G = H) y las anomalías automáticas (I = J) |

**Ejecución manual con la API y el Dashboard** (con PostgreSQL, según el README de `followup-api`), sin editar código:

```powershell
$env:DAEMON_API_KEY = "<misma clave que la API>"
$env:MONITOR_INTERVAL_MS = "5000"
$env:SCENARIO_FILE = "scenarios/anomalias-demo.json"                     # anomalías 20 %, tendencia y desconexión
$env:SCENARIO_HIGH_CPU_DEVICES = "followup-local-01-cam-02"              # opcional: anomalía forzada
npm start                                                                # requiere npm run build previo
```

Otros ejemplos:
- `$env:ANOMALY_RATE = "0"` desactiva las anomalías automáticas.
- `$env:ANOMALY_RATE = "0.35"` aumenta la tasa.
- `$env:SCENARIO_FILE = "scenarios/tendencias-cpu-disco.json"` muestra solo las tendencias.
- `$env:SCENARIO_FILE = "scenarios/desconexion-cam-07.json"` muestra solo la desconexión.

Con la misma semilla y la misma configuración, el log y las alertas se repiten en cada ejecución.

## Capacidades, simulaciones y alcance

| Categoría | Contenido |
|---|---|
| **Capacidades implementadas** (código de producción, con pruebas) | Configuración validada; 10 dispositivos; perfiles por tipo; semilla y contador de ticks; anomalías automáticas con tasa configurable; anomalías forzadas; desconexiones programadas con recuperación; tendencias; precedencia por métrica; envío `ServerReport` v1 con aislamiento de fallos; logs por bordes; detención controlada |
| **Simulaciones** (lo que representan, no lo que miden) | Todas las métricas son **sintéticas**: CPU, RAM y disco no provienen de ningún equipo. Las desconexiones son omisiones de envío programadas, no fallas de red reales. Los "fallos" de la demostración integral los inyecta un proxy de prueba |
| **Validación de integración** | Las demostraciones `demo:integration`, `demo:trends`, `demo:anomalies` y `demo:soak` usan la API real (motor de alertas incluido), aislada en memoria. La detección de alertas la comprueba la demostración, nunca el Daemon |
| **Fuera del alcance** | Métricas reales del sistema operativo; cola local y reintentos; claves por Daemon; recarga de escenarios en caliente; contenedores; cambios en la API, el Dashboard, PostgreSQL o el contrato del payload; consumo de alertas o de configuración de la API por parte del Daemon |

## Arquitectura interna

```text
index.ts ── loadConfig ─ createDeviceRegistry ─ loadScenarioFile ─ resolveSeed ─ resolveAnomalySettings ─ combineScenarios
   │                                                                                              │
   │                                                                              ScenarioController (sin estado)
   ▼                                                                                              │
MonitoringLoop (tick 1, 2, …; sin superposición) ──▶ createSimulationTick(tick) ◀────────────────┘
                                                         │  por dispositivo, en paralelo (Promise.allSettled)
                                                         ├─ transitionAt / trendEdgesAt / anomalyEdgesAt → observador → logs
                                                         ├─ disconnectionAt → sin muestra
                                                         ├─ metricDecisionAt × 3: forzada > tendencia > anomalía automática > perfil
                                                         ├─ generatePlannedMetrics(perfil, plan, createTickRandom(semilla, id, tick))
                                                         └─ buildServerReport → ReportSender.send → POST /api/v1/reports
```

- **Sin estado entre ticks:** cada decisión es una función pura de la configuración, la semilla, el dispositivo, la métrica y el tick. Las transiciones y los bordes se calculan comparando con el tick anterior, sin memoria.
- **Fuentes aleatorias separadas:**
  - principal: `(semilla, id, tick)`, con un valor por métrica, en el orden CPU, RAM y disco;
  - ruido de tendencias: `(semilla, id/trend/métrica, tick)`;
  - anomalías: `(semilla, id/anomaly/métrica/…)`.
  Por eso ninguna regla desplaza los valores de otra métrica o de otro dispositivo.
- **Aislamiento de fallos:** un error de un dispositivo (envío, generación u observador) se registra y no afecta a los demás ni al ciclo.
- **Unidireccional:** el Daemon solo envía reportes; no lee alertas ni configuración de la API.

## Estructura del proyecto

```text
src/
├── index.ts                         Punto de entrada: configuración, dispositivos, ciclo, envío y señales
├── config/
│   ├── index.ts                     Lectura y validación de variables de entorno (loadConfig, ApiKey)
│   └── scenarioFile.ts              Lectura y validación de SCENARIO_FILE y reglas de precedencia
├── monitors/
│   ├── anomalies.ts                 Motor de anomalías automáticas: ciclos, episodios, valores y validación
│   ├── deviceProfiles.ts            Perfiles de operación normal por tipo de dispositivo
│   ├── deviceRegistry.ts            Los 10 dispositivos simulados y sus identificadores
│   ├── scenarioController.ts        Escenarios por dispositivo y tick (estáticos, ventanas y tendencias)
│   ├── simulatedMetrics.ts          Generador de métricas por plan (perfil, alta carga o valor fijo)
│   └── trends.ts                    Motor de tendencias: interpolación, ruido y acotado
├── services/
│   ├── monitoringLoop.ts            Ciclo periódico con contador de ticks y detención controlada
│   ├── reportSender.ts              Armado de ServerReport y envío HTTP a la API
│   └── simulationTick.ts            Ejecución de un tick: precedencia por métrica, bordes, 10 dispositivos en paralelo y aislamiento de fallos
├── types/
│   ├── device.ts                    Tipos de dispositivo
│   ├── metrics.ts                   Contrato SystemMetrics
│   └── report.ts                    Contrato ServerReport v1
└── utils/
    ├── logger.ts                    Logger por componente con niveles
    ├── seededRandom.ts              Generador con semilla y fuente por (semilla, dispositivo, tick)
    └── timers.ts                    Límite de los temporizadores de Node.js
scenarios/
├── anomalias-demo.json              Ejemplo integral: anomalías automáticas, tendencia y desconexión
├── desconexion-cam-07.json          Ejemplo: desconexión programada y recuperación (sin anomalías automáticas)
└── tendencias-cpu-disco.json        Ejemplo: subida, meseta y bajada de CPU; crecimiento del disco (sin anomalías automáticas)
scripts/
├── anomalies-demo.mjs               Integración con API aislada: anomalías, reproducibilidad y validación prolongada
├── anomaly-stats.mjs                Evidencia estadística de la tasa (simulación acelerada)
├── check-scripts.mjs                Validación de sintaxis de los scripts .mjs
├── integration-demo.mjs             Integración con una API aislada (STORAGE=memory): desconexión y recuperación
├── trends-demo.mjs                  Integración con una API aislada: tendencias y alertas de rendimiento
├── repro-demo.mjs                   Demostración reproducible con receptor simulado
└── lib/demo-utils.mjs               Utilidades comunes: API aislada, vigencia de dist/, modelo de alertas, proxy de fallos
tests/                               Pruebas automatizadas (node:test)
tsconfig.test.json                   Chequeo de tipos de src/ y tests/ (npm run typecheck)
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

Las restricciones de rango y decimales las garantiza el generador simulado y las verifican las pruebas; el tipo no las expresa por sí mismo. Los perfiles acotan aún más los rangos, sin cambiar el contrato.

## Contrato de envío: `ServerReport` v1

Es el cuerpo que exige `POST /api/v1/reports` de `followup-api` (`src/reports/dto/server-report.dto.ts`, la fuente de verdad). El Daemon lo define en [src/types/report.ts](src/types/report.ts) y compone `SystemMetrics` sin modificarlo:

```json
{
  "schemaVersion": 1,
  "daemonId": "followup-local-01-pc-01",
  "sentAt": "2026-10-31T20:42:25.012Z",
  "intervalMs": 30000,
  "resources": {
    "cpuUsagePercent": 25.4,
    "memoryUsagePercent": 61.3,
    "diskUsagePercent": 49.5,
    "timestamp": "2026-10-31T20:42:24.735Z"
  }
}
```

- `daemonId` es el identificador del dispositivo (`{DAEMON_ID}-pc-01`, `{DAEMON_ID}-cam-03`, etc.).
- `sentAt` se toma justo antes del envío, después de generar la muestra, por lo que nunca es anterior a `resources.timestamp` (la API lo exige).
- `intervalMs` es `MONITOR_INTERVAL_MS`; la API lo usa para calcular el estado `offline`.
- La API identifica cada muestra por `daemonId` + `resources.timestamp` y rechaza propiedades no declaradas. Cualquier cambio en el contrato debe hacerse primero en la API.

## Limitaciones actuales

- Las métricas son simuladas; no reflejan el estado real de ningún equipo. Fuera de las tendencias y de los episodios, cada muestra es independiente de la anterior dentro de su perfil.
- Las tendencias son lineales por tramos y el ruido es uniforme. Al terminar una tendencia el valor vuelve al perfil sin transición; para evitar el salto, se encadena otra tendencia.
- La tasa de anomalías automáticas es un valor esperado a largo plazo: en ejecuciones cortas la proporción observada varía, y es algo menor por el ciclo parcial inicial. Los episodios terminan con un salto al perfil (la rampa solo existe al comenzar).
- Los umbrales de las anomalías automáticas son una referencia del simulador: si la API se configura con otros, hay que ajustar `anomalies.thresholds` para que los episodios abran y resuelvan alertas como se espera. El Daemon no lo detecta por sí mismo.
- Un episodio automático anulado parcialmente (por una tendencia, una carga forzada, una desconexión o un envío fallido) puede no alcanzar las muestras necesarias para abrir una alerta. Es el comportamiento previsto y queda registrado en el log.
- La cantidad y los tipos de dispositivos son fijos: 2 computadores y 8 cámaras por instancia.
- Los escenarios (variables y `SCENARIO_FILE`) se leen al iniciar; para cambiarlos hay que reiniciar el Daemon. Al reiniciar, el contador de ticks vuelve a 1 y las ventanas programadas se cuentan de nuevo desde ese tick.
- Las ventanas se expresan en ticks, no en tiempo: su duración real es aproximadamente `ticks × MONITOR_INTERVAL_MS`, más la duración de los envíos de cada tick.
- No hay reintentos ni cola local: si la API no está disponible, esas muestras se pierden.
- La clave es única y compartida por todos los Daemons y dispositivos.
- Los logs se escriben solo en consola, sin archivos ni rotación.
- `SIGTERM` no existe como señal real en Windows; su manejo está pensado para Linux y contenedores.
- La tarea de monitoreo puede llamar a `stop()` del propio ciclo, pero no debe esperarlo (`await`): estaría esperando su propio término y la detención quedaría bloqueada.
- `npm run build` solo compila `src/`; los tipos de las pruebas se verifican con `npm run typecheck`.
