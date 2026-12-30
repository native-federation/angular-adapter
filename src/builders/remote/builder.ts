// Must stay the first import: it sets NG_BUILD_* before @angular/build snapshots them,
// and its detection must not see this file's own @angular/build imports.
import './setup-builder-env-variables.js';

import * as path from 'path';
import { mkdirSync } from 'fs';

import { deleteOutputDir, SourceFileCache } from '@angular/build/private';

import { type BuilderContext, type BuilderOutput, createBuilder } from '@angular-devkit/architect';

import { stop as stopEsbuild } from 'esbuild';
import { federationBuilder } from '@softarc/native-federation';
import {
  logger,
  setLogLevel,
  RebuildQueue,
  AbortedError,
  syncNfFileWatcher,
  sharedMappingDirs,
} from '@softarc/native-federation/internal';

import { createAngularBuildAdapter } from '../../tools/esbuild/angular-esbuild-adapter.js';
import { setConfigWorkspaceRoot } from '../../config/workspace-root.js';
import { withDiskCaseWorkspaceRoot } from '../../utils/disk-case.js';
import { checkForInvalidImports } from '../../utils/check-for-invalid-imports.js';
import { resolveCachePath, resolveCompilerCacheDir } from '../../utils/resolve-cache-path.js';
import { exitAfterRun } from '../../utils/exit-after-run.js';
import {
  federationRunOptions,
  linkedDirsToWatch,
  sharedSpecifiers,
  warnIgnoredProjectName,
} from '../../utils/federation-run.js';

import type { NfRemoteBuilderSchema, NfRemoteInternalOptions } from './schema.js';
import { resolveNgBuilderOptions } from './resolve-ng-options.js';
import { resolveBrowserOutputPath } from './output-path.js';
import { inferFederationConfigPath } from '../../utils/infer-config-path.js';
import { createDebouncedChangeWatcher } from './change-watcher.js';
import {
  copyAllAssets,
  copyChangedAssets,
  getAssetWatchDirs,
  normalizeRemoteAssetEntries,
} from './assets.js';

