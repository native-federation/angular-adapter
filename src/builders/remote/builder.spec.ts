import type { BuilderContext, BuilderOutput } from '@angular-devkit/architect';
import { createRequire } from 'node:module';
import * as path from 'path';
import { deleteOutputDir } from '@angular/build/private';
import { AbortedError, logger } from '@softarc/native-federation/internal';
import type { MockInstance } from 'vitest';

import { copyAllAssets, copyChangedAssets } from './assets.js';
import runRemoteBuilderAndExit, { runRemoteBuilder } from './builder.js';
import type * as ChangeWatcherModule from './change-watcher.js';
import type { NfRemoteBuilderSchema } from './schema.js';

// The real change watcher runs, so the specs cover how its debounce and the watch loop
// fit together (#239). Only core's file watcher is faked: `save` is its onChange, and
// `fireDebounce` fires the watcher's debounce timer (the only faked timer).
const fakeNfWatcher = vi.hoisted(() => ({
  onChange: (_path: string): void => {},
  changeWatcher: undefined as ChangeWatcherModule.DebouncedChangeWatcher | undefined,
  close: vi.fn(async () => {}),
}));
const save = (p: string) => fakeNfWatcher.onChange(p);
const fireDebounce = () => vi.runOnlyPendingTimers();
const tick = () => new Promise(r => setImmediate(r));

vi.mock('./setup-builder-env-variables.js', () => ({}));
// createBuilder returns its handler, so the default export is runRemoteBuilderAndExit itself.
vi.mock('@angular-devkit/architect', async importOriginal => ({
  ...(await importOriginal<object>()),
  createBuilder: (handler: unknown) => handler,
}));
vi.mock('fs', async importOriginal => ({
  ...(await importOriginal<object>()),
  mkdirSync: () => undefined,
}));
const sourceFileCacheDirs = vi.hoisted(() => [] as string[]);
const invalidate = vi.hoisted(() => vi.fn());
vi.mock('@angular/build/private', () => ({
  deleteOutputDir: vi.fn(async () => {}),
  SourceFileCache: class {
    constructor(persistentCachePath: string) {
      sourceFileCacheDirs.push(persistentCachePath);
    }
    invalidate = invalidate;
  },
}));
const federationOptions = vi.hoisted(() => [] as unknown[]);
type BuildOptions = { modifiedFiles?: string[]; signal?: AbortSignal };
const fb = vi.hoisted(() => ({
  config: { name: 'remote', shared: {} },
  inputs: [],
  build: vi.fn(async (_opts?: BuildOptions) => {}),
  close: vi.fn(async () => {}),
}));
vi.mock('@softarc/native-federation', () => ({
  federationBuilder: {
    init: async ({ options }: { options: unknown }) => {
      federationOptions.push(options);
      return fb;
    },
  },
}));
vi.mock('@softarc/native-federation/internal', async importOriginal => ({
  ...(await importOriginal<object>()),
  logger: { info: vi.fn(), warn() {}, verbose() {}, error: vi.fn(), measure() {} },
  setLogLevel: () => {},
  syncNfFileWatcher: () => {},
  linkedSharedDirs: () => [],
  sharedMappingDirs: () => [],
  createNfWatcher: (options: { onChange: (p: string) => void }) => {
    fakeNfWatcher.onChange = options.onChange;
    return { addPaths: () => {}, close: fakeNfWatcher.close };
  },
}));
vi.mock('./change-watcher.js', async importOriginal => {
  const actual = await importOriginal<typeof ChangeWatcherModule>();
  return {
    createDebouncedChangeWatcher: (
      ...args: Parameters<typeof actual.createDebouncedChangeWatcher>
    ) => {
      const changeWatcher = actual.createDebouncedChangeWatcher(...args);
      vi.spyOn(changeWatcher, 'dispose');
      return (fakeNfWatcher.changeWatcher = changeWatcher);
    },
  };
});
// Core has the adapter build a bundle through this.
const hooks = vi.hoisted(() => ({ built: () => {} }));
const adapterOptions = vi.hoisted(() => [] as unknown[]);
vi.mock('../../tools/esbuild/angular-esbuild-adapter.js', () => ({
  createAngularBuildAdapter: async (...args: unknown[]) => {
    hooks.built = (args[3] as (() => void) | undefined) ?? (() => {});
    adapterOptions.push(args[0]);
    return {};
  },
}));
vi.mock('../../utils/disk-case.js', () => ({ withDiskCaseWorkspaceRoot: (c: unknown) => c }));
vi.mock('../../utils/check-for-invalid-imports.js', () => ({ checkForInvalidImports: () => {} }));
vi.mock('../../utils/resolve-cache-path.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  resolveCachePath: () => '/cache',
}));
vi.mock('./resolve-ng-options.js', () => ({
  resolveNgBuilderOptions: async () => ({
    ngBuilderOptions: {},
    projectRoot: '',
    projectSourceRoot: '',
  }),
}));
vi.mock('./output-path.js', () => ({ resolveBrowserOutputPath: () => 'dist/remote' }));
vi.mock('../../utils/infer-config-path.js', () => ({
  inferFederationConfigPath: (_tsConfig: string, _root: string, configPath?: string) => configPath,
}));
vi.mock('./assets.js', () => ({
  copyAllAssets: vi.fn(async () => new Map()),
  copyChangedAssets: vi.fn(async () => {}),
  getAssetWatchDirs: () => [],
  normalizeRemoteAssetEntries: () => [],
}));

