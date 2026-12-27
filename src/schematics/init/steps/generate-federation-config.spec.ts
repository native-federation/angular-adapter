import { readFileSync } from 'node:fs';
import { callRule, type SchematicContext, Tree } from '@angular-devkit/schematics';

import * as configApi from '../../../config.js';
import type { NfSchematicSchema } from '../schema.js';
import { generateFederationConfig } from './generate-federation-config.js';

const TEMPLATE = new URL('../files/federation.config.mjs__tmpl__', import.meta.url);

async function render(type: NfSchematicSchema['type']) {
  const source = Tree.empty();
  source.create('federation.config.mjs__tmpl__', readFileSync(TEMPLATE));
  const options = { project: 'mfe1', port: '4200', type } as NfSchematicSchema;
  const rule = generateFederationConfig(
    () => source,
    {},
    'projects/mfe1',
    'projects/mfe1/src',
    'projects/mfe1/src/app/app.ts',
    options
  );
  const tree = await new Promise<Tree>((resolve, reject) =>
    callRule(rule, Tree.empty(), {} as SchematicContext).subscribe({ next: resolve, error: reject })
  );
  return tree.readText('projects/mfe1/federation.config.mjs');
}

// Runs the generated file against our own config API: a removed option or signature throws here.
function evaluate(content: string) {
  const body = content.replace(/^import .*$/m, '').replace('export default', 'return');
  const { withNativeFederation, fromPackageJson } = configApi;
  return new Function('withNativeFederation', 'fromPackageJson', body)(
    withNativeFederation,
    fromPackageJson
  );
}

describe('generateFederationConfig', () => {
  it.each(['host', 'dynamic-host', 'remote'] as const)(
    'writes a config the current config API accepts for --type %s',
    async type => {
      const config = evaluate(await render(type));

      expect(config.name).toBe('mfe1');
      expect(Object.keys(config.exposes ?? {})).toEqual(type === 'remote' ? ['./Component'] : []);
    }
  );
});
