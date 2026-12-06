import { HostTree, type SchematicContext } from '@angular-devkit/schematics';

import updateV4 from './schematic.js';

const V4_CONFIG_IMPORT =
  "import { withNativeFederation, shareAll } from '@angular-architects/native-federation-v4/config';";

describe('update-v4 schematic', () => {
  let tree: HostTree;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    tree = new HostTree();
    tree.create(
      'angular.json',
      JSON.stringify({
        projects: {
          shell: { root: '', sourceRoot: 'src', architect: {} },
        },
      })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runSchematic(context = {} as SchematicContext): Promise<void> {
    await updateV4({ project: 'shell' })(tree, context);
  }

  // build-angular is a peer of the -v4 package, and Yarn doesn't install peers.
  it('adds build-angular to an @angular/build-only workspace and installs', async () => {
    tree.create(
      'package.json',
      JSON.stringify({ devDependencies: { '@angular/build': '^21.2.5' } })
    );
    const addTask = vi.fn();

    await runSchematic({ addTask } as never);

    expect(JSON.parse(tree.readText('package.json')).devDependencies).toHaveProperty(
      '@angular-devkit/build-angular',
      '^21.2.5'
    );
    expect(addTask).toHaveBeenCalledOnce();
  });

  it("keeps the workspace's indentation and trailing newline in package.json", async () => {
    tree.create(
      'package.json',
      JSON.stringify({ devDependencies: { '@angular/build': '^21.2.5' } }, null, '\t') + '\n'
    );

    await runSchematic({ addTask: vi.fn() } as never);

    const written = tree.readText('package.json');
    expect(written).toMatch(/^\t"devDependencies"/m);
    expect(written.endsWith('}\n')).toBe(true);
  });

  it('leaves package.json alone when build-angular is already there', async () => {
    const original = JSON.stringify({
      devDependencies: { '@angular-devkit/build-angular': '^21.2.5' },
    });
    tree.create('package.json', original);
    const addTask = vi.fn();

    await runSchematic({ addTask } as never);

    expect(tree.readText('package.json')).toBe(original);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('migrates a CJS federation.config.js to ESM with a single -v4 suffix', async () => {
    tree.create(
      'federation.config.js',
      [
        "const { withNativeFederation, shareAll } = require('@angular-architects/native-federation/config');",
        '',
        'module.exports = withNativeFederation({',
        "  name: 'shell',",
        '  shared: {',
        '    ...shareAll({ singleton: true }),',
        '  },',
        '});',
        '',
      ].join('\n')
    );

    await runSchematic();

    expect(tree.exists('federation.config.mjs')).toBe(true);
    const content = tree.readText('federation.config.mjs');
    expect(content).toContain(V4_CONFIG_IMPORT);
    expect(content).not.toContain('native-federation-v4-v4');
    expect(content).toContain('export default withNativeFederation({');
  });

  it('leaves an already-updated v4 require path untouched', async () => {
    tree.create(
      'federation.config.js',
      [
        "const { withNativeFederation, shareAll } = require('@angular-architects/native-federation-v4/config');",
        '',
        'module.exports = withNativeFederation({});',
        '',
      ].join('\n')
    );

    await runSchematic();

    expect(tree.exists('federation.config.mjs')).toBe(true);
    const content = tree.readText('federation.config.mjs');
    expect(content).toContain(V4_CONFIG_IMPORT);
    expect(content).not.toContain('native-federation-v4-v4');
  });
});
