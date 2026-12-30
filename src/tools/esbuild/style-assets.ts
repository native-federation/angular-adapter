import type * as esbuild from 'esbuild';
import type * as TypeScript from 'typescript';
import { loadWorkspaceTypeScript } from './workspace-typescript.js';

// Stands in for the folder the bundle is served from, which is only known at run time.
export const STYLE_ASSETS_PUBLIC_PATH = 'nf-style-assets:/';

// Only a hash, because a name may need escaping in a URL.
export const MEDIA_NAMES = '[hash]';

const RESOLVE = '__nfResolveStyleAssets';

// A page can't use a file: address, so a bundle that a server reads from disk keeps a relative one.
const RESOLVE_SOURCE = `
function ${RESOLVE}(css) {
  const base = import.meta.url.startsWith("file:") ? "./" : new URL(".", import.meta.url).href;
  return css.replaceAll("${STYLE_ASSETS_PUBLIC_PATH}", () => base);
}`;

const countPlaceholders = (text: string) => text.split(STYLE_ASSETS_PUBLIC_PATH).length - 1;

// A url() in a <style> element is relative to the page, not to the remote that brought the style.
export function resolveStyleAssets(ts: typeof TypeScript, code: string): string {
  if (!code.includes(STYLE_ASSETS_PUBLIC_PATH)) return code;

  // As .ts: with `isolatedModules` Angular emits TypeScript, where .js would read `<T>` as JSX.
  const source = ts.createSourceFile('a.ts', code, ts.ScriptTarget.ESNext);
  let resolved = '';
  let position = 0;
  let found = 0;

  const visit = (node: TypeScript.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      const start = node.getStart(source);
      const literal = code.slice(start, node.end);
      const count = countPlaceholders(literal);
      if (count === 0) return;
      found += count;
      // Pure, or esbuild keeps the component when nothing uses it.
      resolved += `${code.slice(position, start)}/* @__PURE__ */ ${RESOLVE}(${literal})`;
      position = node.end;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  if (found !== countPlaceholders(code)) {
    throw new Error('The address of an image or font in a component style could not be resolved.');
  }

  // Appended, so that no line of the source map moves.
  return resolved + code.slice(position) + RESOLVE_SOURCE;
}

// esbuild runs one onLoad per file, and Angular's is the one that emits the styles.
export function resolveStyleAssetsOnLoad(
  build: esbuild.PluginBuild,
  workspaceRoot: string
): esbuild.PluginBuild['onLoad'] {
  return (options, callback) =>
    build.onLoad(options, async args => {
      const result = await callback(args);
      if (!result?.contents) return result;
      const code = Buffer.from(result.contents as Uint8Array).toString('utf-8');
      return code.includes(STYLE_ASSETS_PUBLIC_PATH)
        ? { ...result, contents: resolveStyleAssets(loadWorkspaceTypeScript(workspaceRoot), code) }
        : result;
    });
}
