import * as fs from 'fs';
import * as path from 'path';
import type {
  NFBuildAdapter,
  NFBundleOptions,
  NFBundleOutput,
  NFBundleResult,
  EntryPoint,
} from '@softarc/native-federation';
import { AbortedError } from '@softarc/native-federation/internal';

import type * as esbuild from 'esbuild';
import type { BuilderContext } from '@angular-devkit/architect';
import type { ApplicationBuilderOptions } from '@angular/build';
import { createAngularEsbuildContext } from './angular-bundler.js';
import { createNodeModulesEsbuildContext } from './node-modules-bundler.js';
import { createSharedCacheKey } from './shared-cache-key.js';
import { classifyOutputs } from './bundle-outputs.js';
import { bundleInputs } from './bundle-inputs.js';
import { resolveSharedBundleSettings } from './shared-bundle-settings.js';
import {
  normalizeContextOptions,
  type AngularAdapterCompileContext,
} from '../../utils/normalize-context-options.js';
import type { NfInternalOptions } from '../../builders/build/schema.js';

interface EsbuildContextResult {
  ctx: esbuild.BuildContext;
  pluginDisposed: Promise<void>;
  kind: NFBundleOptions['kind'];
  outdir: string;
  entryPoints: EntryPoint[];
}

function writeOutputs(
  result: esbuild.BuildResult<esbuild.BuildOptions>,
  outdir: string,
  kinds: ReturnType<typeof classifyOutputs>
): NFBundleOutput[] {
  // Component stylesheets with the same basename each emit `<name>.css.map` (#195); report the
  // path once, as the file the last write left on disk.
  const writtenFiles = new Map<string, NFBundleOutput>();

  for (const outFile of result.outputFiles ?? []) {
    const filePath = path.join(outdir, path.basename(outFile.path));
    fs.writeFileSync(filePath, outFile.contents);
    const kind = kinds.get(outFile.path) ?? 'asset';
    writtenFiles.set(
      filePath,
      typeof kind === 'string'
        ? { fileName: filePath, kind }
        : { fileName: filePath, kind: 'entry', entry: kind.entry }
    );
  }

  return [...writtenFiles.values()];
}

export interface AngularBuildAdapter extends NFBuildAdapter {
  // Disposes every mapping and exposed context, leaving esbuild running for the app build.
  disposeFederationContexts(): Promise<void>;
}

export async function createAngularBuildAdapter(
  ngBuilderOptions: ApplicationBuilderOptions & NfInternalOptions,
  context: BuilderContext,
  compileContext: AngularAdapterCompileContext,
  onBundleBuilt?: () => void
): Promise<AngularBuildAdapter> {
  // Core reads sharedCacheKey before setup(), so the shared settings are resolved up front.
  const sharedBundleSettings = await resolveSharedBundleSettings(ngBuilderOptions, context);
  const sharedCacheKey = createSharedCacheKey(sharedBundleSettings);
  const bundleContextCache = new Map<string, EsbuildContextResult>();

  const disposeWhere = async (
    matches: (entry: EsbuildContextResult, name: string) => boolean
  ) => {
    const disposals: Promise<void>[] = [];

    for (const [name, entry] of bundleContextCache) {
      if (!matches(entry, name)) continue;
      bundleContextCache.delete(name);
      disposals.push(
        (async () => {
          await entry.ctx.dispose();
          await entry.pluginDisposed;
        })()
      );
    }

    await Promise.all(disposals);
  };

  const dispose = async (name?: string): Promise<void> => {
    if (name) {
      if (!bundleContextCache.has(name))
        throw new Error(`Could not dispose of non-existing build '${name}'`);

      await disposeWhere((_, entryName) => entryName === name);
      return;
    }

    // esbuild keeps running: another builder in this process may use it.
    await disposeWhere(() => true);
  };

  const disposeFederationContexts = () => disposeWhere(entry => entry.kind !== 'shared');

  const setup = async (name: string, bundleOptions: NFBundleOptions): Promise<void> => {
    if (bundleContextCache.has(name)) await dispose(name);

    const normalizedOptions = normalizeContextOptions(
      ngBuilderOptions,
      context,
      compileContext,
      bundleOptions
    );

    const { ctx, pluginDisposed } =
      bundleOptions.kind === 'shared'
        ? await createNodeModulesEsbuildContext(normalizedOptions, sharedBundleSettings)
        : await createAngularEsbuildContext(normalizedOptions, name);

    bundleContextCache.set(name, {
      ctx,
      pluginDisposed,
      kind: bundleOptions.kind,
      outdir: normalizedOptions.outdir,
      entryPoints: normalizedOptions.entryPoints,
    });
  };

  const build = async (
    name: string,
    opts: {
      modifiedFiles?: string[];
      signal?: AbortSignal;
    } = {}
  ): Promise<NFBundleResult> => {
    const bundleContext = bundleContextCache.get(name);
    if (!bundleContext) {
      throw new Error(`No context found for build "${name}". Call setup() first.`);
    }

    if (opts?.signal?.aborted) {
      throw new AbortedError('[build] Aborted before rebuild');
    }

    try {
      if (opts.modifiedFiles) {
        compileContext.sourceFileCache.invalidate(new Set(opts.modifiedFiles));
      }
      const result = await bundleContext.ctx.rebuild();
      onBundleBuilt?.();
      // The contexts share one SourceFileCache, whose referencedFiles each Angular build
      // overwrites: read it before the next bundle builds.
      const referencedFiles =
        bundleContext.kind === 'shared' ? [] : compileContext.sourceFileCache.referencedFiles;
      const kinds = classifyOutputs(
        result.metafile!,
        bundleContext.entryPoints,
        context.workspaceRoot
      );

      return {
        outputs: writeOutputs(result, bundleContext.outdir, kinds),
        inputs: bundleInputs(result.metafile, context.workspaceRoot, referencedFiles),
      };
    } catch (error) {
      if (opts?.signal?.aborted && error instanceof Error && error.message.includes('canceled')) {
        throw new AbortedError('[build] ESBuild rebuild was canceled.');
      }
      throw error;
    }
  };

  return { sharedCacheKey, setup, build, dispose, disposeFederationContexts };
}
