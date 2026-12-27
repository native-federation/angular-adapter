import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as esbuild from 'esbuild';

import { classifyOutputs } from './bundle-outputs.js';

// Real esbuild builds: the metafile's shape is what these depend on.
describe('classifyOutputs', () => {
  let ws: string;

  beforeEach(() => {
    ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-bundle-outputs-')));
  });

  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  const write = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(ws, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  };

  // Returns the kinds by file name, a hash in it replaced by `*`.
  async function classify(entryPoints: { fileName: string; outName: string }[]) {
    const { metafile } = await esbuild.build({
      absWorkingDir: ws,
      entryPoints: entryPoints.map(ep => ({
        in: path.resolve(ws, ep.fileName),
        out: path.parse(ep.outName).name,
      })),
      outdir: 'dist',
      bundle: true,
      splitting: true,
      format: 'esm',
      sourcemap: true,
      metafile: true,
      write: false,
      logLevel: 'silent',
    });
    const kinds = classifyOutputs(metafile, entryPoints, ws);
    return Object.fromEntries(
      Object.keys(metafile.outputs).map(output => [
        path.basename(output).replace(/-[A-Z0-9]{8}/, '-*'),
        kinds.get(path.resolve(ws, output)),
      ])
    );
  }

  it('tells the entries, a shared chunk and the source maps apart', async () => {
    write({
      'shared.ts': 'export const shared = {};',
      'a.ts': `export { shared } from './shared';`,
      'b.ts': `export { shared } from './shared';`,
    });

    expect(
      await classify([
        { fileName: 'a.ts', outName: 'a.js' },
        { fileName: 'b.ts', outName: 'b.js' },
      ])
    ).toEqual({
      'a.js': { entry: 'a.js' },
      'a.js.map': undefined,
      'b.js': { entry: 'b.js' },
      'b.js.map': undefined,
      'chunk-*.js': 'chunk',
      'chunk-*.js.map': undefined,
    });
  });

  // A lazy module carries an entryPoint in the metafile too, and its output may have the name of
  // an entry in another folder.
  it('does not take a lazily imported module for the entry of the same name', () => {
    const outputs = {
      'dist/main.js': {
        entryPoint: 'main.ts',
        imports: [{ path: 'dist/lazy/routes.js', kind: 'dynamic-import' }],
      },
      'dist/lazy/routes.js': { entryPoint: 'lazy/routes.ts', imports: [] },
      'dist/routes.js': { entryPoint: 'routes.ts', imports: [] },
    };
    const kinds = classifyOutputs(
      { inputs: {}, outputs } as unknown as esbuild.Metafile,
      [
        { fileName: 'main.ts', outName: 'main.js' },
        { fileName: 'routes.ts', outName: 'routes.js' },
      ],
      ws
    );

    expect(kinds.get(path.join(ws, 'dist/lazy/routes.js'))).toBe('chunk');
    expect(kinds.get(path.join(ws, 'dist/routes.js'))).toEqual({ entry: 'routes.js' });
  });

  it('leaves the stylesheet an entry imports unclassified', async () => {
    write({ 'a.ts': `import './a.css'; export {};`, 'a.css': 'p { color: red; }' });

    expect(await classify([{ fileName: 'a.ts', outName: 'a.js' }])).toMatchObject({
      'a.js': { entry: 'a.js' },
      'a.css': undefined,
    });
  });

  it('matches an entry point reached through a symlink', async () => {
    write({ 'real/a.ts': 'export const a = 1;' });
    fs.symlinkSync(path.join(ws, 'real'), path.join(ws, 'linked'), 'junction');

    expect(await classify([{ fileName: 'linked/a.ts', outName: 'a.js' }])).toMatchObject({
      'a.js': { entry: 'a.js' },
    });
  });
});
