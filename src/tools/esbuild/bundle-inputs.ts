import * as path from 'path';
import type * as esbuild from 'esbuild';

const SCRIPT = /\.[cm]?[jt]sx?$/;

// The metafile lists what esbuild loaded; templates, stylesheets and tsconfigs reach the output
// only through the compiler, which lists them in referencedFiles. Its scripts are left out: that
// list holds the whole TypeScript program, not only what this bundle imports.
export function bundleInputs(
  metafile: esbuild.Metafile | undefined,
  workspaceRoot: string,
  referencedFiles: readonly string[] = []
): string[] {
  const loaded = Object.keys(metafile?.inputs ?? {})
    // Plugin namespaces such as `angular:polyfills` are no file.
    .filter(input => path.isAbsolute(input) || !/^[\w-]+:/.test(input))
    .map(input => path.resolve(workspaceRoot, input));
  const resources = referencedFiles.filter(file => !SCRIPT.test(file)).map(f => path.normalize(f));

  return [...new Set([...loaded, ...resources])];
}
