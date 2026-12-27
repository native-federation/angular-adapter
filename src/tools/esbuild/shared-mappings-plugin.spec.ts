import * as path from 'path';
import type { MappingImportResolver } from '@softarc/native-federation';
import type { BuildOptions, OnResolveArgs, OnResolveOptions, PluginBuild } from 'esbuild';

import { createSharedMappingsPlugin } from './shared-mappings-plugin.js';

// Which import a barrel publishes is core's decision, covered by its mapping-imports.spec.ts.
// These cover which imports the plugin asks core about, and what it does with the answer.
type ResolveHandler = (args: OnResolveArgs) => { path?: string; external?: boolean };

const ws = path.resolve('/ws');
const browser: BuildOptions = { platform: 'browser', define: { ngServerMode: 'false' } };

function setupPlugin(
  resolverForRun: () => MappingImportResolver | undefined,
  initialOptions = browser
): { options?: OnResolveOptions; handler?: ResolveHandler; start?: () => void } {
  const registered: { options?: OnResolveOptions; handler?: ResolveHandler; start?: () => void } =
    {};
  createSharedMappingsPlugin(resolverForRun).setup({
    initialOptions,
    onStart: (start: () => void) => (registered.start = start),
    onResolve: (options: OnResolveOptions, handler: ResolveHandler) =>
      Object.assign(registered, { options, handler }),
  } as unknown as PluginBuild);
  return registered;
}

const deepImport = (overrides: Partial<OnResolveArgs> = {}) =>
  ({
    kind: 'import-statement',
    namespace: 'file',
    resolveDir: path.join(ws, 'apps/app/src'),
    path: '../../../libs/ui/src/lib/badge.component',
    importer: path.join(ws, 'apps/app/src/main.ts'),
    ...overrides,
  }) as OnResolveArgs;

describe('createSharedMappingsPlugin', () => {
  it('registers an onResolve handler for relative imports', () => {
    expect(setupPlugin(() => undefined).options?.filter).toEqual(/^[.]/);
  });

  // import() included: a lazy relative import otherwise inlines a second copy of the mapped lib.
  it.each(['import-statement', 'dynamic-import'] as const)(
    'leaves an %s external under the name core answers',
    kind => {
      const resolver = vi.fn<MappingImportResolver>(() => '@myorg/ui');
      const { handler, start } = setupPlugin(() => resolver);
      start!();

      expect(handler!(deepImport({ kind }))).toEqual({ path: '@myorg/ui', external: true });
      expect(resolver).toHaveBeenCalledExactlyOnceWith(
        path.join(ws, 'libs/ui/src/lib/badge.component'),
        path.join(ws, 'apps/app/src/main.ts')
      );
    }
  );

  it('leaves an import core declines to esbuild', () => {
    const { handler, start } = setupPlugin(() => () => null);
    start!();

    expect(handler!(deepImport())).toEqual({});
  });

  it.each([
    ['a require() call', { kind: 'require-call' }],
    // Angular's virtual modules resolve against the workspace root, so the joined path would name
    // a file the importer never asked for.
    ['an import from a virtual module', { namespace: 'angular:polyfills', resolveDir: ws }],
  ] as const)('does not ask core about %s', (_, overrides) => {
    const resolver = vi.fn<MappingImportResolver>(() => '@myorg/ui');
    const { handler, start } = setupPlugin(() => resolver);
    start!();

    expect(handler!(deepImport(overrides))).toEqual({});
    expect(resolver).not.toHaveBeenCalled();
  });

  // A resolver answers from the barrels as it first read them, so one kept across rebuilds would
  // miss a barrel edited under `ng serve`.
  it('takes a new resolver at the start of every run', () => {
    const resolverForRun = vi
      .fn<() => MappingImportResolver | undefined>()
      .mockReturnValueOnce(() => null)
      .mockReturnValueOnce(() => '@myorg/ui');
    const { handler, start } = setupPlugin(resolverForRun);

    start!();
    expect(handler!(deepImport())).toEqual({});
    start!();
    expect(handler!(deepImport())).toEqual({ path: '@myorg/ui', external: true });
  });

  it('does nothing when no lib is mapped', () => {
    const { handler, start } = setupPlugin(() => undefined);
    start!();

    expect(handler!(deepImport())).toEqual({});
  });

  // SSR on an edge runtime builds the server bundle as 'neutral'; a rewrite there emits a bare
  // specifier no import map resolves.
  it.each(['node', 'neutral'] as const)('registers nothing for a server bundle on %s', platform => {
    const resolverForRun = vi.fn(() => undefined);

    expect(setupPlugin(resolverForRun, { platform, define: { ngServerMode: 'true' } })).toEqual({});
  });
});
