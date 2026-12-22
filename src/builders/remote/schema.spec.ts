import { schema } from '@angular-devkit/core';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

interface SchemaNode {
  properties: Record<string, SchemaNode>;
  [key: string]: unknown;
}

const readSchema = (file: string | URL) => JSON.parse(readFileSync(file, 'utf8')) as SchemaNode;

const require = createRequire(import.meta.url);
const angular = readSchema(
  path.join(
    path.dirname(require.resolve('@angular/build/package.json')),
    'src/builders/application/schema.json'
  )
);
const remote = readSchema(new URL('./schema.json', import.meta.url));

// Leaves only what affects validation and defaults, with `oneOf` in a fixed order.
function comparable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(comparable)
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'description' && key !== 'x-user-analytics')
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, comparable(entry)])
  );
}

// The way Architect prepares a builder's options.
async function applySchema(options: object): Promise<Record<string, unknown>> {
  const registry = new schema.CoreSchemaRegistry();
  registry.addPostTransform(schema.transforms.addUndefinedDefaults);
  const validate = await registry.compile(remote as never);
  const { data, success, errors } = await validate({
    tsConfig: 'tsconfig.federation.json',
    ...options,
  } as never);
  if (!success) throw new Error(JSON.stringify(errors));
  return data as Record<string, unknown>;
}

describe('remote schema', () => {
  const copiedOptions = ['sourceMap', 'optimization', 'loader', 'conditions'];
  it.each(copiedOptions)('%s matches @angular/build:application', option => {
    // The top-level default stays our own: an omitted option is normalized by the bundler.
    const { default: _default, ...entry } = angular.properties[option]!;

    expect(comparable(remote.properties[option])).toEqual(comparable(entry));
  });

  it('completes object-form options with their nested defaults', async () => {
    const { sourceMap, optimization } = await applySchema({
      sourceMap: { hidden: true },
      optimization: { styles: false },
    });

    expect(sourceMap).toEqual({
      scripts: true,
      styles: true,
      hidden: true,
      vendor: false,
      sourcesContent: true,
    });
    expect(optimization).toEqual({ scripts: true, styles: false, fonts: true });
  });

  it('leaves omitted and boolean values alone', async () => {
    expect(await applySchema({})).toMatchObject({ sourceMap: undefined, optimization: undefined });
    expect(await applySchema({ sourceMap: true, optimization: false })).toMatchObject({
      sourceMap: true,
      optimization: false,
    });
  });
});
