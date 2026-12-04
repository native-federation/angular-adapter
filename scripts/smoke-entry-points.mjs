// Loads every shipped entry point of the built package with plain Node ESM, which is stricter
// than tsc's bundler resolution and Vitest (#217). Usage: node scripts/smoke-entry-points.mjs dist
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve(process.argv[2] ?? 'dist');
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const pkg = readJson(join(dist, 'package.json'));

const entries = [];
const failures = [];

function collect(kind, manifestRef, section, key, expected) {
  if (!manifestRef) {
    failures.push(`package.json has no ${kind} manifest`);
    return;
  }
  const manifestPath = join(dist, manifestRef);
  const baseDir = dirname(manifestPath);
  for (const [name, def] of Object.entries(readJson(manifestPath)[section] ?? {})) {
    const label = `${kind}:${name}`;
    if (typeof def[key] !== 'string') {
      failures.push(`${label} has no ${key}`);
      continue;
    }
    const [file, exportName = 'default'] = def[key].split('#');
    entries.push({ label, file: join(baseDir, file), exportName, expected });
    if (def.schema && !existsSync(join(baseDir, def.schema))) {
      failures.push(`${label} schema missing: ${def.schema}`);
    }
  }
}

// Architect builders are the object createBuilder returns; schematic factories are functions.
collect('builder', pkg.builders, 'builders', 'implementation', 'object');
collect('schematic', pkg.schematics, 'schematics', 'factory', 'function');
collect('migration', pkg['ng-update']?.migrations, 'schematics', 'factory', 'function');

const exportEntries = [];
for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  const file = typeof target === 'string' ? target : (target.import ?? target.default);
  if (typeof file === 'string' && file.endsWith('.js')) {
    exportEntries.push({ label: `export:${subpath}`, file: join(dist, file) });
  }
}
// node-preload registers loader hooks on import; load it last so it can't affect the others.
exportEntries.sort((a, b) => a.label.endsWith('/node-preload') - b.label.endsWith('/node-preload'));
entries.push(...exportEntries);

let passed = 0;
for (const { label, file, exportName, expected } of entries) {
  try {
    const mod = await import(pathToFileURL(file.endsWith('.js') ? file : `${file}.js`).href);
    if (expected && typeof mod[exportName] !== expected) {
      throw new Error(`export "${exportName}" is ${typeof mod[exportName]}, expected ${expected}`);
    }
    passed++;
    console.log(`ok   ${label}`);
  } catch (e) {
    failures.push(`${label}: ${e.code ?? ''} ${e.message.split('\n')[0]}`);
  }
}

for (const failure of failures) console.error(`FAIL ${failure}`);
console.log(`${passed}/${entries.length} entry points ok`);
process.exit(failures.length ? 1 : 0);
