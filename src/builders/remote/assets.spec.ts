import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';

import { copyAllAssets, copyChangedAssets, normalizeRemoteAssetEntries } from './assets.js';

// Angular's originals, loaded by absolute file path because the exports map blocks the
// `@angular/build/src/...` specifier (#153). Test-only: used as the reference implementation.
const require = createRequire(import.meta.url);
const angularBuildRoot = path.dirname(require.resolve('@angular/build/package.json'));
const { normalizeAssetPatterns } = require(
  path.join(angularBuildRoot, 'src/utils/normalize-asset-patterns.js')
);
const { resolveAssets } = require(path.join(angularBuildRoot, 'src/utils/resolve-assets.js'));

let ws: string;
let out: string;

function write(rel: string, content = rel): void {
  const file = path.join(ws, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter(d => d.isFile())
    .map(d => path.relative(dir, path.join(d.parentPath, d.name)).split(path.sep).join('/'))
    .sort();
}

beforeEach(() => {
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-assets-')));
  out = path.join(ws, 'dist');
  write('projects/mfe/src/favicon.ico');
  write('projects/mfe/src/assets/logo.svg');
  write('projects/mfe/src/assets/i18n/en.json');
  write('projects/mfe/src/assets/.gitkeep');
  write('projects/mfe/src/assets/.well-known/config');
  write('projects/mfe/src/assets/Thumbs.db');
  write('projects/mfe/public/robots.txt');
  write('projects/mfe/public/nested/a.txt');
  write('projects/mfe/public/nested/.gitkeep');
  write('shared/drafts/wip.txt');
  write('shared/drafts/keep.md');
  write('shared/top.txt');
  write('projects/mfe/README.md');
  write('shared/brand/font.woff2');
  write('shared/brand/skip.tmp');
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
});

// Covers every branch of Angular's normalizer: string file / dir / missing path under sourceRoot,
// under projectRoot, under workspaceRoot, and object patterns with/without output, ignore, flatten.
const patterns = [
  'projects/mfe/src/favicon.ico',
  'projects/mfe/src/assets',
  'projects/mfe/src/does-not-exist',
  'projects/mfe/README.md',
  'shared/brand',
  { glob: '**/*', input: 'projects/mfe/public' },
  { glob: '**/*.txt', input: 'projects/mfe/public', output: 'static', flatten: true },
  { glob: '**/*', input: 'shared/brand', output: '/brand/', ignore: ['*.tmp'] },
  { glob: '**/*', input: 'shared', output: 'sh', ignore: ['drafts', 'brand/'] },
  // Literal glob: 22.3 resolves it with a stat instead of tinyglobby, with the same result.
  { glob: 'robots.txt', input: 'projects/mfe/public', output: 'literal' },
  // Since 22.3 a glob naming a directory no longer expands to its files (65f302c5df).
  { glob: 'nested', input: 'projects/mfe/public', output: 'dir-glob' },
];

describe('normalizeRemoteAssetEntries', () => {
  it('matches @angular/build for every pattern shape', () => {
    const ours = normalizeRemoteAssetEntries(
      structuredClone(patterns),
      ws,
      'projects/mfe',
      'projects/mfe/src'
    );
    const angular = normalizeAssetPatterns(
      structuredClone(patterns),
      ws,
      'projects/mfe',
      'projects/mfe/src'
    );

    expect(ours).toEqual(angular);
  });

  it('defaults sourceRoot to <projectRoot>/src like @angular/build', () => {
    const ours = normalizeRemoteAssetEntries(
      structuredClone(patterns),
      ws,
      'projects/mfe',
      undefined
    );
    const angular = normalizeAssetPatterns(structuredClone(patterns), ws, 'projects/mfe', undefined);

    expect(ours).toEqual(angular);
  });

  it('returns nothing for missing or empty assets', () => {
    expect(normalizeRemoteAssetEntries(undefined, ws, 'p', 'p/src')).toEqual([]);
    expect(normalizeRemoteAssetEntries([], ws, 'p', 'p/src')).toEqual([]);
  });

  it('rejects inputs outside the workspace', () => {
    expect(() => normalizeRemoteAssetEntries(['../outside'], ws, 'p', 'p/src')).toThrow(
      /must be within the workspace root/
    );
    expect(() =>
      normalizeRemoteAssetEntries([{ glob: '*', input: '../outside' }], ws, 'p', 'p/src')
    ).toThrow(/must be within the workspace root/);
  });

  // Before 22.3 Angular matched with `startsWith` and resolved this against sourceRoot
  // (angular/angular-cli 58c30c05f6); kept as a regression test.
  it('resolves a sourceRoot-prefixed sibling against projectRoot', () => {
    write('projects/mfe/src-extra/x.txt');
    const pattern = ['projects/mfe/src-extra/x.txt'];
    const expected = [{ glob: 'x.txt', input: 'projects/mfe/src-extra', output: 'src-extra' }];

    expect(
      normalizeAssetPatterns(structuredClone(pattern), ws, 'projects/mfe', 'projects/mfe/src')
    ).toEqual(expected);
    expect(normalizeRemoteAssetEntries(pattern, ws, 'projects/mfe', 'projects/mfe/src')).toEqual(
      expected
    );
  });

  it('rejects outputs that escape the output path', () => {
    expect(() =>
      normalizeRemoteAssetEntries([{ glob: '*', input: 'shared', output: '../up' }], ws, 'p', 'p/src')
    ).toThrow(/outside of the output path/);
  });
});

describe('copyAllAssets', () => {
  it('copies the same files to the same destinations as @angular/build resolves', async () => {
    const entries = normalizeRemoteAssetEntries(patterns, ws, 'projects/mfe', 'projects/mfe/src');
    const angular = (await resolveAssets(structuredClone(entries), ws)) as {
      destination: string;
    }[];

    await copyAllAssets(entries, out, ws);

    const expected = [...new Set(angular.map(a => a.destination.split(path.sep).join('/')))].sort();
    expect(listFiles(out)).toEqual(expected);
    // Sanity: default ignores applied, dotfiles kept, flatten and custom ignore honoured.
    expect(expected).toContain('assets/.well-known/config');
    expect(expected).toContain('static/a.txt');
    expect(expected).not.toContain('assets/.gitkeep');
    expect(expected).not.toContain('assets/Thumbs.db');
    expect(expected).not.toContain('brand/skip.tmp');
    // Before 22.3 the default `.gitkeep` ignore only matched at the input root.
    expect(expected).not.toContain('nested/.gitkeep');
    expect(expected).toContain('literal/robots.txt');
    expect(expected.filter(f => f.startsWith('sh/'))).toEqual(['sh/top.txt']);
    expect(expected.filter(f => f.startsWith('dir-glob/'))).toEqual([]);
  });
});

// Symlinks aren't followed by default since angular/angular-cli a0a6b422cd (#34164, 22.3).
describe('symlinked asset directories', () => {
  beforeEach(() => {
    write('linked/secret.txt');
    fs.symlinkSync(path.join(ws, 'linked'), path.join(ws, 'projects/mfe/public/link'), 'dir');
  });

  it('are not followed by default', async () => {
    const entries = normalizeRemoteAssetEntries(
      [{ glob: '**/*', input: 'projects/mfe/public' }],
      ws,
      'projects/mfe',
      'projects/mfe/src'
    );

    await copyAllAssets(entries, out, ws);

    expect(listFiles(out)).toEqual(['nested/a.txt', 'robots.txt']);
  });

  it('are followed with followSymlinks: true', async () => {
    const entries = normalizeRemoteAssetEntries(
      [{ glob: '**/*', input: 'projects/mfe/public', followSymlinks: true }],
      ws,
      'projects/mfe',
      'projects/mfe/src'
    );

    await copyAllAssets(entries, out, ws);

    expect(listFiles(out)).toEqual(['link/secret.txt', 'nested/a.txt', 'robots.txt']);
  });
});

describe('copyChangedAssets', () => {
  const normalize = (assets: Parameters<typeof normalizeRemoteAssetEntries>[0]) =>
    normalizeRemoteAssetEntries(assets, ws, 'projects/mfe', 'projects/mfe/src');
  const publicFiles = [{ glob: '**/*', input: 'projects/mfe/public' }];
  const source = (rel: string) => path.join(ws, rel);
  const output = (rel: string) => fs.readFileSync(path.join(out, rel), 'utf8');

  it('copies only the changed files', async () => {
    const entries = normalize(patterns);
    const copied = await copyAllAssets(entries, out, ws);
    write('projects/mfe/src/assets/logo.svg', 'edited');
    write('projects/mfe/src/favicon.ico', 'edited, not reported');

    await copyChangedAssets(entries, out, ws, ['projects/mfe/src/assets/logo.svg'], copied);

    expect(output('assets/logo.svg')).toBe('edited');
    expect(output('favicon.ico')).toBe('projects/mfe/src/favicon.ico');
  });

  it('reports each file it copies or removes, also when the copy then fails', async () => {
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    const onChange = vi.fn();
    const robots = 'projects/mfe/public/robots.txt';
    const run = (changed: string[]) =>
      copyChangedAssets(entries, out, ws, changed, copied, onChange);

    await run([]);
    expect(onChange).not.toHaveBeenCalled();

    await run([robots]);
    expect(onChange).toHaveBeenCalledTimes(1);

    fs.chmodSync(source(robots), 0o000);
    await expect(run([robots])).rejects.toThrow();
    expect(onChange).toHaveBeenCalledTimes(2);

    fs.rmSync(source('projects/mfe/public/nested'), { recursive: true });
    fs.rmSync(source(robots));
    await run([]);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('copies a changed file matched by a literal glob', async () => {
    const entries = normalize(patterns);
    const copied = await copyAllAssets(entries, out, ws);
    write('projects/mfe/public/robots.txt', 'edited');

    await copyChangedAssets(entries, out, ws, ['projects/mfe/public/robots.txt'], copied);

    // Matched by the `**/*`, the flattened `**/*.txt` and the literal `robots.txt` entries.
    for (const file of ['literal/robots.txt', 'robots.txt', 'static/robots.txt']) {
      expect(output(file)).toBe('edited');
    }
  });

  // Stands in for Windows, where core reports C:/ws/a.json for C:\ws\a.json: an absolute path
  // spelled differently from ours. Core doesn't report this spelling on Linux.
  it('copies a changed file reported with another spelling of its absolute path', async () => {
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    write('projects/mfe/public/robots.txt', 'edited');

    await copyChangedAssets(entries, out, ws, [`${ws}/projects/./mfe/public/robots.txt`], copied);

    expect(output('robots.txt')).toBe('edited');
  });

  // The next specs report no changed files: neither removing nor adding relies on events.
  it('removes a deleted asset', async () => {
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    fs.rmSync(source('projects/mfe/public/robots.txt'));

    await copyChangedAssets(entries, out, ws, [], copied);

    expect(listFiles(out)).toEqual(['nested/a.txt']);
  });

  it('removes the assets of a deleted folder, also when it is the entry input', async () => {
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);

    fs.rmSync(source('projects/mfe/public/nested'), { recursive: true });
    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual(['robots.txt']);

    fs.rmSync(source('projects/mfe/public'), { recursive: true });
    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual([]);
  });

  it('moves a renamed asset, also back to its first name', async () => {
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    const [before, after] = ['robots.txt', 'renamed.txt'].map(f => source(`projects/mfe/public/${f}`));

    fs.renameSync(before!, after!);
    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual(['nested/a.txt', 'renamed.txt']);

    fs.renameSync(after!, before!);
    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual(['nested/a.txt', 'robots.txt']);
  });

  it('keeps a destination that another entry still supplies', async () => {
    write('shared/robots/robots.txt');
    const entries = normalize([
      ...publicFiles,
      { glob: '**/*', input: 'shared/robots' },
    ]);
    const copied = await copyAllAssets(entries, out, ws);
    fs.rmSync(source('projects/mfe/public/robots.txt'));

    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual(['nested/a.txt', 'robots.txt']);

    fs.rmSync(source('shared/robots/robots.txt'));
    await copyChangedAssets(entries, out, ws, [], copied);
    expect(listFiles(out)).toEqual(['nested/a.txt']);
  });

  // Federation builds before the first copy, and doesn't write an unchanged shared bundle again.
  it('never removes a federation file that an asset shares its name with', async () => {
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'shared.js'), 'federation');
    write('projects/mfe/public/shared.js', 'asset');
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    fs.rmSync(source('projects/mfe/public/shared.js'));

    await copyChangedAssets(entries, out, ws, [], copied);

    expect(listFiles(out)).toContain('shared.js');
  });

  it('does not copy the output into itself', async () => {
    write('dist/remoteEntry.json');
    const entries = normalize([{ glob: '**/*.json', input: '.' }]);
    const copied = await copyAllAssets(entries, out, ws);
    const afterFirstCopy = listFiles(out);

    await copyChangedAssets(entries, out, ws, [], copied);

    expect(afterFirstCopy).toEqual(['projects/mfe/src/assets/i18n/en.json', 'remoteEntry.json']);
    expect(listFiles(out)).toEqual(afterFirstCopy);
  });

  it('removes an asset that a failed rebuild had already copied', async () => {
    // Entries are copied in order, so the added file is copied before robots.txt fails.
    const entries = normalize([
      { glob: '**/*', input: 'shared/added' },
      { glob: 'robots.txt', input: 'projects/mfe/public' },
    ]);
    const copied = await copyAllAssets(entries, out, ws);

    write('shared/added/new.txt');
    write('projects/mfe/public/robots.txt', 'edited');
    // A folder in the way of robots.txt makes its copy throw.
    fs.rmSync(path.join(out, 'robots.txt'));
    fs.mkdirSync(path.join(out, 'robots.txt'));
    const changed = ['projects/mfe/public/robots.txt'];
    await expect(copyChangedAssets(entries, out, ws, changed, copied)).rejects.toThrow();
    expect(listFiles(out)).toEqual(['new.txt']);

    fs.rmdirSync(path.join(out, 'robots.txt'));
    fs.rmSync(source('shared/added/new.txt'));
    await copyChangedAssets(entries, out, ws, changed, copied);

    expect(listFiles(out)).toEqual(['robots.txt']);
    expect(output('robots.txt')).toBe('edited');
  });

  // tinyglobby returns the files in a varying order, so one rebuild could pass by luck.
  it('keeps one winner when flattened files share a name', async () => {
    for (const dir of ['a', 'b', 'c']) write(`icons/${dir}/icon.svg`, dir);
    const entries = normalize([{ glob: '**/*', input: 'icons', output: '/', flatten: true }]);
    const copied = await copyAllAssets(entries, out, ws);

    const contents = new Set<string>();
    for (let i = 0; i < 100; i++) {
      await copyChangedAssets(entries, out, ws, [], copied);
      contents.add(output('icon.svg'));
    }

    expect([...contents]).toEqual(['c']);
  });

  it('replaces the copy of a read-only asset', async () => {
    const robots = 'projects/mfe/public/robots.txt';
    fs.chmodSync(source(robots), 0o444);
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    fs.rmSync(source(robots));
    write(robots, 'edited');

    await copyChangedAssets(entries, out, ws, [robots], copied);

    expect(output('robots.txt')).toBe('edited');
  });

  it('restores an asset whose copy failed, without another change', async () => {
    const robots = 'projects/mfe/public/robots.txt';
    const entries = normalize(publicFiles);
    const copied = await copyAllAssets(entries, out, ws);
    write(robots, 'edited');
    fs.chmodSync(source(robots), 0o000);
    await expect(copyChangedAssets(entries, out, ws, [robots], copied)).rejects.toThrow();
    fs.chmodSync(source(robots), 0o644);

    await copyChangedAssets(entries, out, ws, [], copied);

    expect(output('robots.txt')).toBe('edited');
  });

  describe('when two entries supply one destination', () => {
    const winner = 'shared/robots/robots.txt';
    const loser = 'projects/mfe/public/robots.txt';
    const setup = async () => {
      write(winner, 'winner');
      const entries = normalize([...publicFiles, { glob: '**/*', input: 'shared/robots' }]);
      const copied = await copyAllAssets(entries, out, ws);
      expect(output('robots.txt')).toBe('winner');
      return { entries, copied };
    };

    it('falls back to the other source when the winner is deleted', async () => {
      const { entries, copied } = await setup();
      fs.rmSync(source(winner));

      await copyChangedAssets(entries, out, ws, [winner], copied);

      expect(output('robots.txt')).toBe(loser);
    });

    it('keeps the winner when the other source is edited', async () => {
      const { entries, copied } = await setup();
      write(loser, 'edited');

      await copyChangedAssets(entries, out, ws, [loser], copied);

      expect(output('robots.txt')).toBe('winner');
    });
  });
});