// The first fb.build() of a run is its full build; only a rebuild passes modifiedFiles.
const rebuild = vi.fn(async (_opts: BuildOptions) => {});
const rebuiltPaths = () => rebuild.mock.calls.map(([opts]) => opts.modifiedFiles);

// Polls on real immediates: vi.waitFor would advance the fake clock and fire debounces itself.
const untilRebuilds = async (n: number) => {
  for (let i = 0; i < 100 && rebuild.mock.calls.length < n; i++) await tick();
  expect(rebuild).toHaveBeenCalledTimes(n);
};

function startWatch(): AsyncIterator<BuilderOutput> {
  const context = { workspaceRoot: '/ws', target: { project: 'remote' } } as BuilderContext;
  const options = { tsConfig: 'tsconfig.federation.json', watch: true, rebuildDelay: 10 };
  return runRemoteBuilder(options as NfRemoteBuilderSchema, context)[Symbol.asyncIterator]();
}

describe('runRemoteBuilder adapter options', () => {
  // #238: nothing type-checks the pass-through, and the adapter reads it from these options.
  it('passes sharedPackagesSourceMap to the build adapter', async () => {
    adapterOptions.length = 0;
    const context = { workspaceRoot: '/ws', target: { project: 'remote' } } as BuilderContext;
    const options = {
      tsConfig: 'tsconfig.federation.json',
      watch: false,
      sharedPackagesSourceMap: false,
    };
    const builder = runRemoteBuilder(options as NfRemoteBuilderSchema, context)[
      Symbol.asyncIterator
    ]();
    await builder.next();
    await builder.return?.();

    expect(adapterOptions).toEqual([expect.objectContaining({ sharedPackagesSourceMap: false })]);
  });
});

describe('runRemoteBuilder federation options', () => {
  it('looks up the config at federationConfigPath', async () => {
    federationOptions.length = 0;
    const context = { workspaceRoot: '/ws', target: { project: 'remote' } } as BuilderContext;
    const options = { tsConfig: 'tsconfig.federation.json', federationConfigPath: 'custom.mjs' };
    const builder = runRemoteBuilder(options as NfRemoteBuilderSchema, context)[
      Symbol.asyncIterator
    ]();
    await builder.next();
    await builder.return?.();

    expect(federationOptions).toEqual([
      expect.objectContaining({ federationConfig: 'custom.mjs' }),
    ]);
  });
});

