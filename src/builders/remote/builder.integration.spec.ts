import type { BuilderContext, BuilderOutput } from '@angular-devkit/architect';
import { type JsonObject, schema } from '@angular-devkit/core';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';

import { runBuilder } from '../build/builder.js';
import type { NfBuilderSchema } from '../build/schema.js';
import { runRemoteBuilder } from './builder.js';
import type { NfRemoteBuilderSchema } from './schema.js';

// Real builds of a small workspace, which the mocks in builder.spec.ts cannot cover.
// Each fixture part exercises an option the remote builder has to forward itself: the mapped lib
// (tsconfig paths), environment.ts (fileReplacements), theme-user.scss (includePaths), the inline
// styles (inlineStyleLanguage), FLAG (define) and the async method (polyfills: with Zone.js,
// async/await is downleveled).
const fixture: Record<string, string> = {
  'package.json': JSON.stringify({
    version: '1.0.0',
    type: 'module',
    dependencies: { '@angular/core': '*' },
    imports: {
      '#mode': {
        production: './libs/mode/production.ts',
        development: './libs/mode/development.ts',
        default: './libs/mode/default.ts',
      },
    },
  }),
  'libs/mode/production.ts': `export const mode = 'mode-production';`,
  'libs/mode/development.ts': `export const mode = 'mode-development';`,
  'libs/mode/default.ts': `export const mode = 'mode-default';`,
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      target: 'ES2022',
      module: 'preserve',
      moduleResolution: 'bundler',
      experimentalDecorators: true,
      skipLibCheck: true,
      lib: ['ES2022', 'DOM'],
      types: [],
      paths: { '@ws/ui': ['./libs/ui/index.ts'] },
    },
    angularCompilerOptions: { strictTemplates: true },
  }),
  'libs/ui/index.ts': `export const label = 'from-lib';`,
  'styles/_theme.scss': '$color: rgb(1, 2, 3);',
  'mfe/tsconfig.app.json': JSON.stringify({ extends: '../tsconfig.json', files: ['src/main.ts'] }),
  'mfe/tsconfig.federation.json': JSON.stringify({ extends: '../tsconfig.json', files: [] }),
  // The adapter's own ./config export points at built files, so this uses core's.
  // Not the default path, so a builder that drops federationConfigPath fails.
  'mfe/config/federation.mjs': `
    import { fromTsConfig, withNativeFederation } from '@softarc/native-federation/config';
    export default withNativeFederation({
      name: 'mfe',
      exposes: { './Cmp': './mfe/src/cmp.ts', './Extra': './mfe/src/extra.ts' },
      shared: {
        packages: {
          '@angular/core': { singleton: true, strictVersion: true, secondaries: { prune: false } },
        },
      },
      sharedMappings: fromTsConfig('tsconfig.json'),
      features: { integrityHashes: true },
    });`,
  'mfe/public/first.txt': 'first asset',
  'mfe/src/index.html': '<html><head></head><body></body></html>',
  'mfe/src/main.ts': `import('./cmp');`,
  'mfe/src/polyfills.js': '',
  'mfe/src/environment.ts': `export const environment = 'env-default';`,
  'mfe/src/environment.prod.ts': `export const environment = 'env-replaced';`,
  // Shares environment.ts with cmp.ts, so esbuild splits off a chunk.
  'mfe/src/extra.ts': `export { environment } from './environment';`,
  'mfe/src/cmp.html': '<p>{{ text }}</p>',
  // Not cmp.scss: its source map would share the name cmp.css.map with the inline styles' map.
  'mfe/src/theme-user.scss': `@use 'theme'; p { color: theme.$color; }`,
  'mfe/src/cmp.ts': `
    import { Component } from '@angular/core';
    import { label } from '@ws/ui';
    import { environment } from './environment';
    import { mode } from '#mode';
    declare const FLAG: string;
    @Component({
      selector: 'x-cmp',
      templateUrl: './cmp.html',
      styleUrl: './theme-user.scss',
      styles: '$gap: 7px; p { b { margin: $gap; } }',
    })
    export class Cmp {
      text = label + environment + FLAG + mode;
      async load() { await Promise.resolve(); }
    }`,
};

