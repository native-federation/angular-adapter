import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Plugin } from 'esbuild';

import { createNodeModulesEsbuildContext } from './node-modules-bundler.js';

// The published files of the shared packages, in the shape core 4 gives them.
const PUBLISHED = {
  // module.exports is a function with properties, like lodash and moment.
  callable: `const main = () => 'called';
main.chunk = () => 'chunked';
export default main;
export const chunk = main.chunk;`,
  // Core 4 does not list the names of an __esModule package: module.exports is the default.
  flagged: `const exports = { default: 'the default', named: 'the name' };
Object.defineProperty(exports, '__esModule', { value: true });
export default exports;`,
  esm: `export default () => 'called';
export const other = 'other';`,
  'default-only': `export default () => 'called';`,
  // Names that look like files, as `chart.js` does.
  'dotted.js': `export default () => 'called';`,
  'dotted.cjs': `export default () => 'called';`,
  live: `export default () => 'called';
export let count = 0;
export const increase = () => { count++; };`,
  buffer: `const Buffer = { from: () => 'npm buffer' };
export default { Buffer };
export { Buffer };`,
};

// core's DEFAULT_EXTERNAL_LIST, which it puts first when `ignoreUnusedDeps` is off.
const DEFAULT_EXTERNALS = ['buffer', 'node:buffer', 'fs', 'node:fs'];

