import { SchematicsException, type SchematicContext, type Tree } from '@angular-devkit/schematics';
// Devkit 21 has no exports map, so Node ESM needs the file, not the directory (#217).
import { NodePackageInstallTask } from '@angular-devkit/schematics/tasks/index.js';

type DependencyType = 'dependencies' | 'devDependencies';
export type PackageJson = Partial<Record<DependencyType, Record<string, string>>>;

export type DependencyOptions = {
  ssr: boolean;
  webcomponent: boolean;
};

// The builder imports build-angular's dev-server options, and @angular/build doesn't depend on it.
// It's a peer, which Yarn doesn't install on its own.
export function addBuildAngular(packageJson: PackageJson): boolean {
  const name = '@angular-devkit/build-angular';
  if (packageJson.dependencies?.[name] || packageJson.devDependencies?.[name]) {
    return false;
  }
  const buildRange =
    packageJson.dependencies?.['@angular/build'] ?? packageJson.devDependencies?.['@angular/build'];
  // Protocols like catalog: or workspace:* only resolve for the package that declares them.
  (packageJson.devDependencies ??= {})[name] =
    buildRange && /^[\^~]?\d/.test(buildRange) ? buildRange : '~21.2.0';
  return true;
}

export function addDependencies(
  tree: Tree,
  context: SchematicContext,
  { ssr, webcomponent }: DependencyOptions
): void {
  const packageJson = (tree.readJson('package.json') as PackageJson) ?? {};

  function addDependency(
    type: DependencyType,
    name: string,
    version: string,
    overwrite = false
  ): void {
    const deps = (packageJson[type] ??= {});
    if (overwrite || !deps[name]) {
      deps[name] = version;
    }
  }

  addBuildAngular(packageJson);

  addDependency('dependencies', 'es-module-shims', '^2.8.0');

  addDependency('devDependencies', '@softarc/native-federation-orchestrator', '^4.10.0', true);

  if (ssr) {
    console.log('SSR detected ...');
    console.log('Activating CORS ...');

    addDependency('dependencies', 'cors', '^2.8.5');
  }

  if (webcomponent) {
    // @angular/elements ships in lockstep with the framework, so it has to track
    // whatever @angular/core the workspace is already on.
    const angularVersion =
      packageJson.dependencies?.['@angular/core'] ??
      packageJson.devDependencies?.['@angular/core'];

    if (!angularVersion) {
      throw new SchematicsException(
        '--webcomponent requires @angular/elements, but @angular/core is not a ' +
          'dependency of this workspace.'
      );
    }

    addDependency('dependencies', '@angular/elements', angularVersion);
  }

  tree.overwrite('package.json', JSON.stringify(packageJson, null, 2));

  context.addTask(new NodePackageInstallTask());
}
