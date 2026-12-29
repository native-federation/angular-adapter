import type { ApplicationBuilderOptions } from '@angular/build';
import type { BuilderContext } from '@angular-devkit/architect';
import type { SourceFileCache } from '@angular/build/private';
import type {
  EntryPoint,
  MappingImportResolver,
  NFBundleOptions,
} from '@softarc/native-federation';
import type { NfInternalOptions } from '../builders/build/schema';

// What the adapter holds for its whole life, next to what core passes per bundle.
export interface AngularAdapterCompileContext {
  sourceFileCache: SourceFileCache;
  // The federation tsconfig, as the builder passes it to core.
  tsConfig: string;
  // The compiler and stylesheet caches; outside core's `<cacheRoot>/<name>`, which core purges.
  cacheDir: string;
}

export interface NormalizedContextOptions extends AngularAdapterCompileContext {
  builderOptions: ApplicationBuilderOptions & NfInternalOptions;
  context: BuilderContext;
  kind: NFBundleOptions['kind'];
  entryPoints: EntryPoint[];
  bareImports: string[];
  resolveMappingImport?: MappingImportResolver;
  outdir: string;
  chunks?: boolean;
  platform?: 'browser' | 'node';
}

export function normalizeContextOptions(
  builderOptions: ApplicationBuilderOptions & NfInternalOptions,
  context: BuilderContext,
  compileContext: AngularAdapterCompileContext,
  bundleOptions: NFBundleOptions
): NormalizedContextOptions {
  return {
    ...compileContext,
    builderOptions,
    context,
    kind: bundleOptions.kind,
    entryPoints: bundleOptions.entryPoints,
    // Angular's options take a mutable array.
    bareImports: [...bundleOptions.bareImports],
    resolveMappingImport: bundleOptions.resolveMappingImport,
    outdir: bundleOptions.outdir,
    chunks: bundleOptions.chunks,
    platform: bundleOptions.platform,
  };
}