describe('require() of a shared package', () => {
  let root: string;

  interface Options {
    extension?: 'js' | 'cjs';
    external?: string[];
    platform?: 'browser' | 'node';
    optimize?: boolean;
    plugins?: Plugin[];
  }

  async function bundle(
    source: string,
    {
      extension = 'js',
      external = Object.keys(PUBLISHED),
      platform = 'browser',
      optimize = false,
      plugins = [],
    }: Options = {}
  ): Promise<{ file: string; text: string }> {
    const fileName = path.join(root, `consumer.${extension}`);
    fs.writeFileSync(fileName, source);
    const { ctx } = await createNodeModulesEsbuildContext(
      {
        context: { workspaceRoot: root },
        entryPoints: [{ fileName, outName: 'consumer.js' }],
        external,
        outdir: path.join(root, 'out'),
        cache: { cachePath: path.join(root, 'cache') },
        hash: false,
        chunks: false,
        platform,
      } as never,
      {
        target: ['es2022'],
        sourcemap: false,
        plugins,
        script: {
          optimize,
          allowMangle: true,
          zoneless: false,
          conditions: ['es2020', 'module'],
          sourcesContent: undefined,
        },
      }
    );

    try {
      const result = await ctx.rebuild();
      const { text } = result.outputFiles!.find(f => f.path.endsWith('.js'))!;
      const file = path.join(root, 'consumer.mjs');
      fs.writeFileSync(file, text);
      return { file, text };
    } finally {
      await ctx.dispose();
    }
  }

  // Vitest and `node -e` give modules a global `require`, which hides the bug; a browser has none.
  function runFile(file: string): unknown {
    const runner = path.join(root, 'runner.mjs');
    fs.writeFileSync(
      runner,
      `import result from ${JSON.stringify(file)}; console.log(JSON.stringify(result));`
    );
    return JSON.parse(execFileSync(process.execPath, [runner], { encoding: 'utf8', stdio: 'pipe' }));
  }

  async function run(source: string, options?: Options): Promise<unknown> {
    return runFile((await bundle(source, options)).file);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-shared-require-'));
    for (const [name, code] of Object.entries(PUBLISHED)) {
      const dir = path.join(root, 'node_modules', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.mjs'), code);
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, exports: './index.mjs' })
      );
    }
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Core gives a package that sets __esModule no names, so they come from the bundle itself.
  it('keeps the named exports of a .cjs package that sets __esModule', async () => {
    const source = `Object.defineProperty(exports, '__esModule', { value: true });
exports.named = require('callable').chunk();
exports.default = 'the default';`;
    const { file } = await bundle(source, { extension: 'cjs' });
    const importer = path.join(root, 'importer.mjs');
    fs.writeFileSync(
      importer,
      `import main, { named } from ${JSON.stringify(file)}; export default [main, named];`
    );

    expect(runFile(importer)).toEqual(['the default', 'chunked']);
  });

  it('keeps the names a .cjs package re-exports from a shared one', async () => {
    const { file } = await bundle(`module.exports = require('esm');`, { extension: 'cjs' });
    const importer = path.join(root, 'importer.mjs');
    fs.writeFileSync(
      importer,
      `import { other } from ${JSON.stringify(file)}; export default other;`
    );

    expect(runFile(importer)).toBe('other');
  });

  describe.each(['js', 'cjs'] as const)('from a .%s file', extension => {
    it.each([false, true])('gives a function that can be called (optimize: %s)', async optimize => {
      const source = `const lib = require('callable'); module.exports = lib() + ' ' + lib.chunk();`;

      expect(await run(source, { extension, optimize })).toBe('called chunked');
    });

    it('gives the default and names of an __esModule package', async () => {
      const source = `const lib = require('flagged');
module.exports = [lib.__esModule, lib.default, lib.named];`;

      expect(await run(source, { extension })).toEqual([true, 'the default', 'the name']);
    });

    it('gives the default and names of an ES module', async () => {
      const source = `const lib = require('esm');
module.exports = [lib.__esModule, lib.default(), lib.other];`;

      expect(await run(source, { extension })).toEqual([true, 'called', 'other']);
    });

    it('sees an export of an ES module change', async () => {
      const source = `const lib = require('live');
const before = lib.count;
lib.increase();
module.exports = [before, lib.count];`;

      expect(await run(source, { extension })).toEqual([0, 1]);
    });

    // Node imports these itself, and adds a `module.exports` name that core's files do not have.
    it.each([
      ['a function', `module.exports = () => 'called';`, `require('installed')()`],
      [
        'an __esModule package',
        `Object.defineProperty(exports, '__esModule', { value: true });
exports.default = () => 'called';`,
        `require('installed').default()`,
      ],
    ])('gives a CommonJS external that Node.js loads: %s', async (_, code, call) => {
      const dir = path.join(root, 'node_modules', 'installed');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.js'), code);
      const options: Options = { extension, platform: 'node', external: ['installed'] };

      expect(await run(`module.exports = ${call};`, options)).toBe('called');
    });

    it('lets a custom plugin resolve the name first', async () => {
      const plugin: Plugin = {
        name: 'custom',
        setup(build) {
          build.onResolve({ filter: /^callable$/ }, () => ({ path: 'x', namespace: 'custom' }));
          build.onLoad({ filter: /.*/, namespace: 'custom' }, () => ({
            contents: `module.exports = () => 'custom';`,
          }));
        },
      };
      const source = `module.exports = require('callable')();`;

      expect(await run(source, { extension, plugins: [plugin] })).toBe('custom');
    });

    // Without a namespace it would also match our own virtual modules, which are not on disk.
    it.each(['callable', 'dotted.js'])('keeps %s from a custom loader of all files', async name => {
      const plugin: Plugin = {
        name: 'custom',
        setup(build) {
          build.onLoad({ filter: /.*/ }, ({ path: file }) => ({
            contents: fs.readFileSync(file, 'utf8'),
          }));
        },
      };
      const source = `module.exports = require('${name}')();`;

      expect(await run(source, { extension, plugins: [plugin] })).toBe('called');
    });

    it.each(['dotted.js', 'dotted.cjs'])('gives a package called %s', async name => {
      expect(await run(`module.exports = require('${name}')();`, { extension })).toBe('called');
    });

    it.each([
      ['module.exports = factory(require("callable"))', 'lib => lib()'],
      ['factory(exports, require("callable"))', '(exports, lib) => { exports.value = lib(); }'],
    ])('gives a UMD file its dependency: %s', async (commonjs, factory) => {
      const source = `(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') { ${commonjs}; }
  else { factory(root.callable); }
})(this, ${factory});`;

      expect(JSON.stringify(await run(source, { extension }))).toContain('called');
    });

    it('drops a slash at the end of the name', async () => {
      const source = `module.exports = require('callable/')();`;

      expect(await run(source, { extension })).toBe('called');
    });

    // What TypeScript and Babel emit for `import lib from 'default-only'`.
    it('gives compiled code the default of an ES module with only a default', async () => {
      const source = `const importDefault = m => (m && m.__esModule ? m : { default: m });
module.exports = importDefault(require('default-only')).default();`;

      expect(await run(source, { extension })).toBe('called');
    });

    // Known limit: it looks the same as a CommonJS package that exports one function.
    it('has no `default` on an ES module with only a default', async () => {
      const source = `const lib = require('default-only'); module.exports = [lib(), typeof lib.default];`;

      expect(await run(source, { extension })).toEqual(['called', 'undefined']);
    });

    it('gives a Node.js built-in in a bundle for node', async () => {
      const source = `module.exports = [require('path').posix.join('a', 'b'), typeof require('events')];`;

      expect(await run(source, { extension, platform: 'node' })).toEqual(['a/b', 'function']);
    });

    it('keeps the npm copy when a slash tells it from an unshared built-in', async () => {
      const dir = path.join(root, 'node_modules', 'punycode');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = 'npm punycode';`);
      const source = `module.exports = require('punycode/');`;

      expect(await run(source, { extension, platform: 'node' })).toBe('npm punycode');
    });

    // isBuiltin() knows it, esbuild does not.
    it('gives a built-in that is newer than the list of esbuild', async () => {
      const source = `module.exports = typeof require('readline/promises').createInterface;`;

      expect(await run(source, { extension, platform: 'node' })).toBe('function');
    });

    // e.g. an optional `react-dom/client`: as an import it would stop the whole file from loading.
    it('leaves an optional subpath that is not shared itself to fail when it is called', async () => {
      const source = `let sub = 'fallback'; try { sub = require('callable/sub'); } catch {}
module.exports = sub;`;

      expect(await run(source, { extension })).toBe('fallback');
    });

    it('leaves a built-in that only core lists to fail when it is called', async () => {
      const source = `let fs; try { fs = require('fs'); } catch {} module.exports = typeof fs;`;
      const external = [...DEFAULT_EXTERNALS, ...Object.keys(PUBLISHED)];
      const { text } = await bundle(source, { extension, external });

      expect(text).not.toMatch(/\bfrom\s*["']fs["']|\bimport\s*["']fs["']/);
      expect(await run(source, { extension, external })).toBe('undefined');
    });

    it('gives a shared package that has the name of a built-in', async () => {
      const source = `module.exports = require('buffer').Buffer.from();`;
      const external = [...DEFAULT_EXTERNALS, ...Object.keys(PUBLISHED)];

      const { text } = await bundle(source, { extension, external });

      expect(text).toMatch(/from\s*["']buffer["']/);
    });
  });

  it('imports a built-in that the user made external', async () => {
    const source = `module.exports = typeof require('node:fs').readFileSync;`;

    expect(await run(source, { external: ['node:fs'] })).toBe('function');
  });

  it('drops the slash of an import too', async () => {
    const { text } = await bundle(`import { Buffer } from 'buffer/'; export default Buffer.from();`);

    expect(text).toMatch(/from\s*"buffer"/);
    expect(text).not.toContain('"buffer/"');
  });

  it.each(['callable/sub', 'callable/*'])('gives a subpath that is shared as %s', async name => {
    const { text } = await bundle(`module.exports = require('callable/sub');`, {
      external: ['callable', name],
    });

    expect(text).toMatch(/from\s*"callable\/sub"/);
  });
});
