import type { BuilderContext } from '@angular-devkit/architect';
import type { JsonObject } from '@angular-devkit/core';

// For builders outside @angular/build, the CLI validates an unset list into []. Angular reads that
// as "no conditions" and drops `module` and `production`/`development`.
export function keepUnsetConditions(context: BuilderContext): BuilderContext {
  const validateOptions = async <T extends JsonObject>(
    options: JsonObject,
    builderName: string
  ): Promise<T> => {
    // Read first: validating also fills in `options` itself.
    const isUnset = options['conditions'] === undefined;
    const validated = await context.validateOptions<T>(options, builderName);
    const { conditions } = validated as JsonObject;
    if (isUnset && Array.isArray(conditions) && conditions.length === 0) {
      delete (validated as JsonObject)['conditions'];
    }
    return validated;
  };

  return Object.create(context, {
    validateOptions: { value: validateOptions, enumerable: true },
  }) as BuilderContext;
}
