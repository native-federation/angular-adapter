import type { JsonObject } from "@angular-devkit/core";
import type { ESMSInitOptions } from "es-module-shims";
import type { Plugin } from "esbuild";

export interface BuildNotificationOptions extends JsonObject {
  enable: boolean;
  endpoint: string;
}

export interface NfBuilderSchema extends JsonObject {
  target: string;
  dev: boolean;
  port: number;
  rebuildDelay: number;
  buildNotifications?: BuildNotificationOptions;
  federationConfigPath?: string;
  watch?: boolean;
  watchLinkedDeps?: boolean;
  skipHtmlTransform: boolean;
  esmsInitOptions: ESMSInitOptions;
  baseHref?: string;
  outputPath?: string;
  define?: Record<string, string>;
  /** @deprecated Ignored; the federation config's `name` names the shared cache folder. */
  projectName?: string;
  ssr: boolean;
  tsConfig?: string;
  devServer?: boolean;
  entryPoints?: string[];
  /** @deprecated Ignored; shared bundles are always cached. */
  cacheExternalArtifacts?: boolean;
  cachePath?: string;
  sharedPackagesSourceMap?: boolean;
}

export type NfInternalOptions = {
  plugins?: Plugin[];

  /**
   * Enables instrumentation to collect code coverage data for specific files.
   *
   * Used exclusively for tests and shouldn't be used for other kinds of builds.
   */
  instrumentForCoverage?: (filename: string) => boolean;

  /**
   * Whether each build context gets a generated tsconfig extending the resolved one. True only
   * when the NF target declares a `tsConfig` of its own.
   */
  manageTsConfig?: boolean;

  /**
   * Roots keeping the federation program non-empty when a build has no entry points of its
   * own — core's reachability entry points, which default to the project's main.ts.
   */
  fallbackEntryPoints?: string[];

  sharedPackagesSourceMap?: boolean;
};
