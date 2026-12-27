import * as esbuild from 'esbuild';

import { createTrailingSlashPlugin } from './trailing-slash-plugin.js';

async function importsOf(contents: string, bareImports: string[]): Promise<string[]> {
  const { metafile } = await esbuild.build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    format: 'esm',
    write: false,
    metafile: true,
    outfile: 'out.js',
    external: [...bareImports, 'other'],
    plugins: [createTrailingSlashPlugin(bareImports)],
  });
  return Object.values(metafile.outputs)[0]!.imports.map(i => i.path);
}

describe('createTrailingSlashPlugin', () => {
  it.each([
    ['a shared package', 'buffer/', ['buffer'], 'buffer'],
    ['a scoped one', '@scope/pkg/', ['@scope/pkg'], '@scope/pkg'],
    ['one a pattern covers', '@scope/pkg/sub/', ['@scope/pkg/*'], '@scope/pkg/sub'],
    ['no name without a slash', 'buffer', ['buffer'], 'buffer'],
    ['no name that is not shared', 'other/', ['buffer'], 'other/'],
  ])('changes %s', async (_, specifier, bareImports, expected) => {
    expect(await importsOf(`import '${specifier}';`, bareImports)).toEqual([expected]);
  });

  it('covers a lazy import', async () => {
    expect(await importsOf(`import('buffer/');`, ['buffer'])).toEqual(['buffer']);
  });
});
