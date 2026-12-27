import { Tree } from '@angular-devkit/schematics';

import type { NormalizedOptions } from './normalize-options.js';
import { updateWorkspaceConfig } from './update-workspace-config.js';

describe('updateWorkspaceConfig', () => {
  // v5 ignores the option and prints a deprecation warning on every build.
  it('does not write cacheExternalArtifacts', () => {
    const projectConfig = {
      architect: {
        build: { builder: '@angular/build:application', options: {} },
        serve: { builder: '@angular/build:dev-server' },
      },
    };
    const workspace = { projects: { mfe1: projectConfig } };
    const tree = Tree.empty();
    tree.create('angular.json', JSON.stringify(workspace));

    updateWorkspaceConfig(
      tree,
      { projectConfig, projectName: 'mfe1', port: 4200 } as unknown as NormalizedOptions,
      workspace,
      'angular.json',
      false,
      'tsconfig.federation.json'
    );

    const written = JSON.parse(tree.readText('angular.json')) as typeof workspace;
    const { build, serve } = written.projects.mfe1.architect;
    expect(build.builder).toBe('@angular-architects/native-federation:build');
    expect(build.options).not.toHaveProperty('cacheExternalArtifacts');
    expect(serve).not.toHaveProperty(['options', 'cacheExternalArtifacts']);
  });
});
