import { matchesName } from '@softarc/native-federation/internal';
import type { Plugin } from 'esbuild';

// `buffer/` is the shared `buffer`, but esbuild's `external` leaves it bare with the slash, a name
// no import map holds.
export function createTrailingSlashPlugin(bareImports: readonly string[]): Plugin {
  return {
    name: 'nf-trailing-slash',
    setup(build) {
      build.onResolve({ filter: /^[^./].*\/$/ }, ({ path: specifier, kind }) => {
        const name = specifier.slice(0, -1);
        return kind !== 'entry-point' && bareImports.some(pattern => matchesName(name, pattern))
          ? { path: name, external: true }
          : undefined;
      });
    },
  };
}
