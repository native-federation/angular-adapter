import type { Plugin, PluginBuild } from 'esbuild';
import * as path from 'path';
import type { MappingImportResolver } from '@softarc/native-federation';

// esbuild's `external` only matches the unresolved specifier, so it misses the deep relative
// paths Angular emits for references it synthesizes — a template dependency reached through an
// imported NgModule, say — which would then be inlined alongside the federated copy.
// `resolverForRun` is called at the start of every run: a resolver answers from the barrels as it
// first read them, and Angular, not core, schedules the app build's rebuilds.
export function createSharedMappingsPlugin(
  resolverForRun: () => MappingImportResolver | undefined
): Plugin {
  return {
    name: 'nf-shared-mappings',
    setup(build: PluginBuild) {
      // Angular applies code plugins to the server bundle too, which resolves externals itself.
      // `platform` does not identify it — SSR on an edge runtime builds as 'neutral', and
      // Angular uses that for browser-side global scripts as well. `ngServerMode` is defined
      // 'true' on the server bundles and 'false' on the browser one.
      if (build.initialOptions.define?.['ngServerMode'] === 'true') {
        return;
      }

      let resolveMapping: MappingImportResolver | undefined;
      build.onStart(() => {
        resolveMapping = resolverForRun();
      });

      build.onResolve({ filter: /^[.]/ }, args => {
        const isImport = args.kind === 'import-statement' || args.kind === 'dynamic-import';
        // Angular's virtual modules ('angular:polyfills' and friends) resolve against the
        // workspace root, so the path joined below would not be the one the importer meant.
        if (!resolveMapping || !isImport || args.namespace !== 'file') {
          return {};
        }

        // Unresolved: the resolver does its own extension and index resolution.
        const importName = resolveMapping(path.join(args.resolveDir, args.path), args.importer);

        return importName ? { path: importName, external: true } : {};
      });
    },
  };
}
