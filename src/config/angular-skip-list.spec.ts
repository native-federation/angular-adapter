import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { PackageJsonDependenciesBuilder } from '@softarc/native-federation/config';

import { angularPresetSteps, installedFrom, NG_SKIP_LIST } from './angular-skip-list.js';

const isMissing = () => false;
const isInstalled = () => true;

// Runs the steps on a builder that only records what each package gets excluded.
function excluded(declared: string[], installed: (name: string) => boolean) {
  const result: Record<string, string[]> = {};
  const builder = {
    skip: () => builder,
    patch(names: string[], { secondaries }: { secondaries: { exclude: string[] } }) {
      for (const name of names) (result[name] ??= []).push(...secondaries.exclude);
      return builder;
    },
  };
  for (const step of angularPresetSteps(declared, installed)) {
    step(builder as unknown as PackageJsonDependenciesBuilder);
  }
  return result;
}

describe('angularPresetSteps', () => {
  it('skips the build-time packages first', () => {
    const skip = vi.fn();
    angularPresetSteps([], isInstalled)[0]!({ skip } as never);
    expect(skip).toHaveBeenCalledExactlyOnceWith(NG_SKIP_LIST);
  });

  it('excludes the testing entry points of declared @angular packages only', () => {
    const result = excluded(['@angular/core', 'rxjs'], isInstalled);
    expect(Object.keys(result)).toEqual(['@angular/core']);
    expect(result['@angular/core']).toEqual(expect.arrayContaining(['testing', '*/testing']));
  });

  it('excludes the platform-browser animations when @angular/animations is missing', () => {
    expect(excluded(['@angular/platform-browser'], isMissing)['@angular/platform-browser']).toEqual(
      expect.arrayContaining(['animations', 'animations/*'])
    );
  });

  it('excludes the upgrade entry points when @angular/upgrade is missing', () => {
    const result = excluded(['@angular/router', '@angular/common'], isMissing);
    expect(result['@angular/router']).toContain('upgrade');
    expect(result['@angular/common']).toContain('upgrade');
  });

  // Excluding them here would leave a bare import nothing publishes, failing at runtime (#187).
  it('keeps the entry points whose optional peer is installed', () => {
    const declared = ['@angular/platform-browser', '@angular/router', '@angular/common'];
    const paths = Object.values(excluded(declared, isInstalled)).flat();
    expect(paths).not.toContain('animations');
    expect(paths).not.toContain('upgrade');
  });

  // Core throws for a patch that names a package the dependencies lack.
  it('patches nothing that is not declared', () => {
    expect(excluded([], isMissing)).toEqual({});
  });
});

describe('installedFrom', () => {
  let workspace: string;

  const install = (name: string, manifest: object = {}) => {
    const dir = path.join(workspace, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, ...manifest }));
  };

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), 'nf-skip-list-'));
  });

  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  it('tells an installed package from a missing one', () => {
    install('@angular/animations');
    const installed = installedFrom(workspace);
    expect(installed('@angular/animations')).toBe(true);
    expect(installed('@angular/upgrade')).toBe(false);
  });

  it('finds a package whose exports hide its package.json', () => {
    install('closed', { exports: { '.': './index.js' } });
    expect(installedFrom(workspace)('closed')).toBe(true);
  });

  it('looks each package up once', () => {
    const installed = installedFrom(workspace);
    expect(installed('@angular/animations')).toBe(false);
    install('@angular/animations');
    expect(installed('@angular/animations')).toBe(false);
  });
});
