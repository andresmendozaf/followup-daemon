// Validación de sintaxis de los scripts .mjs (que no pasan por el compilador de TypeScript):
// ejecuta `node --check` sobre cada archivo de scripts/ y scripts/lib/. No ejecuta los scripts.
//
// Uso:  npm run check:scripts
// Termina con código 0 si todos son válidos y 1 si alguno tiene errores de sintaxis.

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.mjs')) files.push(path);
  }
};
walk(scriptsDir);

let failures = 0;
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  const name = relative(join(scriptsDir, '..'), file);
  if (result.status === 0) {
    console.log(`  OK    ${name}`);
  } else {
    failures++;
    console.log(`  FALLA ${name}\n${result.stderr.replace(/^/gm, '        ')}`);
  }
}
console.log(`\n${files.length - failures} de ${files.length} scripts con sintaxis válida.`);
process.exitCode = failures === 0 ? 0 : 1;
