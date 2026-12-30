// Must stay the first import: it sets NG_BUILD_* before @angular/build snapshots them,
// and its detection must not see this file's own @angular/build imports.
import "./setup-builder-env-variables.js";

import * as fs from "fs";
import * as path from "path";

import {
  type ApplicationBuilderOptions,
  buildApplication,
} from "@angular/build";
import {
  normalizeDevServerOptions,
  serveWithVite,
  SourceFileCache,
} from "@angular/build/private";

import {
  type BuilderContext,
  type BuilderOutput,
  createBuilder,
  targetFromTargetString,
} from "@angular-devkit/architect";

import { type JsonObject } from "@angular-devkit/core";
import { federationBuilder } from "@softarc/native-federation";
import {
  AbortedError,
  createNfWatcher,
  logger,
  type NfFileWatcher,
  RebuildQueue,
  setLogLevel,
  sharedMappingDirs,
  syncNfFileWatcher,
} from "@softarc/native-federation/internal";
import { type PluginBuild, stop as stopEsbuild } from "esbuild";
import { devHostInstancesPlugin } from "../../plugin/dev-host-instances-plugin.js";
import { withDiskCaseWorkspaceRoot } from "./../../utils/disk-case.js";
import { checkForInvalidImports } from "./../../utils/check-for-invalid-imports.js";
import { watchpackWatch } from "./../../utils/watchpack-watch.js";
import { exitAfterRun } from "./../../utils/exit-after-run.js";
import {
  resolveCachePath,
  resolveCompilerCacheDir,
} from "./../../utils/resolve-cache-path.js";
import { keepUnsetConditions } from "../../utils/keep-unset-conditions.js";
import { inferFederationConfigPath } from "../../utils/infer-config-path.js";
import {
  federationRunOptions,
  linkedDirsToWatch,
  sharedSpecifiers,
  warnIgnoredProjectName,
  withoutPolyfillPackages,
} from "./../../utils/federation-run.js";
import { federationBuildNotifier } from "./federation-build-notifier.js";
import { createFederationFileMiddleware } from "./federation-file-middleware.js";
import {
  createFederationFreshness,
  createPendingRebuild,
  shouldRunWatcherRebuild,
  shouldWakeFederation,
} from "./watch-decisions.js";
import type { NfBuilderSchema, NfInternalOptions } from "./schema.js";
import { createAngularBuildAdapter } from "../../tools/esbuild/angular-esbuild-adapter.js";
import { setConfigWorkspaceRoot } from "../../config/workspace-root.js";
import { createSharedMappingsPlugin } from "../../tools/esbuild/shared-mappings-plugin.js";
import { createTrailingSlashPlugin } from "../../tools/esbuild/trailing-slash-plugin.js";
import {
  getI18nConfig,
  getSourceLocaleCode,
  getLocaleSubPath,
  translateFederationArtifacts,
  type TranslationOptions,
} from "./i18n.js";
import { updateScriptTags } from "./update-index-html.js";
import { createInternalAngularBuilder } from "./internal-angular-builder.js";

const originalWrite = process.stderr.write.bind(process.stderr);

process.stderr.write = function (
  chunk: string | Uint8Array,
  encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
  callback?: (err?: Error | null) => void,
): boolean {
  const str = typeof chunk === "string" ? chunk : chunk.toString();

  if (
    str.includes("vite:import-analysis") &&
    str.includes("es-module-shims.js")
  ) {
    return true;
  }

  if (typeof encodingOrCallback !== "string") {
    return originalWrite(chunk, encodingOrCallback);
  }

  return originalWrite(chunk, encodingOrCallback as BufferEncoding, callback);
};

