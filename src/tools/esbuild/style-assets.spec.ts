import * as esbuild from 'esbuild';
import ts from 'typescript';

import { resolveStyleAssets } from './style-assets.js';

// Runs the result as if the browser loaded the bundle from `url`.
function evaluate(code: string, url: string): unknown {
  const resolved = resolveStyleAssets(ts, code).replaceAll('import.meta.url', '__url');
  return new Function('__url', `${resolved}; return x;`)(url);
}

const STYLES = 'a{background:url(nf-style-assets:/A.svg),url(nf-style-assets:/B.svg)}';

describe('resolveStyleAssets', () => {
  it.each(['"', "'", '`'])('points a literal in %s quotes at the folder of the bundle', quote => {
    expect(evaluate(`const x = [${quote}${STYLES}${quote}]`, 'https://remote/sub/One.js?v=1')).toEqual([
      'a{background:url(https://remote/sub/A.svg),url(https://remote/sub/B.svg)}',
    ]);
  });

  // A `$&` in the folder would be a pattern for a replacement string.
  it('keeps special characters in the address', () => {
    expect(evaluate(`const x = '${STYLES}'`, 'https://remote/$&/One.js')).toContain(
      'url(https://remote/$&/A.svg)'
    );
  });

  // SSR reads the bundles of the host itself from disk, and a page can't load a file: address.
  it('stays relative in a bundle that is read from disk', () => {
    expect(evaluate(`const x = '${STYLES}'`, 'file:///srv/dist/One.js')).toBe(
      'a{background:url(./A.svg),url(./B.svg)}'
    );
  });

  it('leaves code without the placeholder alone', () => {
    expect(resolveStyleAssets(ts, 'const x = "a";')).toBe('const x = "a";');
  });

  // Angular emits TypeScript with `isolatedModules`; read as JavaScript, `<T>` starts a JSX element.
  it('finds the styles below a generic arrow function', () => {
    const resolved = resolveStyleAssets(
      ts,
      `const id = <T>(value: T): T => value;\nexport const x = id('${STYLES}');`
    );

    expect(resolved).toContain(`(${"'" + STYLES + "'"})`);
    expect(ts.transpile(resolved, { target: ts.ScriptTarget.ESNext })).toContain('import.meta.url');
  });

  it('keeps every line where it was, for the source map', () => {
    const lines = ['const a = 1;', `const x = '${STYLES}';`, 'const b = 2;'];

    const resolved = resolveStyleAssets(ts, lines.join('\n')).split('\n');

    expect(resolved[0]).toBe(lines[0]);
    expect(resolved[2]).toBe(lines[2]);
  });

  it('lets esbuild drop an unused component', async () => {
    const code = resolveStyleAssets(
      ts,
      `const x = /* @__PURE__ */ f({ styles: ['${STYLES}'] }); export const y = 1;`
    );

    const { outputFiles } = await esbuild.build({
      stdin: { contents: code },
      bundle: true,
      format: 'esm',
      write: false,
    });

    expect(outputFiles[0]!.text).not.toContain('nf-style-assets');
  });

  // Shipping it would only show as a missing image in the browser.
  it('fails on a placeholder that it can not replace', () => {
    expect(() =>
      resolveStyleAssets(ts, 'const x = `${prefix} a{background:url(nf-style-assets:/A.svg)}`;')
    ).toThrow('could not be resolved');
  });
});
