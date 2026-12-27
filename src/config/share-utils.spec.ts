import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import {
  autoShareScope,
  fromPackageJson,
  getDefaultPlatform,
  SERVER_DEPENDENCIES,
  withNativeFederation,
} from './share-utils.js';
import { setConfigWorkspaceRoot } from './workspace-root.js';

// These run on core's real config functions, in a workspace of their own.
let workspaceRoot: string;

const writeJson = (file: string, content: object) => {
  const target = path.join(workspaceRoot, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(content));
};

const declare = (dependencies: Record<string, string>, file = 'package.json') =>
  writeJson(file, { name: 'app', dependencies });

const install = (name: string, version: string, folder = '') =>
  writeJson(path.join(folder, 'node_modules', name, 'package.json'), { name, version });

beforeEach(() => {
  workspaceRoot = mkdtempSync(path.join(tmpdir(), 'nf-share-utils-'));
  setConfigWorkspaceRoot(workspaceRoot);
});

afterEach(() => {
  setConfigWorkspaceRoot(undefined);
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('fromPackageJson', () => {
  const packagesOf = async (builder: ReturnType<typeof fromPackageJson>) =>
    (await builder.get({ workspaceRoot })).packages!;

  beforeEach(() => declare({ '@angular/core': '^22.0.0', rxjs: '^7.8.0', tslib: '^2.0.0' }));

  it('shares the declared dependencies with the given config, without the Angular skip list', async () => {
    const packages = await packagesOf(fromPackageJson('package.json', { singleton: true }));

    expect(Object.keys(packages).sort()).toEqual(['@angular/core', 'rxjs']);
    expect(packages['rxjs']).toMatchObject({ singleton: true });
  });

  it('excludes the testing entry points of @angular packages', async () => {
    const packages = await packagesOf(fromPackageJson('package.json'));

    expect(packages['@angular/core']!.secondaries).toMatchObject({
      exclude: expect.arrayContaining(['testing']),
    });
  });

  it('leaves the preset out with defaults: false', async () => {
    const packages = await packagesOf(fromPackageJson('package.json', {}, { defaults: false }));

    expect(Object.keys(packages)).toContain('tslib');
    expect(packages['@angular/core']!.secondaries).toBeUndefined();
  });

  it('applies chained calls after the preset, leaving the original builder as it was', async () => {
    const base = fromPackageJson('package.json');
    const chained = base.skip(['rxjs']).patch(['@angular/core'], { strictVersion: true });

    const packages = await packagesOf(chained);
    expect(Object.keys(packages)).toEqual(['@angular/core']);
    expect(packages['@angular/core']).toMatchObject({ strictVersion: true });
    expect(Object.keys(await packagesOf(base))).toContain('rxjs');
  });

  it('names the file to pass when it still gets a project path', () => {
    expect(() => fromPackageJson({} as never, 'apps/shell' as never)).toThrow(
      "fromPackageJson('apps/shell/package.json', cfg)"
    );
  });
});

describe('withNativeFederation', () => {
  const platformOf = (cfg: object) =>
    (withNativeFederation({ name: 'app', ...cfg } as never) as { platform?: string }).platform;

  it.each(['@angular/ssr', '@angular/platform-server'])(
    'infers "node" when package.json declares %s',
    name => {
      declare({ [name]: '^22.0.0' });
      expect(platformOf({ shared: fromPackageJson('package.json') })).toBe('node');
    }
  );

  it('infers "browser" without a server dependency', () => {
    declare({ '@angular/core': '^22.0.0' });
    expect(platformOf({ shared: fromPackageJson('package.json') })).toBe('browser');
  });

  it('infers it from the files the builder was given', () => {
    declare({ '@angular/core': '^22.0.0' });
    declare({ '@angular/ssr': '^22.0.0' }, 'apps/shell/package.json');
    const shared = fromPackageJson('apps/shell/package.json').skip(['rxjs']);
    expect(platformOf({ shared })).toBe('node');
  });

  it('infers it from packages written out', () => {
    expect(platformOf({ shared: { packages: { '@angular/ssr': {} } } })).toBe('node');
  });

  it('keeps a configured platform', () => {
    declare({ '@angular/core': '^22.0.0' });
    expect(platformOf({ platform: 'node', shared: fromPackageJson('package.json') })).toBe('node');
  });

  it('needs neither a shared config nor a package.json', () => {
    expect(platformOf({})).toBe('browser');
  });
});

describe('autoShareScope', () => {
  it.each([
    ['major', 'ng22'],
    ['minor', 'ng22.1'],
    ['patch', 'ng22.1.4'],
  ] as const)('pins to the installed version at level "%s"', (level, expected) => {
    install('@angular/core', '22.1.4');
    expect(autoShareScope({ level })).toBe(expected);
  });

  it('defaults to the minor and leaves a prerelease suffix out', () => {
    install('@angular/core', '23.0.0-next.3');
    expect(autoShareScope()).toBe('ng23.0');
    expect(autoShareScope({ level: 'patch' })).toBe('ng23.0.0');
  });

  it('takes another dependency and prefix', () => {
    install('rxjs', '7.8.2');
    expect(autoShareScope({ dependency: 'rxjs', prefix: 'rx' })).toBe('rx7.8');
  });

  // #256: a relative folder is relative to the workspace root, not to the working directory.
  it('resolves from a folder relative to the workspace root', () => {
    install('@angular/core', '22.1.4');
    install('@angular/core', '21.2.0', 'apps/shell');
    expect(autoShareScope({ from: 'apps/shell' })).toBe('ng21.2');
  });

  it('throws when the dependency is not installed or has no full version', () => {
    expect(() => autoShareScope()).toThrow(/@angular\/core/);
    install('@angular/core', '22');
    expect(() => autoShareScope()).toThrow(/@angular\/core/);
  });

  it('names the new option when it still gets projectPath', () => {
    expect(() => autoShareScope({ projectPath: 'apps/shell' } as never)).toThrow(/`from`/);
  });
});

describe('getDefaultPlatform', () => {
  it.each(SERVER_DEPENDENCIES)('returns "node" when a server dep (%s) is shared', dep => {
    expect(getDefaultPlatform([dep])).toBe('node');
  });

  it('returns "node" for secondary entry points of server deps', () => {
    expect(getDefaultPlatform(['@angular/ssr/node'])).toBe('node');
    expect(getDefaultPlatform(['@angular/platform-server/init'])).toBe('node');
  });

  it('returns "node" when at least one of several deps is a server dep', () => {
    expect(getDefaultPlatform(['@angular/core', 'rxjs', '@angular/ssr'])).toBe('node');
  });

  it('returns "browser" for non-server deps', () => {
    expect(getDefaultPlatform(['@angular/core', 'rxjs', '@angular/common'])).toBe('browser');
  });

  it('returns "browser" for an empty dep list', () => {
    expect(getDefaultPlatform([])).toBe('browser');
  });

  it('returns "browser" for packages that merely contain a server dep name mid-string', () => {
    // matching is prefix-based (startsWith), so this must not match
    expect(getDefaultPlatform(['my-@angular/ssr-wrapper'])).toBe('browser');
  });
});
