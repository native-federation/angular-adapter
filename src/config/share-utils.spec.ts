import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { withNativeFederation } from '../config.js';
import { autoShareScope, fromPackageJson } from './share-utils.js';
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

  // Only the server imports them, and they need Node.js.
  it('leaves out the server packages of an app with SSR', async () => {
    declare({
      '@angular/core': '^22.0.0',
      '@angular/ssr': '^22.0.0',
      '@angular/platform-server': '^22.0.0',
      express: '^5.0.0',
    });

    expect(Object.keys(await packagesOf(fromPackageJson('package.json')))).toEqual([
      '@angular/core',
    ]);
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

  // #201: browsers load these bundles too, and a Node build of a library may not run there.
  it('builds for the browser in an app with SSR', () => {
    declare({ '@angular/ssr': '^22.0.0', '@angular/platform-server': '^22.0.0' });
    expect(platformOf({ shared: fromPackageJson('package.json') })).toBe('browser');
  });

  it('keeps a configured platform', () => {
    expect(platformOf({ platform: 'node', shared: fromPackageJson('package.json') })).toBe('node');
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
