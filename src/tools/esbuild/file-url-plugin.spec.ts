import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createFileUrlPlugin } from './file-url-plugin.js';
import { createNodeModulesEsbuildContext } from './node-modules-bundler.js';

describe('createFileUrlPlugin', () => {
  let root: string;

  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-file-url-')));
    write('logo.svg', '<svg>logo</svg>');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function bundle(source: string, options: esbuild.BuildOptions = {}) {
    write('entry.js', source);
    const loader = options.loader ?? { '.svg': 'file' as const };
    const result = await esbuild.build({
      absWorkingDir: root,
      entryPoints: ['entry.js'],
      outdir: 'out',
      bundle: true,
      format: 'esm',
      write: false,
      metafile: true,
      logLevel: 'silent',
      ...options,
      loader,
      plugins: [createFileUrlPlugin(loader), ...(options.plugins ?? [])],
    });
    const script = result.outputFiles.find(f => f.path.endsWith('entry.js'))!.text;
    const files = result.outputFiles.filter(f => /\.(svg|png)$/.test(f.path));
    return { script, files, metafile: result.metafile };
  }

  // Runs the bundle as if the browser loaded it from `url`.
  async function evaluate(script: string, url: string): Promise<unknown> {
    const code = script.replaceAll('import.meta.url', JSON.stringify(url));
    return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
  }

  it('points an imported file at the folder of the bundle', async () => {
    const { script, files } = await bundle(`export { default } from './logo.svg';`);

    expect(files.map(f => f.text)).toEqual(['<svg>logo</svg>']);
    expect(await evaluate(script, 'https://remote/sub/entry.js?v=1')).toBe(
      `https://remote/sub/${path.basename(files[0]!.path)}`
    );
  });

  it('does so for a dynamic import', async () => {
    const { script, files } = await bundle(`export default (await import('./logo.svg')).default;`);

    expect(await evaluate(script, 'https://remote/entry.js')).toBe(
      `https://remote/${path.basename(files[0]!.path)}`
    );
  });

  // SSR reads the bundles of the host itself from disk, and a page can't load a file: address.
  it('stays relative in a bundle that is read from disk', async () => {
    const { script, files } = await bundle(`export { default } from './logo.svg';`);

    expect(await evaluate(script, 'file:///srv/dist/entry.js')).toBe(
      `./${path.basename(files[0]!.path)}`
    );
  });

  it('leaves out a file that nothing uses', async () => {
    const { script } = await bundle(`import logo from './logo.svg'; export default 1;`);

    expect(script).not.toContain('import.meta.url');
  });

  // Core rebuilds a bundle when one of its inputs changes.
  it('keeps the file among the inputs', async () => {
    const { metafile } = await bundle(`export { default } from './logo.svg';`);

    expect(Object.keys(metafile.inputs)).toContain('logo.svg');
  });

  it('leaves an extension with another loader alone', async () => {
    const { script } = await bundle(`export { default } from './logo.svg';`, {
      loader: { '.svg': 'text' },
    });

    expect(await evaluate(script, 'https://remote/entry.js')).toBe('<svg>logo</svg>');
  });

  // The value of a require() is the string itself, and of a url() no JavaScript at all.
  it('leaves require() and stylesheets to esbuild', async () => {
    write('style.css', `a { background: url('./logo.svg') }`);
    const { script, files } = await bundle(
      `import './style.css'; export default require('./logo.svg');`
    );

    expect(await evaluate(script, 'https://remote/entry.js')).toBe(
      `./${path.basename(files[0]!.path)}`
    );
  });

  it('keeps a file external that a custom plugin made external', async () => {
    const plugin: esbuild.Plugin = {
      name: 'custom',
      setup(build) {
        build.onResolve({ filter: /logo/ }, args => ({ path: args.path, external: true }));
      },
    };

    const { script } = await bundle(`export { default } from './logo.svg';`, { plugins: [plugin] });

    expect(script).toContain('"./logo.svg"');
  });

  it('reports a file that does not exist', async () => {
    await expect(bundle(`export { default } from './missing.svg';`)).rejects.toThrow(
      'Could not resolve "./missing.svg"'
    );
  });

  // `100%.svg` would give a malformed address.
  it('names the file by its hash in a shared bundle, and resolves it', async () => {
    write('100%.svg', '<svg>odd</svg>');
    write('entry.js', `export { default } from './100%.svg';`);
    const { ctx } = await createNodeModulesEsbuildContext(
      {
        context: { workspaceRoot: root },
        entryPoints: [{ fileName: path.join(root, 'entry.js'), outName: 'entry.js' }],
        bareImports: [],
        outdir: path.join(root, 'out'),
        cacheDir: path.join(root, 'cache'),
        chunks: false,
        platform: 'browser',
      } as never,
      {
        target: ['es2022'],
        sourcemap: false,
        plugins: [],
        loader: { '.svg': 'file' },
        script: {
          optimize: false,
          allowMangle: true,
          zoneless: false,
          conditions: ['es2020', 'module'],
          sourcesContent: undefined,
        },
      }
    );

    try {
      const { outputFiles } = await ctx.rebuild();
      const file = path.basename(outputFiles!.find(f => f.path.endsWith('.svg'))!.path);
      const script = outputFiles!.find(f => f.path.endsWith('.js'))!.text;

      expect(file).toMatch(/^[A-Z0-9]+\.svg$/);
      expect(await evaluate(script, 'https://remote/entry.js')).toBe(`https://remote/${file}`);
    } finally {
      await ctx.dispose();
    }
  });
});
