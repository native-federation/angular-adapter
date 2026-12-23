import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { inferFederationConfigPath } from './infer-config-path.js';

const tsConfig = 'projects/mfe/tsconfig.federation.json';
const inProject = (file: string) => path.join('projects/mfe', file);

describe('inferFederationConfigPath', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-config-path-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true });
  });

  const write = (file: string) => {
    const target = path.join(root, 'projects/mfe', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
  };

  it('prefers federation.config.mjs, next to the tsconfig', () => {
    write('federation.config.mjs');
    write('federation.config.js');

    expect(inferFederationConfigPath(tsConfig, root)).toBe(inProject('federation.config.mjs'));
  });

  it('uses the given path, relative to the tsconfig folder', () => {
    write('federation.config.mjs');
    write('config/customer-a.mjs');

    expect(inferFederationConfigPath(tsConfig, root, 'config/customer-a.mjs')).toBe(
      inProject('config/customer-a.mjs')
    );
  });

  it('falls back to federation.config.js', () => {
    expect(inferFederationConfigPath(tsConfig, root)).toBe(inProject('federation.config.js'));
    expect(inferFederationConfigPath(tsConfig, root, 'missing.mjs')).toBe(
      inProject('federation.config.js')
    );
  });
});
