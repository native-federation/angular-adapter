import type { BuilderContext } from '@angular-devkit/architect';
import { type JsonObject, schema } from '@angular-devkit/core';

import { keepUnsetConditions } from './keep-unset-conditions.js';

// Validates the way the CLI does for builders outside @angular/build.
const cliContext = {
  validateOptions: async (options: JsonObject) => {
    const registry = new schema.CoreSchemaRegistry();
    registry.addPostTransform(schema.transforms.addUndefinedDefaults);
    const validate = await registry.compile({
      type: 'object',
      properties: { conditions: { type: 'array', items: { type: 'string' } } },
    });
    return (await validate(options)).data;
  },
} as unknown as BuilderContext;

describe('keepUnsetConditions', () => {
  // If this fails, the CLI no longer needs the workaround.
  it('is needed, because validation fills in an empty list', async () => {
    expect(await cliContext.validateOptions({}, '')).toEqual({ conditions: [] });
  });

  it('keeps unset conditions unset, also when the same options are validated again', async () => {
    const context = keepUnsetConditions(cliContext);
    const options = {};

    expect(await context.validateOptions(options, '')).toEqual({});
    expect(await context.validateOptions(options, '')).toEqual({});
  });

  // Angular's way to ask for none of the default conditions.
  it.each([[[]], [['custom']]])('keeps an explicit %j', async conditions => {
    const context = keepUnsetConditions(cliContext);

    expect(await context.validateOptions({ conditions }, '')).toEqual({ conditions });
  });
});
