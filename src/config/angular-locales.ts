import type { DependencyConfig } from '@softarc/native-federation/config';

/**
 * Publishes `@angular/common/locales/<key>` for each key, whether or not the app imports it:
 * `fromPackageJson('package.json').patch(['@angular/common'], shareAngularLocales(['de', 'fr']))`.
 * A key with `*` lists the matching locale files.
 */
export function shareAngularLocales(
  keys: string[],
  ...removed: unknown[]
): Pick<DependencyConfig, 'secondaries'> {
  if (removed.length > 0) {
    throw new Error(
      'shareAngularLocales() takes only the locale keys. It returns the config to patch onto ' +
        "@angular/common: .patch(['@angular/common'], shareAngularLocales(['de'])), which shares " +
        "the locales like @angular/common itself. A locale file without an export goes in .custom()."
    );
  }

  const include = keys.map(key => `locales/${key}`);
  return {
    secondaries: include.some(entry => entry.includes('*')) ? { glob: true, include } : { include },
  };
}
