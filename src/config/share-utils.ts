import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  fromPackageJson as coreFromPackageJson,
  type CustomDependencyConfig,
  type DependencyConfig,
  type PackageJsonDependenciesBuilder,
  type SharedDependenciesConfig,
} from '@softarc/native-federation/config';
import { angularPresetSteps, installedFrom } from './angular-skip-list.js';
import { configWorkspaceRoot } from './workspace-root.js';

type BaseConfig = Omit<DependencyConfig, 'packageJson'>;
type Step = (builder: PackageJsonDependenciesBuilder) => PackageJsonDependenciesBuilder;

export interface FromPackageJsonOptions {
  /**
   * Starts the chain with the Angular preset: skips {@link NG_SKIP_LIST} and excludes the
   * `testing` entry points of `@angular/*` and those whose optional peer is missing. Default true.
   */
  defaults?: boolean;
}

/**
 * Angular-flavored `fromPackageJson`: shares the dependencies the given package.json files
 * declare (relative to the workspace root), starting from the Angular preset.
 */
export function fromPackageJson(
  from: string | string[],
  cfg?: BaseConfig,
  opts: FromPackageJsonOptions = {}
): PackageJsonDependenciesBuilder {
  if (typeof cfg === 'string') {
    throw new Error(
      `fromPackageJson's second argument is the shared config, not a project path. Name the ` +
        `file instead: fromPackageJson('${path.posix.join(cfg, 'package.json')}', cfg).`
    );
  }
  // Called now, so its argument checks throw while the config loads.
  const root = coreFromPackageJson(from, cfg);
  return recording(root, root, [], opts.defaults !== false);
}

// Core's builder reads nothing until get(), and neither does the preset, which needs the workspace
// root for its install checks. Each call also runs on `shadow`, so core's checks throw at the call.
function recording(
  root: PackageJsonDependenciesBuilder,
  shadow: PackageJsonDependenciesBuilder,
  steps: readonly Step[],
  defaults: boolean
): PackageJsonDependenciesBuilder {
  const add = (step: Step) => recording(root, step(shadow), [...steps, step], defaults);
  return {
    only: (names: string[]) => add(b => b.only(names)),
    skip: (names: string[]) => add(b => b.skip(names)),
    patch: (names: string[], patch: Partial<BaseConfig>) => add(b => b.patch(names, patch)),
    override: (packages: Record<string, DependencyConfig>) => add(b => b.override(packages)),
    custom: (entries: Record<string, CustomDependencyConfig>) => add(b => b.custom(entries)),
    // Core's builder throws for it, naming `.only`.
    filter: (...args: unknown[]) =>
      (shadow as unknown as { filter(...a: unknown[]): never }).filter(...args),
    get: async (context: { workspaceRoot: string }): Promise<SharedDependenciesConfig> => {
      const start = defaults ? await withAngularPreset(root, context.workspaceRoot) : root;
      return steps.reduce((builder, step) => step(builder), start).get(context);
    },
  } as PackageJsonDependenciesBuilder;
}

async function withAngularPreset(
  root: PackageJsonDependenciesBuilder,
  workspaceRoot: string
): Promise<PackageJsonDependenciesBuilder> {
  const declared = Object.keys((await root.get({ workspaceRoot })).packages ?? {});
  return angularPresetSteps(declared, installedFrom(workspaceRoot)).reduce(
    (builder, step) => step(builder),
    root
  );
}

export interface PackageShareScopeOptions {
  level?: 'major' | 'minor' | 'patch';
  /** Package whose installed version drives the scope. Defaults to `@angular/core`. */
  dependency?: string;
  /**
   * Folder to resolve `dependency` from, absolute or relative to the workspace root. Defaults to
   * the workspace root, e.g. `{ from: import.meta.dirname }` for an app with its own install.
   */
  from?: string;
  prefix?: string;
}

/**
 * Builds a version-pinned share scope (e.g. `"ng21.1"`) from a dependency's installed version,
 * so internals are only shared between remotes on the same version line.
 *
 * ```ts
 * withNativeFederation({
 *   shareScope: autoShareScope({ level: 'patch' }), // e.g. "ng21.1.4"
 * });
 * ```
 *
 * @throws when the dependency isn't installed or its version lacks the requested `level`.
 */
export function autoShareScope(opts: PackageShareScopeOptions = {}): string {
  const { level = 'minor', from, dependency = '@angular/core', prefix = 'ng' } = opts;
  if ((opts as { projectPath?: unknown }).projectPath !== undefined) {
    throw new Error("autoShareScope's projectPath is renamed `from`; it names a folder.");
  }

  // Without a builder (another tool loading the config) the adapter's own install resolves it.
  const root = configWorkspaceRoot();
  const anchor = from
    ? path.join(path.resolve(root ?? process.cwd(), from), 'noop.js')
    : root
      ? path.join(root, 'noop.js')
      : import.meta.url;

  let version: string | undefined;
  try {
    const pkgPath = createRequire(anchor).resolve(`${dependency}/package.json`);
    version = (JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string }).version;
  } catch {
    version = undefined;
  }
  const match = version ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null;
  if (!match) {
    throw new Error(`autoShareScope() could not read the installed '${dependency}' version.`);
  }

  const [, major, minor, patch] = match;
  if (level === 'major') return `${prefix}${major}`;
  if (level === 'minor') return `${prefix}${major}.${minor}`;
  return `${prefix}${major}.${minor}.${patch}`;
}
