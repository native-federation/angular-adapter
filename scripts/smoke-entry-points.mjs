// Loads every shipped entry point of the built package with plain Node ESM, which is stricter
// than tsc's bundler resolution and Vitest (#217). Usage: node scripts/smoke-entry-points.mjs dist
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve(process.argv[2] ?? 'dist');
const readJson = rel => JSON.parse(readFileSync(join(dist, rel), 'utf8'));
const pkg = readJson('package.json');

const modules = new Map();
const schemas = new Set();

function collect(manifestPath, section, key, label) {
  if (!manifestPath) return;
  for (const [name, def] of Object.entries(readJson(manifestPath)[section] ?? {})) {
    modules.set(def[key].split('#')[0], `${label}:${name}`);
    if (def.schema) schemas.add(def.schema);
  }
}

collect(pkg.builders, 'builders', 'implementation', 'builder');
collect(pkg.schematics, 'schematics', 'factory', 'schematic');
collect(pkg['ng-update']?.migrations, 'schematics', 'factory', 'migration');
for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  const file = typeof target === 'string' ? target : (target.import ?? target.default);
  if (file.endsWith('.js')) modules.set(file, `export:${subpath}`);
}

let failures = 0;
for (const schema of schemas) {
  if (!existsSync(join(dist, schema))) {
    failures++;
    console.error(`FAIL missing schema ${schema}`);
  }
}
for (const [rel, label] of modules) {
  const file = join(dist, rel.endsWith('.js') ? rel : `${rel}.js`);
  try {
    await import(pathToFileURL(file).href);
    console.log(`ok   ${label}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${label}: ${e.code ?? ''} ${e.message.split('\n')[0]}`);
  }
}
process.exit(failures ? 1 : 0);