export async function* runBuilder(
  nfBuilderOptions: NfBuilderSchema & NfInternalOptions,
  builderContext: BuilderContext,
): AsyncIterable<BuilderOutput> {
  // One root for the whole invocation, ours and Angular's alike — the two halves compare
  // each other's paths as plain strings (watch sets, cache keys).
  const context = keepUnsetConditions(withDiskCaseWorkspaceRoot(builderContext));

  let target = targetFromTargetString(nfBuilderOptions.target);

  let targetOptions = (await context.getTargetOptions(
    target,
  )) as unknown as JsonObject & ApplicationBuilderOptions;

  let builder = await context.getBuilderNameForTarget(target);

  if (builder === "@angular-devkit/build-angular:browser-esbuild") {
    logger.info(".: NATIVE FEDERATION - UPDATE NEEDED :.");
    logger.info("");
    logger.info("Since version 17.1, Native Federation uses Angular's");
    logger.info("Application-Builder and its Dev-Server.");
    logger.info("");
    logger.info("If you are sill on Angular 17.0.x, please update to");
    logger.info("Angular 17.1.x or downgrade to Native Federation 17.0.x.");
    logger.info("");
    logger.info("For working with Native Federation 17.1.x (recommented), ");
    logger.info("please update your project config, e.g. in angular.json");
    logger.info("");
    logger.info("This command performs the needed update for default configs:");
    logger.info("");
    logger.info("\tng g @angular-architects/native-federation:appbuilder");
    logger.info("");
    logger.info("You need to run it once per application to migrate");
    logger.info("Please find more information here: https://shorturl.at/gADJW");
    return;
  }

  /**
   * Explicitly defined as devServer or if the target contains "serve"
   */
  const runViteServer =
    typeof nfBuilderOptions.devServer !== "undefined"
      ? !!nfBuilderOptions.devServer
      : target.target.includes("serve");

  let ngBuilderOptions = (await context.validateOptions(
    runViteServer
      ? ({
          ...targetOptions,
          port: nfBuilderOptions.port || targetOptions["port"],
        } as JsonObject)
      : targetOptions,
    builder,
  )) as JsonObject & ApplicationBuilderOptions;

  let serverOptions = null;

  const watch =
    nfBuilderOptions.watch ?? ngBuilderOptions.watch ?? runViteServer;
  ngBuilderOptions.watch = watch;

  if (ngBuilderOptions["buildTarget"]) {
    serverOptions = await normalizeDevServerOptions(
      context,
      context.target!.project,
      ngBuilderOptions as unknown as Parameters<
        typeof normalizeDevServerOptions
      >[2],
    );

    target = targetFromTargetString(ngBuilderOptions["buildTarget"] as string);
    targetOptions = (await context.getTargetOptions(
      target,
    )) as unknown as JsonObject & ApplicationBuilderOptions;

    builder = await context.getBuilderNameForTarget(target);
    ngBuilderOptions = (await context.validateOptions(
      targetOptions,
      builder,
    )) as JsonObject & ApplicationBuilderOptions;
  }

  if (nfBuilderOptions.baseHref) {
    ngBuilderOptions.baseHref = nfBuilderOptions.baseHref;
  }

  if (nfBuilderOptions.outputPath) {
    ngBuilderOptions.outputPath = nfBuilderOptions.outputPath;
  }

  if (nfBuilderOptions.define) {
    ngBuilderOptions.define = {
      ...ngBuilderOptions.define,
      ...nfBuilderOptions.define,
    };
  }

  const declaresTsConfig =
    !!nfBuilderOptions.tsConfig && nfBuilderOptions.tsConfig.length > 0;

  const federationTsConfig = declaresTsConfig
    ? nfBuilderOptions.tsConfig!
    : ngBuilderOptions.tsConfig;

  const entryPoints: string[] =
    nfBuilderOptions.entryPoints && nfBuilderOptions.entryPoints.length > 0
      ? nfBuilderOptions.entryPoints
      : defaultEntryPoints(ngBuilderOptions, federationTsConfig);

  setLogLevel(ngBuilderOptions.verbose ? "verbose" : "info");

  const cacheRoot = resolveCachePath(
    context.workspaceRoot,
    nfBuilderOptions.cachePath,
  );
  const compilerCacheDir = resolveCompilerCacheDir(
    cacheRoot,
    context.target!.project,
  );

  // Whether the page is behind (#224). An aborted or failed rebuild leaves it set for the next one.
  let outputChanged = false;
  const markOutputChanged = (): void => {
    outputChanged = true;
  };

  const sourceFileCache = new SourceFileCache(compilerCacheDir);
  const adapter = await createAngularBuildAdapter(
    {
      ...ngBuilderOptions,
      plugins: nfBuilderOptions.plugins,
      instrumentForCoverage: nfBuilderOptions.instrumentForCoverage,
      manageTsConfig: declaresTsConfig,
      fallbackEntryPoints: entryPoints,
      sharedPackagesSourceMap: nfBuilderOptions.sharedPackagesSourceMap,
    },
    context,
    {
      sourceFileCache,
      tsConfig: federationTsConfig,
      cacheDir: compilerCacheDir,
    },
    markOutputChanged,
  );

  if (!ngBuilderOptions.outputPath) {
    ngBuilderOptions.outputPath = `dist/${context.target!.project}`;
  }

  const outputPath = ngBuilderOptions.outputPath;
  const outputOptions: Required<
    Exclude<ApplicationBuilderOptions["outputPath"], string>
  > = {
    browser: "browser",
    server: "server",
    media: "media",
    ...(typeof outputPath === "string" ? undefined : outputPath),
    base: typeof outputPath === "string" ? outputPath : outputPath.base,
  };

  const i18n = await getI18nConfig(context);

  const localeFilter = getLocaleFilter(ngBuilderOptions, runViteServer);
  const translationOptions: TranslationOptions = {
    missingTranslation: ngBuilderOptions.i18nMissingTranslation,
    duplicateTranslation: ngBuilderOptions.i18nDuplicateTranslation,
  };

  const sourceLocaleSegment = i18n
    ? getLocaleSubPath(i18n, getSourceLocaleCode(i18n))
    : "";

  const browserOutputPath = path.join(
    outputOptions.base,
    outputOptions.browser,
    ngBuilderOptions.localize ? sourceLocaleSegment : "",
  );

  const differentDevServerOutputPath =
    Array.isArray(localeFilter) && localeFilter.length === 1;
  const devServerOutputPath = !differentDevServerOutputPath
    ? browserOutputPath
    : path.join(
        outputOptions.base,
        outputOptions.browser,
        i18n ? getLocaleSubPath(i18n, localeFilter[0]!) : localeFilter[0]!,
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
        nfBuilderOptions.federationConfigPath,
      ),
      tsConfig: federationTsConfig,
      dev: !!nfBuilderOptions.dev,
      entryPoints,
      cacheRoot,
      buildNotificationsEndpoint: nfBuilderOptions.buildNotifications?.enable
        ? nfBuilderOptions.buildNotifications.endpoint
        : undefined,
    }),
    adapter,
  });

  warnIgnoredProjectName(nfBuilderOptions.projectName, fb.config);

  // Mapped paths are checked by core's normalize, which sees the pruned/glob-expanded set and
  // skips paths that were never going to be published.
  checkForInvalidImports(sharedSpecifiers(fb.config), "shared");

  const activateSsr = nfBuilderOptions.ssr && !nfBuilderOptions.dev;

  logger.measure(start, "To load the federation config.");

  const externals = withoutPolyfillPackages(
    fb.bareImports,
    ngBuilderOptions.polyfills,
  );

  // Realpath'd dirs of npm-linked shared packages (`[]` if none, making the
  // syncNfFileWatcher calls below a no-op) so the linked lib's real source is watched.
  const linkedDirs = linkedDirsToWatch(
    fb.config,
    watch,
    nfBuilderOptions.watchLinkedDeps === true,
  );

  const useExternalsPlugin = !activateSsr;

  const plugins = [
    {
      name: "externals",
      setup(build: PluginBuild) {
        if (useExternalsPlugin && build.initialOptions.platform !== "node") {
          build.initialOptions.external = externals;
          createTrailingSlashPlugin(externals).setup(build);
        }
      },
    },
    createSharedMappingsPlugin(() => fb.createMappingImportResolver()),
    // Inject custom esbuild plugins
    ...(Array.isArray(nfBuilderOptions.plugins)
      ? nfBuilderOptions.plugins
      : []),
  ];

  // SSR build fails when externals are provided via the plugin
  if (activateSsr) {
    ngBuilderOptions.externalDependencies = externals;
  }

  const isLocalDevelopment = runViteServer && nfBuilderOptions.dev;

  // Dev SSR: inject a bootstrap that inits federation and bridges the host's
  // singletons to remotes. The plugin self-gates on platform === 'node', so
  // it's a no-op for CSR dev servers. (Prod SSR registers the loader at launch
  // via the `node --import .../node-preload` preload — see src/node-preload.ts.)
  if (isLocalDevelopment) {
    // The bridge fetches the manifest over HTTP from the dev server's origin
    // (Vite never writes it to disk under `ng serve`).
    const devServerOrigin = getDevServerOrigin(serverOptions);

    // The injected bridge (a real, compiled module — see the plugin) reads these
    // at eval time. `process.env` is process-global, so it crosses the Vite SSR
    // realm boundary that `globalThis` would not, and mirrors how prod's
    // node-preload is configured.
    process.env["NF_DEV_SSR_BROWSER_PATH"] = path.resolve(
      context.workspaceRoot,
      browserOutputPath,
    );
    if (devServerOrigin) {
      process.env["NF_DEV_SSR_ORIGIN"] = devServerOrigin;
    } else {
      delete process.env["NF_DEV_SSR_ORIGIN"];
    }

    plugins.push(devHostInstancesPlugin());
  }

  // Initialize SSE reloader only for local development
  if (isLocalDevelopment && nfBuilderOptions.buildNotifications?.enable) {
    federationBuildNotifier.initialize(
      nfBuilderOptions.buildNotifications.endpoint,
    );
  }

  const middleware = [
    ...(isLocalDevelopment
      ? [
          federationBuildNotifier.createEventMiddleware((req) =>
            removeBaseHref(req, ngBuilderOptions.baseHref),
          ),
        ]
      : []),

    createFederationFileMiddleware(
      path.join(fb.options.workspaceRoot, devServerOutputPath),
      (req) => removeBaseHref(req, ngBuilderOptions.baseHref),
      (remoteEntry) => federationBuildNotifier.stampRemoteEntry(remoteEntry),
    ),
  ];

  let first = true;

  // Set when a watcher-driven federation rebuild completed and no Angular output
  // has been consumed since; lets the loop skip the redundant Angular-driven
  // rebuild that follows an ordinary save (the watcher usually wins that race).
  const freshness = createFederationFreshness();

  // A linked shared-package edit never makes Angular's iterator emit (it's an external),
  // so we wake the watch loop directly: notifyChange resolves changeSignal, which the
  // loop races against Angular's next output to drive a federation-only rebuild.
  let notifyChange: () => void = () => {};
  let changeSignal: Promise<void> = new Promise<void>(
    (r) => (notifyChange = r),
  );
  let changeTagged: Promise<{ kind: "watcher" }> = changeSignal.then(() => ({
    kind: "watcher" as const,
  }));
  const resetChangeSignal = (): void => {
    changeSignal = new Promise<void>((r) => (notifyChange = r));
    changeTagged = changeSignal.then(() => ({ kind: "watcher" as const }));
  };

  // What the mapping and exposed bundles' latest builds read.
  const federationWatchedFiles = new Set<string>();
  const syncFederationWatcher = (): void => {
    if (!nfWatcher) return;
    const files = fb.inputs.filter((file) => !file.includes("node_modules"));
    for (const file of files) {
      federationWatchedFiles.add(path.normalize(file));
    }
    syncNfFileWatcher(nfWatcher, files, linkedDirs);
  };

  // sharedMappingDirs is derived from config, not from a build's inputs, so it
  // also covers files added to a shared lib since the last build — which a
  // compiled-inputs watch set structurally cannot. It has to be in the wake-up
  // set as well as the watch set: a new file matches neither federationWatchedFiles
  // nor linkedDirs, so without it core buffers the change and nothing consumes it.
  const sharedDirs = sharedMappingDirs(fb.config);
  const wakeDirs = [...linkedDirs, ...sharedDirs];
  const federationOutputPath = path.resolve(
    context.workspaceRoot,
    fb.options.outputPath,
  );

  const nfWatcher: NfFileWatcher | undefined = watch
    ? createNfWatcher({
        watch: watchpackWatch,
        // Coalesce ng-packagr's atomic multi-write bursts into one rebuild.
        debounceMs: 100,
        onChange: (p) => {
          // Core has already buffered p (and dropped it if it was a replay); this
          // only wakes the loop for edits the Angular-driven rebuild will NOT
          // cover — see shouldWakeFederation.
          if (
            shouldWakeFederation(
              p,
              federationWatchedFiles,
              wakeDirs,
              federationOutputPath,
            )
          ) {
            notifyChange();
          }
        },
      })
    : undefined;

  if (nfWatcher) {
    nfWatcher.addPaths([
      path.dirname(path.resolve(context.workspaceRoot, federationTsConfig)),
      ...sharedDirs,
    ]);
  }

  const disposeBuild = async (): Promise<void> => {
    await fb.close();
    await stopEsbuild();
    await nfWatcher?.close();

    if (isLocalDevelopment) {
      federationBuildNotifier.stopEventServer();
    }
  };

  if (fs.existsSync(federationOutputPath)) {
    fs.rmSync(federationOutputPath, { recursive: true });
  }

  if (!fs.existsSync(federationOutputPath)) {
    fs.mkdirSync(federationOutputPath, { recursive: true });
  }

  try {
    await fb.build({ watcher: nfWatcher });
  } catch (e) {
    logger.error((e as Error)?.message ?? "Building the artifacts failed");
    await disposeBuild();
    yield { success: false };
    return;
  }

  // Each compiler plugin's onDispose resets Angular's shared TS compilation state before the
  // app build (#47); watch reuses the contexts.
  if (!watch) {
    await adapter.disposeFederationContexts();
  }

  outputChanged = false;
  syncFederationWatcher();

  if (i18n && localeFilter) {
    const start = process.hrtime();

    try {
      translateFederationArtifacts(
        i18n,
        localeFilter,
        path.join(outputOptions.base, outputOptions.browser),
        fb.outputFiles.map((f) => f.fileName),
        context.workspaceRoot,
        translationOptions,
      );
    } catch {
      // translateFederationArtifacts logged the cause
      await disposeBuild();
      yield { success: false };
      return;
    }
    logger.measure(start, "To translate the artifacts.");
  }

  ngBuilderOptions.deleteOutputPath = false;

  const appBuilderName = "@angular/build:application";

  const builderRun = runViteServer
    ? serveWithVite(
        serverOptions as unknown as Parameters<typeof serveWithVite>[0],
        appBuilderName,
        createInternalAngularBuilder(externals, {
          instrumentForCoverage: nfBuilderOptions.instrumentForCoverage,
          define: nfBuilderOptions.define,
          externalsPlugin: useExternalsPlugin,
          // Angular reloads the app's own page for these; only a host needs to hear it from us.
          onAssetChange:
            Object.keys(fb.config.exposes).length > 0
              ? markOutputChanged
              : undefined,
        }),
        context,
        nfBuilderOptions.skipHtmlTransform
          ? {}
          : { indexHtml: transformIndexHtml(nfBuilderOptions) },
        {
          buildPlugins: plugins,
          middleware,
        },
      )
    : buildApplication(
        {
          ...ngBuilderOptions,
          ...(nfBuilderOptions.instrumentForCoverage
            ? { instrumentForCoverage: nfBuilderOptions.instrumentForCoverage }
            : {}),
        } as typeof ngBuilderOptions,
        context,
        {
          codePlugins: plugins,
          indexHtmlTransformer: transformIndexHtml(nfBuilderOptions),
        },
      );

  const announceChangedOutput = (): void => {
    if (isLocalDevelopment && outputChanged) {
      federationBuildNotifier.broadcastBuildCompletion();
    }
    outputChanged = false;
  };

  const rebuildQueue = new RebuildQueue();

  const builderIterator = builderRun[Symbol.asyncIterator]();

  let ngBuildStatus: { success: boolean } = { success: false };

  const rebuildWithPending = createPendingRebuild(nfWatcher, [
    path.resolve(context.workspaceRoot, outputOptions.base),
    path.join(context.workspaceRoot, ".angular"),
    cacheRoot,
  ]);

  // Shared by both rebuild triggers. RebuildQueue serializes calls (aborts + awaits the
  // previous build before starting the next), so the two drivers never run this at once.
  const runFederationRebuild = async (
    signal: AbortSignal,
  ): Promise<{ success: boolean; cancelled?: boolean }> => {
    try {
      if (signal?.aborted) {
        throw new AbortedError("Build canceled before starting");
      }

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(
          resolve,
          Math.max(10, nfBuilderOptions.rebuildDelay),
        );

        if (signal) {
          const abortHandler = () => {
            clearTimeout(timeout);
            reject(new AbortedError("[builder] During delay."));
          };
          signal.addEventListener("abort", abortHandler, {
            once: true,
          });
        }
      });

      if (signal?.aborted) {
        throw new AbortedError("[builder] Before federation build.");
      }

      await rebuildWithPending((changedFiles) => {
        // Not left to the adapter's `build`: core builds in full after a failure, without the list.
        sourceFileCache.invalidate(new Set(changedFiles));
        return fb.build({
          modifiedFiles: changedFiles,
          signal,
          watcher: nfWatcher,
        });
      });

      syncFederationWatcher();

      if (signal?.aborted) {
        throw new AbortedError("[builder] After federation build.");
      }

      if (i18n && localeFilter) {
        translateFederationArtifacts(
          i18n,
          localeFilter,
          path.join(outputOptions.base, outputOptions.browser),
          fb.outputFiles.map((f) => f.fileName),
          context.workspaceRoot,
          translationOptions,
        );
        // Nothing reports a changed translation file.
        outputChanged = true;
      }

      if (signal?.aborted) {
        throw new AbortedError("[builder] After federation translations.");
      }

      logger.info("Done!");

      announceChangedOutput();

      return { success: true };
    } catch (error) {
      if (error instanceof AbortedError) {
        logger.verbose(
          "Rebuild was canceled. Cancellation point: " + error?.message,
        );
        federationBuildNotifier.broadcastBuildCancellation();
        return { success: false, cancelled: true };
      }
      logger.error(`Federation rebuild failed! ${(error as Error)?.message ?? error}`);
      if (ngBuilderOptions.verbose) console.error(error);
      if (isLocalDevelopment) {
        federationBuildNotifier.broadcastBuildError(error);
      }
      return { success: false };
    }
  };

  try {
    // In-flight Angular output, tagged for the race below and only reassigned when
    // consumed (so a linked-package rebuild preserves it). The tag captures a rejected
    // iterator instead of rejecting — re-thrown on consume — so a losing race can't leak
    // an unhandled rejection.
    let angularNext = builderIterator.next();
    let angularTagged = angularNext.then(
      (r) => ({ kind: "angular" as const, r, err: undefined as unknown }),
      (err) => ({ kind: "angular" as const, r: undefined, err }),
    );
    const advanceAngular = (): void => {
      angularNext = builderIterator.next();
      angularTagged = angularNext.then(
        (r) => ({ kind: "angular" as const, r, err: undefined as unknown }),
        (err) => ({ kind: "angular" as const, r: undefined, err }),
      );
    };

    while (true) {
      const trigger = await Promise.race([angularTagged, changeTagged]);

      // A linked shared-package edit: Angular produced nothing, so rebuild federation
      // only and leave the pending Angular output in flight for the next race.
      if (trigger.kind === "watcher") {
        resetChangeSignal();
        if (!shouldRunWatcherRebuild(first, nfWatcher?.get().size)) continue;

        // Interrupt on the next linked edit so a fresh save folds into one rebuild.
        const trackResult = await rebuildQueue.track(
          runFederationRebuild,
          changeSignal,
        );
        if (trackResult.type === "completed" && !trackResult.result.cancelled) {
          freshness.mark(trackResult.result.success);
          yield { success: trackResult.result.success };
        }
        continue;
      }

      if (trigger.err) throw trigger.err;
      const buildResult = trigger.r!;
      if (buildResult.done) break;
      if (buildResult.value) ngBuildStatus = buildResult.value;

      // Consume this output and prime the next; the primed promise doubles as the
      // interrupt for the rebuild below (a fresh Angular build aborts the stale one).
      advanceAngular();

      // An ordinary save reaches this loop twice: the file watcher usually wins
      // the race (federationWatchedFiles covers most app sources), so the
      // federation rebuild already ran, and this Angular output is the same save
      // arriving second. With nothing new in the dirty buffer, rerunning would
      // only re-link and rewrite identical federation outputs after another
      // rebuildDelay — pass the Angular result through instead. Consumed here,
      // beside advanceAngular, so every path below leaves the flag cleared.
      const federationCoversThisOutput = freshness.consume(
        nfWatcher?.get().size,
      );

      if (!ngBuildStatus.success) {
        logger.warn(
          "Skipping federation artifacts because Angular build failed.",
        );
        first = false;
        continue;
      }

      // The initial output's federation artifacts were already built above; only
      // rebuild on subsequent outputs, and only in watch mode.
      if (first || !watch) {
        first = false;
        continue;
      }

      if (federationCoversThisOutput) {
        // This output may bring a changed asset.
        announceChangedOutput();
        yield ngBuildStatus;
        continue;
      }

      const trackResult = await rebuildQueue.track(
        runFederationRebuild,
        angularNext,
      );

      // 'completed': the primed output is still pending — the next race consumes it.
      // 'interrupted': the primed output resolved (a newer Angular build) — the next
      // race consumes that resolved promise immediately, matching the old feed-back.
      if (trackResult.type === "completed" && !trackResult.result.cancelled) {
        ngBuildStatus = { success: trackResult.result.success };
        yield ngBuildStatus;
      }
      first = false;
    }
  } finally {
    rebuildQueue.dispose();
    await disposeBuild();
  }

  yield ngBuildStatus;
}

