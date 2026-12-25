import type { NFAdapterOptions } from '@softarc/native-federation';
import {
  linkedSharedDirs,
  logger,
  matchesName,
  type NormalizedFederationConfig,
} from '@softarc/native-federation/internal';
import { typescriptAnalysis, typescriptNavigator } from '@softarc/native-federation/typescript';

export function federationRunOptions(
  options: Omit<NFAdapterOptions, 'navigator' | 'analysis'>
): NFAdapterOptions {
  return { ...options, navigator: typescriptNavigator, analysis: typescriptAnalysis };
}

// Kept in the schemas until the Angular 23 major; core names the shared cache folder after `name`.
export function warnIgnoredProjectName(
  projectName: string | undefined,
  config: NormalizedFederationConfig
): void {
  if (projectName && projectName !== config.name) {
    logger.warn(
      `The builder option 'projectName' ('${projectName}') is ignored: the shared cache folder is ` +
        `named after the federation config's name ('${config.name}'). Configs that share a name ` +
        'share one cache folder. Remove projectName from angular.json.'
    );
  }
}

export function linkedDirsToWatch(
  config: NormalizedFederationConfig,
  watch: boolean,
  watchLinkedDeps: boolean
): string[] {
  if (!watch) return [];
  const dirs = linkedSharedDirs(config);
  if (watchLinkedDeps || dirs.length === 0) return watchLinkedDeps ? dirs : [];

  logger.info(
    `${dirs.length} shared ${dirs.length === 1 ? 'package is' : 'packages are'} linked from ` +
      "outside node_modules. Set the builder option 'watchLinkedDeps: true' to rebuild when " +
      `${dirs.length === 1 ? 'it changes' : 'they change'}.`
  );
  return [];
}

export function sharedSpecifiers(config: NormalizedFederationConfig): string[] {
  return Object.values(config.shared).flatMap(pkg => Object.keys(pkg.entryPoints));
}

// Polyfills load before the import map and are not a starting file of the walk, so what they import
// is bundled into them, never left to a shared bundle.
export function withoutPolyfillPackages(
  bareImports: readonly string[],
  polyfills: readonly string[] | string | undefined
): string[] {
  const imported = [polyfills ?? []].flat().filter(p => !/^(\.|\/|[A-Za-z]:)|\.[cm]?[jt]sx?$/.test(p));
  return bareImports.filter(name => !imported.some(polyfill => matchesName(polyfill, name)));
}
