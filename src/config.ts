import type {
  DependencyConfig,
  SharedDependenciesConfig,
} from '@softarc/native-federation/config';

export { withNativeFederation } from '@softarc/native-federation/config';
export {
  fromPackageJson,
  autoShareScope,
  type FromPackageJsonOptions,
  type PackageShareScopeOptions,
} from './config/share-utils.js';
// Core's share, shareAll and mappingsFromWorkspace throw, naming their v5 form.
export {
  share,
  shareAll,
  fromTsConfig,
  mappingsFromWorkspace,
  versionFromPackageJson,
} from '@softarc/native-federation/config';
export type {
  CustomDependencyConfig,
  DependencyConfig,
  FederationConfig,
  MappingPackageConfig,
  PackageJsonDependenciesBuilder,
  PackagesConfig,
  RequiredVersionConfig,
  SharedDependenciesConfig,
  SharedMappingsConfig,
  TsConfigMappingsBuilder,
} from '@softarc/native-federation/config';
export { NG_SKIP_LIST } from './config/angular-skip-list.js';
export { shareAngularLocales } from './config/angular-locales.js';

/** @deprecated Renamed to `DependencyConfig`. */
export type ExternalConfig = DependencyConfig;
/** @deprecated Renamed to `SharedDependenciesConfig`. */
export type SharedExternalsConfig = SharedDependenciesConfig;
