import { normalizeContextOptions } from './normalize-context-options.js';

describe('normalizeContextOptions', () => {
  const builderOptions = { someBuilderOption: 1 } as never;
  const context = { workspaceRoot: '/ws' } as never;
  const compileContext = {
    sourceFileCache: {} as never,
    tsConfig: 'tsconfig.json',
    cacheDir: '/cache',
  };
  const bundleOptions = {
    kind: 'exposed' as const,
    entryPoints: [{ fileName: 'a.ts', outName: 'a.js' }],
    bareImports: Object.freeze(['rxjs']),
    resolveMappingImport: () => null,
    outdir: '/out',
    chunks: true,
    platform: 'node' as const,
  };

  it('joins what the adapter holds with what core passes per bundle', () => {
    const { kind: _, ...perBundle } = bundleOptions;

    expect(normalizeContextOptions(builderOptions, context, compileContext, bundleOptions)).toEqual({
      builderOptions,
      context,
      ...compileContext,
      ...perBundle,
    });
  });

  it("copies core's readonly bare imports", () => {
    const result = normalizeContextOptions(builderOptions, context, compileContext, bundleOptions);

    expect(() => result.bareImports.push('x')).not.toThrow();
    expect(bundleOptions.bareImports).toEqual(['rxjs']);
  });
});
