import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { PackageJsonDependenciesBuilder } from '@softarc/native-federation/config';

/**
 * The packages the adapter's `fromPackageJson` skips by default.
 * @deprecated The preset applies it; pass `{ defaults: false }` to `fromPackageJson` to opt out.
 */
export const NG_SKIP_LIST: string[] = [
  '@angular-architects/native-federation',
  // Names are keys: '@nx/angular' does not cover '@nx/angular-rspack'.
  '@nx/angular',
  '@nx/angular-rspack',
  '@nx/angular-rspack-compiler',
  // Compiler-injected helpers: bundled into each bundle, so the app build never leaves it bare.
  'tslib',
  // Only the server imports them and they need Node.js, but shared packages are built for the browser.
  '@angular/platform-server',
  '@angular/ssr',
  'express',
];

const TESTING = ['testing', 'testing/*', '*/testing', '*/testing/*'];

type Step = (builder: PackageJsonDependenciesBuilder) => PackageJsonDependenciesBuilder;

// Each `.patch` names only declared packages: core throws for a name the dependencies lack.
export function angularPresetSteps(
  declared: readonly string[],
  isInstalled: (name: string) => boolean
): Step[] {
  const has = (name: string) => declared.includes(name);
  const exclude = (names: string[], paths: string[]): Step[] =>
    names.length > 0 ? [b => b.patch(names, { secondaries: { exclude: paths } })] : [];

  return [
    b => b.skip(NG_SKIP_LIST),
    ...exclude(
      declared.filter(name => name.startsWith('@angular/')),
      TESTING
    ),
    // Node-only; reached when a browser config publishes the package with `prune: false`.
    ...exclude(has('@angular/localize') ? ['@angular/localize'] : [], ['tools']),
    // Optional peers: these entry points can't build without them (#187).
    ...exclude(
      has('@angular/platform-browser') && !isInstalled('@angular/animations')
        ? ['@angular/platform-browser']
        : [],
      ['animations', 'animations/*']
    ),
    ...exclude(
      isInstalled('@angular/upgrade')
        ? []
        : ['@angular/router', '@angular/common'].filter(has),
      ['upgrade']
    ),
  ];
}

export function installedFrom(workspaceRoot: string): (name: string) => boolean {
  const require = createRequire(path.join(workspaceRoot, 'noop.js'));
  const installed = new Map<string, boolean>();
  return name => {
    let result = installed.get(name);
    if (result === undefined) {
      try {
        require.resolve(`${name}/package.json`);
        result = true;
      } catch (error) {
        result = (error as { code?: string }).code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      }
      installed.set(name, result);
    }
    return result;
  };
}
