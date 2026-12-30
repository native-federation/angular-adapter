import type { Loader, Plugin } from 'esbuild';

const NAMESPACE = 'file-url';
const IS_RESOLVING = Symbol('file-url');

// Only esm: the value of a require() is the string itself, and a url() in CSS is no JavaScript.
const IMPORT_KINDS = new Set(['import-statement', 'dynamic-import']);

/**
 * Makes the address that the `file` loader gives absolute: a relative one is relative to the page,
 * not to the remote that imported the file.
 *
 * Goes first: it asks the other plugins where the file is, and one of them may answer for good.
 */
export function createFileUrlPlugin(loader: Record<string, Loader> | undefined): Plugin {
  const extensions = Object.keys(loader ?? {})
    .filter(extension => loader![extension] === 'file')
    .map(extension => extension.replace(/[^\w]/g, '\\$&'));

  return {
    name: 'file-url',
    setup(build) {
      if (extensions.length === 0) return;

      build.onResolve({ filter: /.*/, namespace: NAMESPACE }, ({ path }) => ({ path }));

      build.onResolve({ filter: new RegExp(`(${extensions.join('|')})$`) }, async args => {
        if (!IMPORT_KINDS.has(args.kind) || args.pluginData?.[IS_RESOLVING]) return undefined;

        const { importer, kind, namespace, resolveDir } = args;
        const resolved = await build.resolve(args.path, {
          importer,
          kind,
          namespace,
          resolveDir,
          pluginData: { ...args.pluginData, [IS_RESOLVING]: true },
        });
        if (resolved.errors.length > 0 || resolved.external || resolved.namespace !== 'file') {
          return resolved;
        }
        return { path: resolved.path, namespace: NAMESPACE };
      });

      // A page can't use a file: address, so a bundle that a server reads from disk keeps a
      // relative one. Pure, or esbuild keeps a file that nothing uses.
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, ({ path }) => ({
        contents: `import file from ${JSON.stringify(path)};
export default /* @__PURE__ */ (() => import.meta.url.startsWith("file:") ? file : new URL(file, import.meta.url).href)();`,
      }));
    },
  };
}
