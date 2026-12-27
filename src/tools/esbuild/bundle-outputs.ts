import * as fs from 'fs';
import * as path from 'path';
import type * as esbuild from 'esbuild';
import type { EntryPoint } from '@softarc/native-federation';

export type OutputKind = 'chunk' | 'asset' | { entry: string };

const SCRIPT = /\.[cm]?js$/;
const REACHING_IMPORTS = new Set<string>([
  'import-statement',
  'dynamic-import',
  'require-call',
]);

// Classifies esbuild's outputs for core: an output built from an EntryPoint is its entry, a script
// the entries reach by import is a chunk, the rest (source maps, CSS, media, web workers and their
// own split files) are assets. Keyed by absolute output path.
export function classifyOutputs(
  metafile: esbuild.Metafile,
  entryPoints: EntryPoint[],
  workspaceRoot: string
): Map<string, OutputKind> {
  const kinds = new Map<string, OutputKind>();
  // esbuild reports an entry reached through a symlink by its real path.
  const source = (file: string) => realpath(path.resolve(workspaceRoot, file));
  const byStem = new Map<string, EntryPoint[]>();
  for (const ep of entryPoints) {
    const stem = path.parse(ep.outName).name;
    byStem.set(stem, [...(byStem.get(stem) ?? []), ep]);
  }

  const queue: string[] = [];
  for (const [outPath, output] of Object.entries(metafile.outputs)) {
    if (!output.entryPoint) continue;
    const stem = path.basename(outPath).replace(SCRIPT, '');
    // A lazily imported module carries an entryPoint too and may share an entry's name.
    const ep = byStem
      .get(stem)
      ?.find(candidate => source(candidate.fileName) === source(output.entryPoint!));
    if (!ep) continue;
    kinds.set(path.resolve(workspaceRoot, outPath), { entry: ep.outName });
    queue.push(outPath);
  }

  while (queue.length > 0) {
    const output = metafile.outputs[queue.pop()!];
    for (const imported of output?.imports ?? []) {
      if (imported.external || !REACHING_IMPORTS.has(imported.kind)) continue;
      const absolute = path.resolve(workspaceRoot, imported.path);
      if (kinds.has(absolute) || !SCRIPT.test(imported.path)) continue;
      kinds.set(absolute, 'chunk');
      queue.push(imported.path);
    }
  }

  return kinds;
}

function realpath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    // Plugin namespaces such as `virtual:x` are no file.
    return file;
  }
}
