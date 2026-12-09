import * as fs from 'fs';
import * as esbuild from 'esbuild';
import { AbortedError } from '@softarc/native-federation/internal';

import { createAngularBuildAdapter } from './angular-esbuild-adapter.js';
import { createAngularEsbuildContext } from './angular-bundler.js';
import { createNodeModulesEsbuildContext } from './node-modules-bundler.js';
import { normalizeContextOptions } from '../../utils/normalize-context-options.js';
import { createExternalsCacheKey } from './externals-cache-key.js';
import { resolveSharedBundleSettings } from './shared-bundle-settings.js';
import { entriesByOutputName } from './output-entries.js';

vi.mock('fs');
vi.mock('esbuild', () => ({ stop: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./angular-bundler.js', () => ({ createAngularEsbuildContext: vi.fn() }));
vi.mock('./node-modules-bundler.js', () => ({ createNodeModulesEsbuildContext: vi.fn() }));
vi.mock('../../utils/normalize-context-options.js', () => ({ normalizeContextOptions: vi.fn() }));
vi.mock('./externals-cache-key.js', () => ({ createExternalsCacheKey: vi.fn() }));
vi.mock('./shared-bundle-settings.js', () => ({ resolveSharedBundleSettings: vi.fn() }));
vi.mock('./output-entries.js', () => ({ entriesByOutputName: vi.fn() }));

const sharedBundleSettings = { target: ['chrome120'], sourcemap: false as const, plugins: [] };
const externalsCacheKey = { adapter: 'adapter@1.0.0', options: { target: 'chrome120' } };

const ngBuilderOptions = {} as never;
const mapping = { kind: 'mapping' } as never;
const exposed = { kind: 'exposed' } as never;
const shared = { kind: 'shared' } as never;
const context = { workspaceRoot: '/ws' } as never;

function makeCtx() {
  return {
    rebuild: vi.fn().mockResolvedValue({
      outputFiles: [{ path: '/tmp/build/main.js', contents: new TextEncoder().encode('code') }],
    }),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
}

function normalizedWith(overrides: Record<string, unknown> = {}) {
  return {
    builderOptions: ngBuilderOptions,
    context,
    entryPoints: [{ fileName: 'a.ts', outName: 'a.js' }],
    external: [],
    outdir: '/out',
    cache: { bundlerCache: { invalidate: vi.fn(), loadResultCache: {} }, cachePath: '/c' },
    hash: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(normalizeContextOptions).mockReturnValue(normalizedWith() as never);
  vi.mocked(resolveSharedBundleSettings).mockResolvedValue(sharedBundleSettings);
  vi.mocked(createExternalsCacheKey).mockReturnValue(externalsCacheKey);
  vi.mocked(entriesByOutputName).mockReturnValue(new Map());
  vi.mocked(createAngularEsbuildContext).mockResolvedValue({
    ctx: makeCtx() as never,
    pluginDisposed: Promise.resolve(),
  });
  vi.mocked(createNodeModulesEsbuildContext).mockResolvedValue({
    ctx: makeCtx() as never,
    pluginDisposed: Promise.resolve(),
  });
});

describe('createAngularBuildAdapter', () => {
  // #148: core reads the key before setup(), so it must exist as soon as the adapter does.
  it('exposes the externals cache key built from the resolved shared settings', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    expect(resolveSharedBundleSettings).toHaveBeenCalledWith(ngBuilderOptions, context);
    expect(createExternalsCacheKey).toHaveBeenCalledWith(sharedBundleSettings);
    expect(adapter.externalsCacheKey).toBe(externalsCacheKey);
  });

  it('bundles shared externals with the same settings the cache key was built from', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    await adapter.setup('browser-shared', shared);

    expect(createNodeModulesEsbuildContext).toHaveBeenCalledWith(
      expect.anything(),
      sharedBundleSettings
    );
  });

  it('throws when build is called before setup', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await expect(adapter.build('remote')).rejects.toThrow(
      'No context found for build "remote". Call setup() first.'
    );
  });

  it('throws when disposing a name that was never set up', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await expect(adapter.dispose('ghost')).rejects.toThrow(
      "Could not dispose of non-existing build 'ghost'"
    );
  });

  it('uses the Angular esbuild context for mapping and exposed builds', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    await adapter.setup('mapping-bundle', mapping);
    await adapter.setup('remote', exposed);

    expect(createAngularEsbuildContext).toHaveBeenCalledWith(expect.anything(), 'mapping-bundle');
    expect(createAngularEsbuildContext).toHaveBeenCalledWith(expect.anything(), 'remote');
    expect(createNodeModulesEsbuildContext).not.toHaveBeenCalled();
  });

  // core 4.9 contract (core#203): a second setup under the same name replaces the context.
  it('disposes the old context before setting up the same name again', async () => {
    const oldCtx = makeCtx();
    let releasePlugin!: () => void;
    const oldPluginDisposed = new Promise<void>(resolve => (releasePlugin = resolve));
    vi.mocked(createAngularEsbuildContext).mockResolvedValueOnce({
      ctx: oldCtx as never,
      pluginDisposed: oldPluginDisposed,
    });
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    const replacing = adapter.setup('remote', exposed);
    await new Promise(resolve => setTimeout(resolve, 0));
    // #47: the new compiler plugin must not start before the old one reset Angular's TS state
    expect(oldCtx.dispose).toHaveBeenCalledTimes(1);
    expect(createAngularEsbuildContext).toHaveBeenCalledTimes(1);

    releasePlugin();
    await replacing;
    expect(createAngularEsbuildContext).toHaveBeenCalledTimes(2);
    await adapter.build('remote');
    expect(oldCtx.rebuild).not.toHaveBeenCalled();
  });

  it('uses the node_modules context for shared builds', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    await adapter.setup('deps', shared);

    expect(createNodeModulesEsbuildContext).toHaveBeenCalledTimes(1);
    expect(createAngularEsbuildContext).not.toHaveBeenCalled();
  });

  // #157: setup() used to patch node_modules/@angular/core in place (and the pnpm store with it).
  it('does not touch the file system during setup', async () => {
    // Every path "exists", so the old patch would have read and rewritten core.mjs.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('' as never);
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    await adapter.setup('remote', exposed);

    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it('rebuilds, writes output files and returns their paths', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    const result = await adapter.build('remote');

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      '/out/main.js',
      new TextEncoder().encode('code')
    );
    expect(result).toEqual([{ fileName: '/out/main.js' }]);
  });

  // core#193: without `entry`, core matched `chunk-<hash>.js` to an exposed `./chunk`.
  it('sets entry from the metafile on the outputs built from an entry point', async () => {
    const entryPoints = [{ fileName: 'src/chunk.ts', outName: 'chunk.js' }];
    vi.mocked(normalizeContextOptions).mockReturnValue(normalizedWith({ entryPoints }) as never);
    const metafile = { inputs: {}, outputs: {} };
    const ctx = makeCtx();
    ctx.rebuild.mockResolvedValue({
      outputFiles: [
        { path: '/ws/dist/chunk-AAAA.js', contents: new Uint8Array() },
        { path: '/ws/dist/chunk-BBBB.js', contents: new Uint8Array() },
      ],
      metafile,
    });
    vi.mocked(createAngularEsbuildContext).mockResolvedValue({
      ctx,
      pluginDisposed: Promise.resolve(),
    } as never);
    vi.mocked(entriesByOutputName).mockReturnValue(new Map([['chunk-BBBB.js', 'chunk.js']]));
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    const result = await adapter.build('remote');

    expect(entriesByOutputName).toHaveBeenCalledWith(metafile, entryPoints, '/ws');
    expect(result).toEqual([
      { fileName: '/out/chunk-AAAA.js' },
      { fileName: '/out/chunk-BBBB.js', entry: 'chunk.js' },
    ]);
  });

  // #181: writing outFile.text decoded binary assets as UTF-8, replacing invalid bytes with U+FFFD.
  it('writes binary outputs byte for byte', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
    const ctx = makeCtx();
    ctx.rebuild.mockResolvedValue({
      outputFiles: [
        {
          path: '/tmp/build/logo.png',
          contents: png,
          get text() {
            return new TextDecoder().decode(png);
          },
        },
      ],
    });
    vi.mocked(createAngularEsbuildContext).mockResolvedValue({
      ctx,
      pluginDisposed: Promise.resolve(),
    } as never);
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    await adapter.build('remote');

    expect(fs.writeFileSync).toHaveBeenCalledWith('/out/logo.png', png);
  });

  // #195: @angular/build 22.2.5 also bundles an empty external stylesheet, so a component with
  // inline styles and an empty styleUrl emits two `app.component.css.map` outputs. Core rejects
  // two results for one name once `entry` is set.
  it('reports a path written twice once, with the last contents on disk', async () => {
    const ctx = makeCtx();
    const inlineMap = new TextEncoder().encode('{"sources":["inline"]}');
    const emptyMap = new TextEncoder().encode('{"sources":[]}');
    ctx.rebuild.mockResolvedValue({
      outputFiles: [
        { path: '/ws/app.component.css.map', contents: inlineMap },
        { path: '/ws/app.component.css.map', contents: emptyMap },
        { path: '/ws/dist/main.js', contents: new Uint8Array() },
      ],
    });
    vi.mocked(createAngularEsbuildContext).mockResolvedValue({
      ctx,
      pluginDisposed: Promise.resolve(),
    } as never);
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    const result = await adapter.build('remote');

    expect(result).toEqual([
      { fileName: '/out/app.component.css.map' },
      { fileName: '/out/main.js' },
    ]);
    expect(vi.mocked(fs.writeFileSync).mock.calls.at(1)).toEqual([
      '/out/app.component.css.map',
      emptyMap,
    ]);
  });

  it('invalidates the bundler cache for modified files before rebuilding', async () => {
    const normalized = normalizedWith();
    vi.mocked(normalizeContextOptions).mockReturnValue(normalized as never);
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    await adapter.build('remote', { modifiedFiles: ['a.ts'] });

    expect(normalized.cache.bundlerCache.invalidate).toHaveBeenCalledWith(new Set(['a.ts']));
  });

  // Angular's compiler plugin overwrites the shared cache's referencedFiles after each context's
  // build, and core builds the exposed context last. A mapped lib's style outside the lib folder
  // (and outside every exposed import graph) then dropped out of the federation watch set.
  it('keeps the referenced files of every Angular context in the shared bundler cache', async () => {
    const bundlerCache: { referencedFiles?: readonly string[] } & Record<string, unknown> = {
      invalidate: vi.fn(),
      loadResultCache: {},
    };
    vi.mocked(normalizeContextOptions).mockReturnValue(
      normalizedWith({ cache: { bundlerCache, cachePath: '/c' } }) as never
    );
    const ctxReferencing = (files: string[]) => {
      const ctx = makeCtx();
      const rebuild = ctx.rebuild.getMockImplementation()!;
      ctx.rebuild.mockImplementation(async () => {
        bundlerCache.referencedFiles = files;
        return rebuild();
      });
      return { ctx: ctx as never, pluginDisposed: Promise.resolve() };
    };
    vi.mocked(createAngularEsbuildContext)
      .mockResolvedValueOnce(ctxReferencing(['/ws/libs/ui/card.ts', '/ws/styles/card.scss']))
      .mockResolvedValueOnce(ctxReferencing(['/ws/src/exposed.ts', '/ws/src/exposed.html']));
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('mapping-bundle', mapping);
    await adapter.setup('mapping-or-exposed', exposed);

    await adapter.build('mapping-bundle');
    await adapter.build('mapping-or-exposed');

    expect([...bundlerCache.referencedFiles!].sort()).toEqual([
      '/ws/libs/ui/card.ts',
      '/ws/src/exposed.html',
      '/ws/src/exposed.ts',
      '/ws/styles/card.scss',
    ]);

    // A disposed context's files leave the union.
    await adapter.dispose('mapping-or-exposed');
    await adapter.build('mapping-bundle');

    expect(bundlerCache.referencedFiles).toEqual(['/ws/libs/ui/card.ts', '/ws/styles/card.scss']);
  });

  it('throws AbortedError when the signal is already aborted', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    await expect(
      adapter.build('remote', { signal: { aborted: true } as AbortSignal })
    ).rejects.toBeInstanceOf(AbortedError);
  });

  it('disposes all cached contexts and stops esbuild on a full dispose', async () => {
    const ctx = makeCtx();
    vi.mocked(createAngularEsbuildContext).mockResolvedValue({
      ctx: ctx as never,
      pluginDisposed: Promise.resolve(),
    });
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('remote', exposed);

    await adapter.dispose();

    expect(ctx.dispose).toHaveBeenCalledTimes(1);
    expect(esbuild.stop).toHaveBeenCalledTimes(1);
    // cache is cleared, so a subsequent build fails again
    await expect(adapter.build('remote')).rejects.toThrow('No context found');
  });

  // #138: core builds each mapping bundle apart from the exposed modules, under names the
  // builder does not know, and a mappings-only host has no 'mapping-or-exposed' at all.
  it('disposes every mapping and exposed context without stopping esbuild', async () => {
    const mappingCtx = makeCtx();
    const exposedCtx = makeCtx();
    const sharedCtx = makeCtx();
    vi.mocked(createAngularEsbuildContext)
      .mockResolvedValueOnce({ ctx: mappingCtx as never, pluginDisposed: Promise.resolve() })
      .mockResolvedValueOnce({ ctx: exposedCtx as never, pluginDisposed: Promise.resolve() });
    vi.mocked(createNodeModulesEsbuildContext).mockResolvedValue({
      ctx: sharedCtx as never,
      pluginDisposed: Promise.resolve(),
    });

    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('mapping-bundle', mapping);
    await adapter.setup('mapping-or-exposed', exposed);
    await adapter.setup('browser-shared', shared);

    await adapter.disposeFederationContexts();

    expect(mappingCtx.dispose).toHaveBeenCalledTimes(1);
    expect(exposedCtx.dispose).toHaveBeenCalledTimes(1);
    expect(sharedCtx.dispose).not.toHaveBeenCalled();
    expect(esbuild.stop).not.toHaveBeenCalled();
    await expect(adapter.build('mapping-bundle')).rejects.toThrow('No context found');
    await expect(adapter.build('browser-shared')).resolves.toBeDefined();
  });

  it('waits for each compiler plugin to finish disposing', async () => {
    let releasePlugin!: () => void;
    const pluginDisposed = new Promise<void>(resolve => (releasePlugin = resolve));
    vi.mocked(createAngularEsbuildContext).mockResolvedValue({
      ctx: makeCtx() as never,
      pluginDisposed,
    });
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);
    await adapter.setup('mapping-bundle', mapping);

    let done = false;
    const disposing = adapter.disposeFederationContexts().then(() => (done = true));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(done).toBe(false);

    releasePlugin();
    await disposing;
    expect(done).toBe(true);
  });

  it('is a no-op when there are no mapping or exposed contexts', async () => {
    const adapter = await createAngularBuildAdapter(ngBuilderOptions, context);

    await expect(adapter.disposeFederationContexts()).resolves.toBeUndefined();
  });
});