// The partially compiled form in which ng-packagr ships a component.
const partialComponent = `
  import * as i0 from '@angular/core';
  export class Ui {
    static ɵfac = i0.ɵɵngDeclareFactory({
      minVersion: '12.0.0', version: '22.0.0', ngImport: i0, type: Ui,
      deps: [], target: i0.ɵɵFactoryTarget.Component,
    });
    static ɵcmp = i0.ɵɵngDeclareComponent({
      minVersion: '14.0.0', version: '22.0.0', ngImport: i0, type: Ui,
      isStandalone: true, selector: 'x-ui', template: '<p>from-built-lib</p>', isInline: true,
    });
  }`;

const remoteOptions = {
  projectName: 'mfe',
  tsConfig: 'mfe/tsconfig.federation.json',
  federationConfigPath: 'config/federation.mjs',
  outputPath: 'dist/remote',
  cachePath: '.cache/remote',
  rebuildDelay: 50,
  assets: [{ glob: '**/*', input: 'mfe/public' }],
  polyfills: ['mfe/src/polyfills.js'],
  fileReplacements: [
    { replace: 'mfe/src/environment.ts', with: 'mfe/src/environment.prod.ts' },
  ],
  stylePreprocessorOptions: { includePaths: ['styles'] },
  inlineStyleLanguage: 'scss' as const,
  define: { FLAG: '"flag-defined"' },
};

// What build emits for Angular's own application, next to the federation artifacts.
const APPLICATION_FILE = /^(index\.html|(main|polyfills|chunk-\w+)\.js(\.map)?)$/;

const require = createRequire(import.meta.url);
const applicationSchema = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(require.resolve('@angular/build/package.json')),
      'src/builders/application/schema.json'
    ),
    'utf8'
  )
);

// Fills in defaults as the CLI does for our builders, such as [] for an unset list.
async function validateApplicationOptions(options: JsonObject) {
  const registry = new schema.CoreSchemaRegistry();
  registry.addPostTransform(schema.transforms.addUndefinedDefaults);
  const { data, success, errors } = await (await registry.compile(applicationSchema))(options);
  if (!success) throw new Error(JSON.stringify(errors));
  return data;
}

