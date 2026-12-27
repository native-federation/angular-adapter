import * as path from 'path';
import type { Metafile } from 'esbuild';

import { bundleInputs } from './bundle-inputs.js';

const ws = path.resolve('/ws');
const metafile = (...inputs: string[]) =>
  ({ inputs: Object.fromEntries(inputs.map(input => [input, {}])), outputs: {} }) as Metafile;

describe('bundleInputs', () => {
  it('returns what esbuild loaded, absolute', () => {
    const absolute = path.resolve('/elsewhere/linked.ts');
    expect(bundleInputs(metafile('src/a.ts', absolute), ws)).toEqual([
      path.join(ws, 'src/a.ts'),
      absolute,
    ]);
  });

  it('leaves out modules of a plugin namespace', () => {
    expect(bundleInputs(metafile('angular:polyfills', 'src/a.ts'), ws)).toEqual([
      path.join(ws, 'src/a.ts'),
    ]);
  });

  // referencedFiles holds the whole TypeScript program, so its scripts say nothing about a bundle.
  it('adds the templates, styles and tsconfigs the compiler read, not its scripts', () => {
    const read = ['a.html', 'a.scss', 'tsconfig.json', 'a.ts', 'b.mts', 'c.d.ts'].map(file =>
      path.join(ws, file)
    );
    expect(bundleInputs(metafile(), ws, read)).toEqual(read.slice(0, 3));
  });

  it('lists a file once', () => {
    const style = path.join(ws, 'a.scss');
    expect(bundleInputs(metafile('a.scss'), ws, [style])).toEqual([style]);
  });

  it('returns nothing without a metafile', () => {
    expect(bundleInputs(undefined, ws)).toEqual([]);
  });
});
