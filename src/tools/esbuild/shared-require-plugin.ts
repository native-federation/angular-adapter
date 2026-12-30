import * as fs from 'node:fs';
import { isBuiltin } from 'node:module';
import * as path from 'node:path';
import { maybeCommonjsModule, REQUIRE_REGEX, transform, UMD_REGEXES } from '@chialab/cjs-to-esm';
import { matchesExternal } from '@softarc/native-federation/internal';
import type { Plugin } from 'esbuild';

/**
 * What `require()` of a shared package returns, given its ES namespace. Its source is copied into
 * the bundles, so it uses nothing outside its body.
 *
 * Known limit: an ES module whose default has all its other exports as keys, or that has no other
 * exports, looks like a CommonJS package. `require(x)` is then that default, without a `default`.
 */
function toRequireResult(namespace: Record<string, unknown>): unknown {
  // Node.js adds this name to a CommonJS file that it imports itself.
  if ('module.exports' in namespace) return namespace['module.exports'];
  if (namespace['__esModule'] || !('default' in namespace)) return namespace;
  const names = new Set(Object.keys(Object(namespace['default'])));
  // By name, not by value: a CommonJS package may change a property after it loaded.
  const isCommonJs = Object.keys(namespace).every(
    key => key === 'default' || names.has(key) || namespace[key] === undefined
  );
  if (isCommonJs) return namespace['default'];

  const result = { __esModule: true };
  for (const key of Object.keys(namespace)) {
    // A getter, because an ES module can change an export after it loaded.
    Object.defineProperty(result, key, { enumerable: true, get: () => namespace[key] });
  }
  return result;
}

// With `ignoreUnusedDeps` off, core puts each built-in (`fs` and `node:fs`) before the shared names.
// Importing one would break a browser bundle that only requires it in a try block.
function withoutDefaultExternals(external: readonly string[]): string[] {
  return external.filter((name, index) => {
    if (!isBuiltin(name) || external.indexOf(name) !== index) return true;
    return !external.includes(name.startsWith('node:') ? name.slice(5) : `node:${name}`);
  });
}

/**
 * Turns `require()` of a shared package into an import: a browser has no `require`.
 *
 * Custom plugins go between the two: they may resolve a name first, but a loader of theirs without
 * a namespace must not get the virtual modules.
 */
export function createSharedRequirePlugins(
  external: readonly string[],
  platform: 'browser' | 'node'
): { loader: Plugin; resolver: Plugin } {
  const shared = withoutDefaultExternals(external);
  const withoutSlash = (specifier: string) => specifier.replace(/\/$/, '');

  // A subpath only when it is listed itself: a missing one that is optional (in a try block) has to
  // fail when it is called, not when the file loads.
  const isRequired = (specifier: string) =>
    shared.some(pattern =>
      pattern.includes('*')
        ? matchesExternal(withoutSlash(specifier), pattern)
        : withoutSlash(specifier) === pattern
    ) ||
    (platform === 'node' && isBuiltin(specifier));

  const loader: Plugin = {
    name: 'shared-require-loader',
    setup(build) {
      const { sourcemap, sourcesContent } = build.initialOptions;

      build.onResolve({ filter: /.*/, namespace: 'shared-require' }, ({ path: name }) => ({
        path: name,
        namespace: 'shared-import',
      }));

      // esbuild does not know every built-in, so it can't be left to find them external.
      build.onResolve({ filter: /.*/, namespace: 'shared-import' }, ({ path: name }) => ({
        path: name,
        external: true,
      }));

      // Two modules: only a CommonJS one can return a value that is not a namespace.
      build.onLoad({ filter: /.*/, namespace: 'shared-require' }, ({ path: name }) => ({
        contents: `module.exports = require(${JSON.stringify(name)}).result;`,
      }));

      build.onLoad({ filter: /.*/, namespace: 'shared-import' }, ({ path: name }) => ({
        contents: `import * as namespace from ${JSON.stringify(name)};
export const result = (${toRequireResult})(namespace);`,
      }));

      // Gives a .cjs entry its named exports. Not for .js: it loses those of some packages (#83).
      build.onLoad({ filter: /\.cjs$/, namespace: 'file' }, async ({ path: file }) => {
        const code = await fs.promises.readFile(file, 'utf-8');
        if (!(await maybeCommonjsModule(code))) return undefined;
        // The conversion hides `module` and `exports` from UMD code, which then skips its requires.
        const isUmd = UMD_REGEXES.some(regex => regex.test(code));
        if (isUmd && [...code.matchAll(REQUIRE_REGEX)].some(match => isRequired(match[3]!))) {
          return undefined;
        }

        const result = await transform(code, {
          sourcemap: !!sourcemap,
          source: path.basename(file),
          sourcesContent,
          ignore: isRequired,
        });
        if (!result) return undefined;

        const map = result.map && Buffer.from(JSON.stringify(result.map)).toString('base64');
        return {
          contents: map
            ? `${result.code}\n//# sourceMappingURL=data:application/json;base64,${map}\n`
            : result.code,
          loader: 'js',
        };
      });
    },
  };

  const resolver: Plugin = {
    name: 'shared-require-resolver',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, ({ path: specifier, kind }) => {
        if (kind === 'entry-point') return undefined;

        const name = withoutSlash(specifier);
        if (kind === 'require-call' && isRequired(specifier)) {
          return { path: name, namespace: 'shared-require' };
        }
        const isSlashed = name !== specifier && shared.some(p => matchesExternal(name, p));
        return isSlashed ? { path: name, external: true } : undefined;
      });
    },
  };

  return { loader, resolver };
}
