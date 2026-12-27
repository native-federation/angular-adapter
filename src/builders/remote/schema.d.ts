import type { JsonObject } from '@angular-devkit/core';
import type { Plugin } from 'esbuild';
import type { ApplicationBuilderOptions } from '@angular/build';

export interface NfRemoteBuilderSchema extends JsonObject {
  tsConfig: string;
  dev: boolean;
  rebuildDelay: number;
  watch: boolean;
  watchLinkedDeps?: boolean;
  outputPath?: string | { base: string; browser?: string };
  /** @deprecated Ignored; the federation config's `name` names the shared cache folder. */
  projectName?: string;
  federationConfigPath?: string;
  verbose?: boolean;
  entryPoints?: string[];
  /** @deprecated Ignored; shared bundles are always cached. */
  cacheExternalArtifacts?: boolean;
  cachePath?: string;
  sharedPackagesSourceMap?: boolean;

  // Passthroughs to the Angular esbuild pipeline / asset copier.
  assets?: ApplicationBuilderOptions['assets'];
  stylePreprocessorOptions?: ApplicationBuilderOptions['stylePreprocessorOptions'];
  inlineStyleLanguage?: ApplicationBuilderOptions['inlineStyleLanguage'];
  fileReplacements?: ApplicationBuilderOptions['fileReplacements'];
  sourceMap?: ApplicationBuilderOptions['sourceMap'];
  optimization?: ApplicationBuilderOptions['optimization'];
  preserveSymlinks?: ApplicationBuilderOptions['preserveSymlinks'];
  polyfills?: ApplicationBuilderOptions['polyfills'];
  define?: ApplicationBuilderOptions['define'];
  loader?: ApplicationBuilderOptions['loader'];
  conditions?: ApplicationBuilderOptions['conditions'];
}

export type NfRemoteInternalOptions = { plugins?: Plugin[] };