/** @experimental */
export async function* runRemoteBuilder(
  nfBuilderOptions: NfRemoteBuilderSchema & NfRemoteInternalOptions,
  builderContext: BuilderContext
): AsyncIterable<BuilderOutput> {
  // One root for the whole invocation — see withDiskCaseWorkspaceRoot.
  const context = withDiskCaseWorkspaceRoot(builderContext);

  const federationTsConfig = nfBuilderOptions.tsConfig;
  const browserOutputPath = resolveBrowserOutputPath(
    nfBuilderOptions.outputPath,
    context.target!.project
  );
  const absoluteBrowserOutput = path.resolve(context.workspaceRoot, browserOutputPath);

  const { ngBuilderOptions, projectRoot, projectSourceRoot } = await resolveNgBuilderOptions(
    nfBuilderOptions,
    context
  );

  // Unlike the regular build builder, remote never bundles a main.ts / polyfills. Entry points
  // come from the `exposes` map in federation.config.{mjs,js}; the schema option is only a
  // fallback for when there are none, so passing `undefined` when it is omitted keeps core
  // from treating an empty list as a deliberate one.
  const entryPoints: string[] | undefined = nfBuilderOptions.entryPoints?.length
    ? nfBuilderOptions.entryPoints
    : undefined;

  setLogLevel(nfBuilderOptions.verbose ? 'verbose' : 'info');

  const cacheRoot = resolveCachePath(context.workspaceRoot, nfBuilderOptions.cachePath);
  const compilerCacheDir = resolveCompilerCacheDir(cacheRoot, context.target!.project);

  let outputChanged = false;
  const markOutputChanged = (): void => {
    outputChanged = true;
  };

  const sourceFileCache = new SourceFileCache(compilerCacheDir);
  const adapter = await createAngularBuildAdapter(
    {
      ...ngBuilderOptions,
      plugins: nfBuilderOptions.plugins,
      // Required by the schema, so the tsconfig is always the builder's to manage.
      manageTsConfig: true,
      fallbackEntryPoints: entryPoints,
      sharedPackagesSourceMap: nfBuilderOptions.sharedPackagesSourceMap,
    },
    context,
    {
      sourceFileCache,
      tsConfig: federationTsConfig,
      cacheDir: compilerCacheDir,
    },
    markOutputChanged
  );

  const start = process.hrtime();
  setConfigWorkspaceRoot(context.workspaceRoot);
  const fb = await federationBuilder.init({
    options: federationRunOptions({
      workspaceRoot: context.workspaceRoot,
      outputPath: browserOutputPath,
      federationConfig: inferFederationConfigPath(
        federationTsConfig,
        context.workspaceRoot,
        nfBuilderOptions.federationConfigPath
      ),
      tsConfig: federationTsConfig,
      dev: !!nfBuilderOptions.dev,
      entryPoints,
      cacheRoot,
    }),
    adapter,
  });

  warnIgnoredProjectName(nfBuilderOptions.projectName, fb.config);

  // Mapped paths are checked by core's normalize, which sees the pruned/glob-expanded set and
  // skips paths that were never going to be published.
  checkForInvalidImports(sharedSpecifiers(fb.config), 'shared');

  logger.measure(start, 'To load the federation config.');

  // Realpath'd dirs of npm-linked shared packages (`[]` if none, making the
  // syncNfFileWatcher calls below a no-op) so the linked lib's real source is watched.
  const linkedDirs = linkedDirsToWatch(
    fb.config,
    nfBuilderOptions.watch,
    nfBuilderOptions.watchLinkedDeps === true
  );

  const assetEntries = normalizeRemoteAssetEntries(
    nfBuilderOptions.assets,
    context.workspaceRoot,
    projectRoot,
    projectSourceRoot
  );

  // Before the watcher exists: nothing would close it if this throws.
  await deleteOutputDir(context.workspaceRoot, absoluteBrowserOutput);
  mkdirSync(absoluteBrowserOutput, { recursive: true });

  const changeWatcher = nfBuilderOptions.watch
    ? createDebouncedChangeWatcher(nfBuilderOptions.rebuildDelay, [
        absoluteBrowserOutput,
        cacheRoot,
      ])
    : undefined;

  if (changeWatcher) {
    // sharedMappingDirs is derived from config, not from a build's inputs, so it
    // also covers files added to a shared lib since the last build — which a
    // compiled-inputs watch set structurally cannot.
    changeWatcher.watcher.addPaths([
      path.dirname(path.resolve(context.workspaceRoot, federationTsConfig)),
      ...sharedMappingDirs(fb.config),
    ]);
    for (const assetDir of getAssetWatchDirs(assetEntries, context.workspaceRoot)) {
      changeWatcher.watcher.addPaths(assetDir);
    }
  }

  // What the mapping and exposed bundles' latest builds read.
  const syncFederationWatcher = (): void => {
    if (!changeWatcher) return;
    const files = fb.inputs.filter(file => !file.includes('node_modules'));
    syncNfFileWatcher(changeWatcher.watcher, files, linkedDirs);
  };

  const rebuildQueue = new RebuildQueue();

  try {
    try {
      await fb.build({ watcher: changeWatcher?.watcher });
    } catch (e) {
      logger.error((e as Error)?.message ?? 'Building the artifacts failed');
      yield { success: false };
      return;
    }

    const copiedAssets = await copyAllAssets(
      assetEntries,
      absoluteBrowserOutput,
      context.workspaceRoot
    );
    outputChanged = false;
    syncFederationWatcher();

    yield { success: true };

    if (!changeWatcher) return;

    const runFederationRebuild = async (
      signal: AbortSignal
    ): Promise<{ success: boolean; cancelled?: boolean }> => {
      try {
        if (signal?.aborted) {
          throw new AbortedError('Build canceled before starting');
        }

        // Snapshot but don't clear: if the build is aborted or fails the paths stay
        // in pendingPaths and are retried on the next cycle. The build builder keeps
        // them in a separate set instead, as its watch loop reads its buffer as
        // "changed since the last rebuild" (#222).
        const changedFiles = [...changeWatcher.pendingPaths];

        // Not left to the adapter's `build`: core builds in full after a failure, without the list.
        sourceFileCache.invalidate(new Set(changedFiles));
        await fb.build({ modifiedFiles: changedFiles, signal, watcher: changeWatcher.watcher });

        await copyChangedAssets(
          assetEntries,
          absoluteBrowserOutput,
          context.workspaceRoot,
          changedFiles,
          copiedAssets,
          markOutputChanged
        );

        syncFederationWatcher();

        if (signal?.aborted) {
          throw new AbortedError('[remote-builder] After federation build.');
        }

        // After the abort check: a re-save during the build aborted it, so its path stays (#239).
        for (const p of changedFiles) changeWatcher.pendingPaths.delete(p);

        logger.info(outputChanged ? 'Done!' : 'No changes.');
        outputChanged = false;

        return { success: true };
      } catch (error) {
        if (error instanceof AbortedError) {
          logger.verbose('Rebuild was canceled. Cancellation point: ' + error?.message);
          return { success: false, cancelled: true };
        }
        logger.error(`Federation rebuild failed! ${(error as Error)?.message ?? error}`);
        if (nfBuilderOptions.verbose) console.error(error);
        return { success: false };
      }
    };

    while (true) {
      await changeWatcher.waitForChange();
      changeWatcher.resetChangePromise();

      // Every wake should bring a path (#239); skip rather than rewrite unchanged output if not.
      if (changeWatcher.pendingPaths.size === 0) continue;

      // A newer change aborts the running rebuild; the next one includes its paths.
      const interruptPromise = changeWatcher.waitForChange();

      const trackResult = await rebuildQueue.track(runFederationRebuild, interruptPromise);

      // An interrupted rebuild leaves its paths in pendingPaths, and the next iteration takes them.
      if (trackResult.type === 'completed' && !trackResult.result.cancelled) {
        yield { success: trackResult.result.success };
      }
    }
  } finally {
    changeWatcher?.dispose();
    rebuildQueue.dispose();
    await fb.close();
    await stopEsbuild();
    await changeWatcher?.watcher.close();
  }
}

function runRemoteBuilderAndExit(
  nfBuilderOptions: NfRemoteBuilderSchema & NfRemoteInternalOptions,
  context: BuilderContext
): AsyncIterable<BuilderOutput> {
  return exitAfterRun(runRemoteBuilder(nfBuilderOptions, context));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default createBuilder(runRemoteBuilderAndExit) as any;