function removeBaseHref(req: { url?: string }, baseHref = ""): string {
  // `new URL("//remoteEntry.json", …)` would read the file name as the host.
  const oneSlash = (url: string) => url.replace(/^\/+/, "/");
  const url = oneSlash(req.url ?? "");
  const base = baseHref.replace(/\/$/, "");

  return url.startsWith(`${base}/`) ? oneSlash(url.slice(base.length)) : url;
}

/**
 * Build the dev server's origin (e.g. `http://localhost:4200`) from the resolved
 * dev-server options, whose `port` Angular's normalizeOptions already defaults.
 * Omits the port when none is set, and returns undefined when there are no serve
 * options at all, so the bridge falls back to the on-disk manifest path.
 */
function getDevServerOrigin(
  serverOptions: { ssl?: boolean; host?: string; port?: number } | null,
): string | undefined {
  if (!serverOptions) {
    return undefined;
  }
  const protocol = serverOptions.ssl ? "https" : "http";
  const host = serverOptions.host || "localhost";
  return serverOptions.port
    ? `${protocol}://${host}:${serverOptions.port}`
    : `${protocol}://${host}`;
}

function getLocaleFilter(
  options: ApplicationBuilderOptions,
  runViteServer: boolean,
) {
  let localize = options.localize || false;

  if (runViteServer && Array.isArray(localize) && localize.length > 1) {
    localize = false;
  }

  if (runViteServer && localize === true) {
    localize = false;
  }
  return localize;
}

// The walk starts here: the browser entry, and the server entries, which Angular builds with the
// externals too, so what only the server imports is shared instead of bundled.
function defaultEntryPoints(
  options: ApplicationBuilderOptions,
  federationTsConfig: string,
): string[] {
  const ssrEntry =
    typeof options.ssr === "object" && typeof options.ssr.entry === "string"
      ? options.ssr.entry
      : undefined;
  const entries = [
    options.browser ??
      path.join(path.dirname(federationTsConfig), "src/main.ts"),
    ...(typeof options.server === "string" ? [options.server] : []),
    ...(ssrEntry ? [ssrEntry] : []),
  ];
  return [...new Set(entries)];
}

function transformIndexHtml(
  nfOptions: NfBuilderSchema,
): (content: string) => Promise<string> {
  return (content: string): Promise<string> =>
    Promise.resolve(updateScriptTags(content, nfOptions));
}

function runBuilderAndExit(
  nfBuilderOptions: NfBuilderSchema & NfInternalOptions,
  context: BuilderContext,
): AsyncIterable<BuilderOutput> {
  return exitAfterRun(runBuilder(nfBuilderOptions, context));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default createBuilder(runBuilderAndExit) as any;
