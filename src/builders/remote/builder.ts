// Must stay the first import: it sets NG_BUILD_* before @angular/build snapshots them,
// and its detection must not see this file's own @angular/build imports.
import './setup-builder-env-variables.js';

import * as path from 'path';
import { mkdirSync } from 'fs';

import { deleteOutputDir, SourceFileCache } from '@angular/build/private';

import { type BuilderContext, type BuilderOutput, createBuilder } from '@angular-devkit/architect';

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
import {
  federationRunOptions,
  linkedDirsToWatch,
  sharedSpecifiers,
  warnIgnoredProjectName,
} from '../../utils/federation-run.js';

import type { NfRemoteBuilderSchema, NfRemoteInternalOptions } from './schema.js';
import { resolveNgBuilderOptions } from './resolve-ng-options.js';
import { resolveBrowserOutputPath } from './output-path.js';
import { inferFederationConfigPath } from './infer-config-path.js';
import { createDebouncedChangeWatcher } from './change-watcher.js';
import {
  copyAllAssets,
  copyChangedAssets,
  getAssetWatchDirs,
  normalizeRemoteAssetEntries,
} from './assets.js';

/**
 * THIS BUILDER IS EXPERIMENTAL AND MIGHT CHANGE OVER TIME
 *
 * @param nfBuilderOptions
 * @param context
 */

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

  const adapter = await createAngularBuildAdapter(
    {
      ...ngBuilderOptions,
      plugins: nfBuilderOptions.plugins,
      // Required by the schema, so the tsconfig is always the builder's to manage.
      manageTsConfig: true,
      fallbackEntryPoints: entryPoints,
    },
    context,
    {
      sourceFileCache: new SourceFileCache(compilerCacheDir),
      tsConfig: federationTsConfig,
      cacheDir: compilerCacheDir,
    }
  );

  setConfigWorkspaceRoot(context.workspaceRoot);
  const fb = await federationBuilder.init({
    options: federationRunOptions({
      workspaceRoot: context.workspaceRoot,
      outputPath: browserOutputPath,
      federationConfig: inferFederationConfigPath(federationTsConfig, context.workspaceRoot),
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

  const start = process.hrtime();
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

  const changeWatcher = nfBuilderOptions.watch
    ? createDebouncedChangeWatcher(nfBuilderOptions.rebuildDelay)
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

  await deleteOutputDir(context.workspaceRoot, absoluteBrowserOutput);
  mkdirSync(absoluteBrowserOutput, { recursive: true });

  try {
    await fb.build();
  } catch (e) {
    logger.error((e as Error)?.message ?? 'Building the artifacts failed');
    process.exit(1);
  }

  await copyAllAssets(assetEntries, absoluteBrowserOutput, context.workspaceRoot);

  // What the mapping and exposed bundles' latest builds read.
  const syncFederationWatcher = (): void => {
    if (!changeWatcher) return;
    const files = fb.inputs.filter(file => !file.includes('node_modules'));
    syncNfFileWatcher(changeWatcher.watcher, files, linkedDirs);
  };

  syncFederationWatcher();

  const rebuildQueue = new RebuildQueue();

  try {
    yield { success: true };

    while (nfBuilderOptions.watch && changeWatcher) {
      await changeWatcher.waitForChange();
      changeWatcher.resetChangePromise();

      // fs.watch fires multiple events per save (write+rename, plus overlapping
      // directory and per-file watchers). Redundant events arriving during a
      // rebuild resolve the next promise, so without this guard the loop runs a
      // second phantom build with an empty snapshot once the first one finishes.
      if (changeWatcher.pendingPaths.size === 0) continue;

      // The freshly-reset change promise doubles as the interrupt signal: if a
      // newer (debounced) change lands while this rebuild is in flight, abort it
      // and loop to fold the new paths in — mirroring how the `build` builder
      // passes Angular's next output as the interrupt to RebuildQueue.track.
      // Without this, RebuildQueue's AbortSignal is never triggered and a stale
      // rebuild must finish before a fresh save is picked up.
      const interruptPromise = changeWatcher.waitForChange();

      const trackResult = await rebuildQueue.track(async (signal: AbortSignal) => {
        try {
          if (signal?.aborted) {
            throw new AbortedError('Build canceled before starting');
          }

          // Snapshot but don't clear: if the build is aborted or fails the paths stay
          // in pendingPaths and are retried on the next cycle. The build builder keeps
          // them in a separate set instead, as its watch loop reads its buffer as
          // "changed since the last rebuild" (#222).
          const changedFiles = [...changeWatcher.pendingPaths];

          await fb.build({ modifiedFiles: changedFiles, signal });

          await copyChangedAssets(
            assetEntries,
            absoluteBrowserOutput,
            context.workspaceRoot,
            changedFiles
          );

          // Clear only what we consumed. Any paths pushed during the build
          // remain in pendingPaths and will drive the next iteration.
          for (const p of changedFiles) changeWatcher.pendingPaths.delete(p);

          syncFederationWatcher();

          if (signal?.aborted) {
            throw new AbortedError('[remote-builder] After federation build.');
          }

          logger.info('Done!');

          return { success: true };
        } catch (error) {
          if (error instanceof AbortedError) {
            logger.verbose('Rebuild was canceled. Cancellation point: ' + error?.message);
            return { success: false, cancelled: true };
          }
          logger.error('Federation rebuild failed!');
          if (nfBuilderOptions.verbose) console.error(error);
          return { success: false };
        }
      }, interruptPromise);

      // Mirrors the build builder's trackResult handling, minus the iterator pump:
      // there the 'interrupted' branch feeds Angular's next output back into the
      // loop, whereas here the new change has already resolved the current change
      // promise, so the next loop iteration picks it up immediately. The aborted
      // build left its paths in pendingPaths, so nothing is lost.
      if (trackResult.type === 'completed' && !trackResult.result.cancelled) {
        yield { success: trackResult.result.success };
      }
    }
  } finally {
    changeWatcher?.dispose();
    rebuildQueue.dispose();
    await adapter.dispose();
    await changeWatcher?.watcher.close();
  }
}

// Angular's Sass compiler process keeps Node alive after a one-shot build; only Angular's own
// builders can shut it down (shutdownSassWorkerPool isn't in @angular/build/private), so the CLI
// entry exits like the build builder. Kept out of runRemoteBuilder, which ./internal exports.
async function* runRemoteBuilderAndExit(
  nfBuilderOptions: NfRemoteBuilderSchema & NfRemoteInternalOptions,
  context: BuilderContext
): AsyncIterable<BuilderOutput> {
  let success = false;
  let ended = false;
  try {
    for await (const output of runRemoteBuilder(nfBuilderOptions, context)) {
      success = output.success;
      yield output;
    }
    ended = true;
  } catch (error) {
    success = false;
    ended = true;
    throw error;
  } finally {
    // A caller that stops the run early (watch mode) keeps its process.
    if (ended) setTimeout(() => process.exit(success ? 0 : 1), 500).unref();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default createBuilder(runRemoteBuilderAndExit) as any;