describe('runRemoteBuilder watch loop', () => {
  beforeEach(() => {
    // The config has no clearMocks, so a call count would carry over from the previous case.
    vi.clearAllMocks();
    rebuild.mockReset();
    fb.build.mockImplementation(async opts => {
      if (opts?.modifiedFiles) await rebuild(opts);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // #239, first path: A is saved again while its rebuild runs, and that rebuild
  // finishes before the second save's debounce fires. The second save must still
  // drive a rebuild, as the compiler may have read A before it.
  it('rebuilds a path saved again during its rebuild', async () => {
    const builder = startWatch();
    await builder.next();

    rebuild.mockImplementationOnce(async () => {
      save('/ws/a.html');
    });
    save('/ws/a.html');
    fireDebounce();
    await builder.next();

    fireDebounce();
    void builder.next();

    await untilRebuilds(2);
    expect(rebuiltPaths()).toEqual([['/ws/a.html'], ['/ws/a.html']]);
    await builder.return?.();
  });

  // #239, second path: the second save interrupts the rebuild after fb.build
  // returned, so the cancelled run reaches the abort check having taken A.
  it('rebuilds a path whose re-save interrupted the rebuild after bundling', async () => {
    const builder = startWatch();
    await builder.next();

    rebuild.mockImplementationOnce(async () => {
      save('/ws/a.html');
      fireDebounce();
      await tick();
    });
    save('/ws/a.html');
    fireDebounce();
    void builder.next();

    await untilRebuilds(2);
    expect(rebuiltPaths()).toEqual([['/ws/a.html'], ['/ws/a.html']]);
    await builder.return?.();
  });

  it('keeps the paths of a rebuild aborted mid-bundle for the next one', async () => {
    const builder = startWatch();
    await builder.next();

    rebuild.mockImplementationOnce(async () => {
      save('/ws/b.ts');
      fireDebounce();
      await tick();
      throw new AbortedError('aborted');
    });
    save('/ws/a.ts');
    fireDebounce();
    await builder.next();

    expect(rebuiltPaths()).toEqual([['/ws/a.ts'], ['/ws/a.ts', '/ws/b.ts']]);
    expect(fakeNfWatcher.changeWatcher?.pendingPaths.size).toBe(0);
    await builder.return?.();
  });

  // B is saved in the abort tail of an interrupted rebuild, so the next rebuild starts
  // before B's debounce fires, and that debounce interrupts it. The loop must still retry
  // A, C and B. A first fix for #239 stranded them here: it emptied pendingPaths at the
  // snapshot while the watcher added B before its debounce fired, so B's wake found
  // nothing to rebuild and all three waited for an unrelated save.
  it('keeps every path when a save from an abort tail interrupts the next rebuild', async () => {
    const builder = startWatch();
    await builder.next();

    rebuild.mockImplementationOnce(async ({ signal }) => {
      save('/ws/c.ts');
      fireDebounce();
      await tick();
      save('/ws/b.ts');
      if (signal!.aborted) throw new AbortedError('first');
    });
    rebuild.mockImplementationOnce(async ({ signal }) => {
      fireDebounce();
      await tick();
      if (signal!.aborted) throw new AbortedError('second');
    });
    save('/ws/a.ts');
    fireDebounce();
    void builder.next();

    await untilRebuilds(3);
    expect(rebuiltPaths()[2]).toEqual(['/ws/a.ts', '/ws/c.ts', '/ws/b.ts']);
    await builder.return?.();
  });

  it('logs why a rebuild failed and keeps its paths for the next one', async () => {
    const builder = startWatch();
    await builder.next();

    vi.mocked(copyChangedAssets).mockRejectedValueOnce(new Error('EACCES: permission denied'));
    save('/ws/a.svg');
    fireDebounce();
    expect((await builder.next()).value).toEqual({ success: false });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('EACCES: permission denied')
    );

    save('/ws/b.ts');
    fireDebounce();
    expect((await builder.next()).value).toEqual({ success: true });
    expect(rebuiltPaths()).toEqual([['/ws/a.svg'], ['/ws/a.svg', '/ws/b.ts']]);
    await builder.return?.();
  });

  it('hands every rebuild the assets copied so far', async () => {
    const copied = new Map([['a.svg', '/ws/a.svg']]);
    vi.mocked(copyAllAssets).mockResolvedValueOnce(copied);
    const builder = startWatch();
    await builder.next();

    save('/ws/a.svg');
    fireDebounce();
    await builder.next();

    const [, output, workspaceRoot, changedFiles, passed] =
      vi.mocked(copyChangedAssets).mock.calls[0]!;
    expect([output, workspaceRoot, changedFiles]).toEqual([
      path.resolve('/ws/dist/remote'),
      '/ws',
      ['/ws/a.svg'],
    ]);
    expect(passed).toBe(copied);
    await builder.return?.();
  });

  // Core builds in full after a failure and then passes the adapter no list to invalidate.
  it('invalidates the compiler cache itself before each rebuild', async () => {
    const builder = startWatch();
    await builder.next();

    save('/ws/a.ts');
    fireDebounce();
    await builder.next();

    expect(invalidate).toHaveBeenCalledExactlyOnceWith(new Set(['/ws/a.ts']));
    expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      rebuild.mock.invocationCallOrder[0]!
    );
    await builder.return?.();
  });

  // #224: tools parse this line to reload the page.
  describe('what it says after a rebuild', () => {
    const said = () => vi.mocked(logger.info).mock.calls.map(([message]) => message);

    async function startAndSave(...rebuilds: (() => void)[]): Promise<BuilderOutput[]> {
      const builder = startWatch();
      const outputs = [(await builder.next()).value];
      vi.mocked(logger.info).mockClear();
      for (const prepare of rebuilds) {
        prepare();
        save('/ws/a.ts');
        fireDebounce();
        outputs.push((await builder.next()).value);
      }
      await builder.return?.();
      return outputs;
    }

    it('"No changes." when nothing was built or copied, still with a result', async () => {
      expect(await startAndSave(() => {})).toEqual([{ success: true }, { success: true }]);
      expect(said()).toEqual(['No changes.']);
    });

    it('"Done!" once for a rebuilt bundle', async () => {
      await startAndSave(
        () => void rebuild.mockImplementationOnce(async () => hooks.built()),
        () => {}
      );
      expect(said()).toEqual(['Done!', 'No changes.']);
    });

    it('"Done!" after a copy that failed halfway', async () => {
      const failsHalfway: typeof copyChangedAssets = async (...args) => {
        args[5]?.();
        throw new Error('EACCES');
      };
      await startAndSave(
        () => void vi.mocked(copyChangedAssets).mockImplementationOnce(failsHalfway),
        () => {}
      );
      expect(said()).toEqual(['Done!']);
    });
  });

  it('does not rebuild for its own output and cache writes', async () => {
    const builder = startWatch();
    await builder.next();

    save('/ws/dist/remote/remoteEntry.json');
    save('/cache/remote/meta.json');
    save('/ws/a.ts');
    fireDebounce();
    await builder.next();

    expect(rebuiltPaths()).toEqual([['/ws/a.ts']]);
    await builder.return?.();
  });
});

// Its own describe, so it doesn't inherit the watch loop's fake timers.
describe('runRemoteBuilder compiler cache', () => {
  // #223: keyed by the Angular project, not the federation projectName, so parallel builds
  // of different projects never share a .tsbuildinfo or LMDB.
  it('gives the project its own compiler cache folder', async () => {
    // The watch cases construct a SourceFileCache too.
    sourceFileCacheDirs.length = 0;
    const context = { workspaceRoot: '/ws', target: { project: 'remote' } } as BuilderContext;
    const options = { tsConfig: 'tsconfig.federation.json', watch: false, projectName: 'other' };
    const builder = runRemoteBuilder(
      options as NfRemoteBuilderSchema,
      context
    )[Symbol.asyncIterator]();
    await builder.next();
    await builder.return?.();

    const { version } = createRequire(import.meta.url)('@angular/build/package.json') as {
      version: string;
    };
    expect(sourceFileCacheDirs).toEqual([path.join('/cache', 'ng-cache', version, 'remote')]);
  });
});

describe('runRemoteBuilder failure paths', () => {
  const context = { workspaceRoot: '/ws', target: { project: 'remote' } } as BuilderContext;
  const options = { tsConfig: 'tsconfig.federation.json', watch: false } as NfRemoteBuilderSchema;
  let exit: MockInstance<typeof process.exit>;

  async function runOnce(run: AsyncIterable<BuilderOutput>): Promise<BuilderOutput[]> {
    const outputs: BuilderOutput[] = [];
    for await (const output of run) outputs.push(output);
    return outputs;
  }

  const failFederationBuild = () =>
    fb.build.mockRejectedValueOnce(
      new Error('Could not resolve ./missing.ts')
    );

  beforeEach(() => {
    fb.close.mockClear();
    fakeNfWatcher.close.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    exit.mockRestore();
    vi.useRealTimers();
  });

  // runRemoteBuilder is exported through ./internal, so it leaves the process to its caller (#237).
  it('reports the failure as a result, after cleaning up', async () => {
    failFederationBuild();

    expect(await runOnce(runRemoteBuilder(options, context))).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(fb.close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
  });

  it('ends a watch run and closes its watcher', async () => {
    failFederationBuild();
    const watchOptions = { ...options, watch: true, rebuildDelay: 10 };

    expect(await runOnce(runRemoteBuilder(watchOptions, context))).toEqual([{ success: false }]);

    expect(fakeNfWatcher.changeWatcher?.dispose).toHaveBeenCalledOnce();
    expect(fakeNfWatcher.close).toHaveBeenCalledOnce();
    expect(fb.close).toHaveBeenCalledOnce();
  });

  it('cleans up when copying the assets throws', async () => {
    vi.mocked(copyAllAssets).mockRejectedValueOnce(new Error('EACCES: permission denied'));
    const watchOptions = { ...options, watch: true, rebuildDelay: 10 };

    await expect(runOnce(runRemoteBuilder(watchOptions, context))).rejects.toThrow('EACCES');

    expect(fakeNfWatcher.changeWatcher?.dispose).toHaveBeenCalledOnce();
    expect(fakeNfWatcher.close).toHaveBeenCalledOnce();
    expect(fb.close).toHaveBeenCalledOnce();
  });

  // This runs before the try/finally, so a watcher created earlier would stay open.
  it('creates no watcher when the output folder cannot be deleted', async () => {
    fakeNfWatcher.changeWatcher = undefined;
    vi.mocked(deleteOutputDir).mockRejectedValueOnce(new Error('EBUSY: resource busy'));
    const watchOptions = { ...options, watch: true, rebuildDelay: 10 };

    await expect(runOnce(runRemoteBuilder(watchOptions, context))).rejects.toThrow('EBUSY');

    expect(fakeNfWatcher.changeWatcher).toBeUndefined();
  });

  // Guards the wiring: createBuilder(runRemoteBuilder) would pass every other spec.
  it('exits 1 from the CLI entry once the run has ended', async () => {
    failFederationBuild();

    expect(await runOnce(runRemoteBuilderAndExit(options, context))).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