// Not concurrent: both builders register their adapter globally through setBuildAdapter.
describe('runRemoteBuilder with real builds', { timeout: 60_000 }, () => {
  let workspaceRoot: string;

  const write = (file: string, content: string) => {
    const target = path.join(workspaceRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };

  const linkPackage = (name: string) => {
    const link = path.join(workspaceRoot, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.resolve('node_modules', name)), link, 'junction');
  };

  // Outside the repo's node_modules, where Angular would not compile the sources.
  beforeEach(() => {
    workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-remote-spec-')));
    for (const [file, content] of Object.entries(fixture)) write(file, content);
    ['@angular/core', '@softarc/native-federation', 'typescript'].forEach(linkPackage);
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const createContext = (targetOptions: object = {}) =>
    ({
      workspaceRoot,
      target: { project: 'mfe', target: 'build' },
      builder: { builderName: 'native-federation' },
      logger: { info() {}, warn: console.warn, error: console.error },
      getProjectMetadata: async () => ({ root: 'mfe', sourceRoot: 'mfe/src' }),
      getTargetOptions: async () => targetOptions,
      getBuilderNameForTarget: async () => '@angular/build:application',
      validateOptions: validateApplicationOptions,
      addTeardown() {},
    }) as unknown as BuilderContext;

  const runRemote = (overrides: Partial<NfRemoteBuilderSchema> = {}) =>
    runRemoteBuilder(
      { ...remoteOptions, ...overrides } as NfRemoteBuilderSchema,
      createContext()
    );

  // Maps @ws/ui to a folder as ng-packagr writes it, instead of to the library's source.
  const mapBuiltLibrary = (code: string) => {
    const tsConfig = JSON.parse(
      fs.readFileSync(path.join(workspaceRoot, 'tsconfig.json'), 'utf8')
    );
    tsConfig.compilerOptions.paths = { '@ws/ui': ['./dist/ui'] };
    write('tsconfig.json', JSON.stringify(tsConfig));
    write(
      'dist/ui/package.json',
      JSON.stringify({
        name: '@ws/ui',
        version: '2.0.0',
        module: 'fesm2022/ui.mjs',
        typings: 'index.d.ts',
      })
    );
    write('dist/ui/index.d.ts', 'export declare const label: string;');
    write('dist/ui/fesm2022/ui.mjs', code);
  };

  const allowJs = () =>
    write(
      'mfe/tsconfig.federation.json',
      JSON.stringify({
        extends: '../tsconfig.json',
        files: [],
        compilerOptions: { allowJs: true },
      })
    );

  const collect = async (run: AsyncIterable<BuilderOutput>) => {
    const successes: boolean[] = [];
    for await (const { success } of run) successes.push(success);
    return successes;
  };

  const remoteOutput = (file: string) =>
    path.join(workspaceRoot, 'dist/remote/browser', file);

  const readRemoteEntry = () =>
    JSON.parse(fs.readFileSync(remoteOutput('remoteEntry.json'), 'utf8'));

  const findSharedLibrary = () =>
    readRemoteEntry().shared.find(
      (entry: { packageName: string }) => entry.packageName === '@ws/ui'
    );

  const readExposedModule = () => {
    const remoteEntry = readRemoteEntry();
    return fs.readFileSync(remoteOutput(remoteEntry.exposes[0].outFileName), 'utf8');
  };

  it.each([
    { setup: 'dev-like', sourceMap: true, optimization: false },
    { setup: 'prod-like', sourceMap: false, optimization: true },
  ])('emits the same files as the build builder ($setup)', async ({ sourceMap, optimization }) => {
    const buildContext = createContext({
      browser: 'mfe/src/main.ts',
      index: 'mfe/src/index.html',
      tsConfig: 'mfe/tsconfig.app.json',
      outputPath: 'dist/build',
      progress: false,
      sourceMap,
      optimization,
      assets: remoteOptions.assets,
      polyfills: remoteOptions.polyfills,
      fileReplacements: remoteOptions.fileReplacements,
      stylePreprocessorOptions: remoteOptions.stylePreprocessorOptions,
      inlineStyleLanguage: remoteOptions.inlineStyleLanguage,
      define: remoteOptions.define,
    });
    const buildOptions = {
      projectName: 'mfe',
      target: 'mfe:esbuild:production',
      tsConfig: remoteOptions.tsConfig,
      federationConfigPath: remoteOptions.federationConfigPath,
      cachePath: '.cache/build',
    } as NfBuilderSchema;

    expect(await collect(runRemote({ sourceMap, optimization }))).toEqual([true]);
    expect(await collect(runBuilder(buildOptions, buildContext))).toEqual([true]);

    const buildOutput = path.join(workspaceRoot, 'dist/build/browser');
    const remoteFiles = fs.readdirSync(remoteOutput(''));
    const buildFiles = fs.readdirSync(buildOutput);
    const missing = buildFiles.filter(
      file => !remoteFiles.includes(file) && !APPLICATION_FILE.test(file)
    );
    const differing = remoteFiles.filter(
      file =>
        !buildFiles.includes(file) ||
        !fs.readFileSync(remoteOutput(file)).equals(fs.readFileSync(path.join(buildOutput, file)))
    );

    // All of build's scripts, so the application's own bundles count too.
    const modes = buildFiles
      .filter(file => file.endsWith('.js'))
      .flatMap(file => fs.readFileSync(path.join(buildOutput, file), 'utf8').match(/mode-\w+/g) ?? []);
    expect(new Set(modes)).toEqual(new Set([optimization ? 'mode-production' : 'mode-development']));
    expect(readExposedModule()).toContain('flag-defined');
    // APPLICATION_FILE also matches these, so it would hide a missing one.
    const chunks = Object.values<{ other?: string[] }>(readRemoteEntry().chunks).flatMap(c => c.other ?? []);
    expect(chunks).not.toEqual([]);
    expect(remoteFiles).toEqual(expect.arrayContaining(chunks));
    expect(missing).toEqual([]);
    expect(differing).toEqual([]);
  });

  it('reports a failed one-shot build', async () => {
    // Shows that the broken template is what fails the second run, not the fixture.
    expect(await collect(runRemote())).toEqual([true]);

    write('mfe/src/cmp.html', '<p>{{ missing }}</p>');

    expect(await collect(runRemote())).toEqual([false]);
  });

  // What a library built with ng-packagr ships, so its tsconfig lists no file at all.
  it('links a partially compiled JavaScript entry that is the only one', async () => {
    write(
      'mfe/config/federation.mjs',
      `
      import { withNativeFederation } from '@softarc/native-federation/config';
      export default withNativeFederation({
        name: 'mfe',
        exposes: { './Ui': './dist/ui/fesm2022/ui.mjs' },
        shared: { packages: { '@angular/core': { singleton: true, strictVersion: true } } },
      });`
    );
    write('dist/ui/fesm2022/ui.mjs', partialComponent);

    expect(await collect(runRemote())).toEqual([true]);

    const exposed = readExposedModule();
    expect(exposed).toContain('from-built-lib');
    expect(exposed).toContain('defineComponent');
    expect(exposed).not.toContain('ngDeclare');
  });

  it('shares a mapped library from the built file its package.json names', async () => {
    mapBuiltLibrary(`export const label = 'from-built-lib';`);

    expect(await collect(runRemote())).toEqual([true]);

    const shared = findSharedLibrary();
    expect(shared).toMatchObject({ version: '2.0.0' });
    const code = fs.readFileSync(remoteOutput(shared.entries['@ws/ui']), 'utf8');
    expect(code).toContain('from-built-lib');

    const exposed = readExposedModule();
    expect(exposed).not.toContain('from-built-lib');
    expect(exposed).toMatch(/from\s*["']@ws\/ui["']/);
  });

  // As a root file of the program, TypeScript would emit it without linking it.
  it('links a mapped, partially compiled library with allowJs', async () => {
    allowJs();
    mapBuiltLibrary(`${partialComponent}\nexport const label = 'from-built-lib';`);

    expect(await collect(runRemote())).toEqual([true]);

    const shared = findSharedLibrary();
    const code = fs.readFileSync(remoteOutput(shared.entries['@ws/ui']), 'utf8');
    expect(code).toContain('defineComponent');
    expect(code).not.toContain('ngDeclare');
  });

  // cmp.ts reaches the program only through the JavaScript file that imports it.
  it('compiles a component that a JavaScript expose imports with allowJs', async () => {
    allowJs();
    write('mfe/src/hand-written.js', `export { Cmp } from './cmp';`);
    write(
      'mfe/config/federation.mjs',
      fixture['mfe/config/federation.mjs']!.replace('src/cmp.ts', 'src/hand-written.js')
    );

    expect(await collect(runRemote())).toEqual([true]);

    const exposed = readExposedModule();
    expect(exposed).toContain('flag-defined');
    expect(exposed).toContain('defineComponent');
  });

  describe('with images in component styles', () => {
    const componentWithLogo = (name: string, prelude = '') => `
      import { Component } from '@angular/core';
      ${prelude}
      @Component({
        selector: 'x-${name.toLowerCase()}',
        template: '',
        styleUrl: './logo.css',
      })
      export class ${name} {}`;

    const writeLogo = (folder: string, name: string) => {
      write(`${folder}/logo.svg`, `<svg>${name}</svg>`);
      write(`${folder}/logo.css`, `a { background: url('./logo.svg') }`);
    };

    beforeEach(() => {
      for (const name of ['One', 'Two']) {
        write(`mfe/src/${name}/cmp.ts`, componentWithLogo(name));
        writeLogo(`mfe/src/${name}`, name);
      }
      writeLogo('libs/ui', 'Lib');
      write('libs/ui/index.ts', `${componentWithLogo('Lib')}\nexport const label = 'from-lib';`);
      write(
        'mfe/config/federation.mjs',
        fixture['mfe/config/federation.mjs']!.replace(
          'exposes: {',
          `exposes: { './One': './mfe/src/One/cmp.ts', './Two': './mfe/src/Two/cmp.ts',`
        )
      );
    });

    const readImages = (outFileName: string) => {
      const code = fs.readFileSync(remoteOutput(outFileName), 'utf8');
      // The call is what makes the address absolute; its name depends on minification.
      const names = [...code.matchAll(/\w+\(["'`][^"'`]*nf-style-assets:\/([^)"']+)/g)].map(m => m[1]!);
      return [...new Set(names)].map(name => fs.readFileSync(remoteOutput(name), 'utf8'));
    };

    const readAllImages = () => {
      const { exposes } = readRemoteEntry();
      const exposed = (key: string) =>
        exposes.find((expose: { key: string }) => expose.key === key).outFileName;
      return [exposed('./One'), exposed('./Two'), findSharedLibrary().entries['@ws/ui']].map(
        readImages
      );
    };

    it.each([false, true])(
      'gives each component its own image, next to the bundle (optimization: %s)',
      async optimization => {
        expect(await collect(runRemote({ optimization }))).toEqual([true]);

        expect(readAllImages()).toEqual([
          ['<svg>One</svg>'],
          ['<svg>Two</svg>'],
          ['<svg>Lib</svg>'],
        ]);
      }
    );

    // The default in a new workspace. Angular's plugin then emits TypeScript instead of JavaScript.
    it('also with isolatedModules', async () => {
      const tsConfig = JSON.parse(fixture['tsconfig.json']!);
      tsConfig.compilerOptions.isolatedModules = true;
      write('tsconfig.json', JSON.stringify(tsConfig));
      write(
        'mfe/src/One/cmp.ts',
        componentWithLogo('One', 'export const id = <T>(value: T): T => value;')
      );

      expect(await collect(runRemote())).toEqual([true]);

      expect(readAllImages()).toEqual([
        ['<svg>One</svg>'],
        ['<svg>Two</svg>'],
        ['<svg>Lib</svg>'],
      ]);
    });
  });

  it.each([false, true])(
    'resolves an image that an exposed module imports (optimization: %s)',
    async optimization => {
      write('mfe/src/red.svg', '<svg>Red</svg>');
      write(
        'mfe/src/extra.ts',
        `// @ts-expect-error The fixture has no typings for images.
        import red from './red.svg';
        export const image: string = red;`
      );

      expect(await collect(runRemote({ optimization, loader: { '.svg': 'file' } }))).toEqual([true]);

      const { exposes } = readRemoteEntry();
      const extra = exposes.find((expose: { key: string }) => expose.key === './Extra').outFileName;
      // Next to its chunks, as if the browser had loaded it from there.
      fs.writeFileSync(
        remoteOutput('extra-on-remote.mjs'),
        fs
          .readFileSync(remoteOutput(extra), 'utf8')
          .replaceAll('import.meta.url', '"https://remote/sub/Extra.js"')
      );
      const { image } = await import(pathToFileURL(remoteOutput('extra-on-remote.mjs')).href);
      expect(image).toMatch(/^https:\/\/remote\/sub\/[A-Z0-9]+\.svg$/);
      expect(fs.readFileSync(remoteOutput(path.posix.basename(image)), 'utf8')).toBe('<svg>Red</svg>');
    }
  );

  it('fails the first build on a name the shared file does not export', async () => {
    // The typings still declare `label`, so TypeScript passes and only core can notice.
    mapBuiltLibrary(`export const renamed = 'from-built-lib';`);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => errorSpy.mockRestore());

    expect(await collect(runRemote())).toEqual([false]);

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.stringMatching(/^'@ws\/ui' has no export 'label' \(imported by '.+\.js'\)\./)
    );
  });

  describe('in watch mode', () => {
    let run: AsyncIterator<BuilderOutput>;

    beforeEach(async () => {
      run = runRemote({ watch: true })[Symbol.asyncIterator]();
      expect((await run.next()).value).toEqual({ success: true });
    }, 60_000);

    // return() waits for a pending next(), which never settles when a save goes unnoticed.
    afterEach(async () => {
      await Promise.race([run.return?.(), delay(5_000, undefined, { ref: false })]);
    });

    // Late events for the new fixture can cause a rebuild of their own, so the first result after a
    // save isn't always the save's.
    const nextUntil = async (isDone: (result: BuilderOutput) => boolean) => {
      let result: IteratorResult<BuilderOutput>;
      do {
        result = await run.next();
        if (result.done) throw new Error('The watch run ended');
      } while (!isDone(result.value));
    };

    const saveUntil = (
      file: string,
      content: string,
      isDone: (result: BuilderOutput) => boolean
    ) => {
      write(file, content);
      return nextUntil(isDone);
    };

    it('recovers from a broken template', async () => {
      await saveUntil('mfe/src/cmp.html', '<p>edited</p>', () =>
        readExposedModule().includes('edited')
      );
      await saveUntil('mfe/src/cmp.html', '<p>{{ missing }}</p>', result => !result.success);
      await saveUntil(
        'mfe/src/cmp.html',
        '<p>fixed</p>',
        result => result.success && readExposedModule().includes('fixed')
      );
    });

    it('copies an added asset, and removes it once deleted', async () => {
      await saveUntil('mfe/public/added.txt', 'added asset', () =>
        fs.existsSync(remoteOutput('added.txt'))
      );
      expect(fs.readFileSync(remoteOutput('added.txt'), 'utf8')).toBe('added asset');

      fs.rmSync(path.join(workspaceRoot, 'mfe/public/added.txt'));
      await nextUntil(() => !fs.existsSync(remoteOutput('added.txt')));
    });
  });
});
