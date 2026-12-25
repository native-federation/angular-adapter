import * as path from 'path';
import { createRequire } from 'node:module';

import { getDefaultCachePath } from '@softarc/native-federation/internal';

export function resolveCachePath(workspaceRoot: string, cachePath?: string): string {
  if (!cachePath) {
    return getDefaultCachePath(workspaceRoot);
  }

  const resolved = path.resolve(workspaceRoot, cachePath);

  // Core purges `<cachePath>/<name>` whenever its own version changes, so a cachePath at or
  // above the workspace root could delete a source folder named like the federation config.
  const up = path.relative(resolved, workspaceRoot);
  const isOutside = up === '..' || up.startsWith(`..${path.sep}`) || path.isAbsolute(up);
  if (!isOutside) {
    throw new Error(
      `The cachePath "${cachePath}" resolves to "${resolved}", which contains the workspace ` +
        `root. Point it at a dedicated folder, e.g. ".angular/nf-cache".`
    );
  }

  return resolved;
}

// The compiler and stylesheet caches, versioned like Angular's own. Core's folder names hold only
// `[A-Za-z0-9_]`, so `ng-cache` never collides with the `<cacheRoot>/<name>` core purges.
export function resolveCompilerCacheDir(
  cacheRoot: string,
  project: string,
  angularVersion: string = readAngularBuildVersion()
): string {
  return path.join(cacheRoot, 'ng-cache', angularVersion, project);
}

function readAngularBuildVersion(): string {
  const require = createRequire(import.meta.url);
  return (require('@angular/build/package.json') as { version: string }).version;
}
