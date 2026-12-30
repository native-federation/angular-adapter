import type * as esbuild from 'esbuild';
import { createCompilerPlugin } from '@angular/build/private';
import { resolveStyleAssetsOnLoad } from './style-assets.js';

type CreateCompilerPluginParams = Parameters<typeof createCompilerPlugin>;

export function createAwaitableCompilerPlugin(
  pluginOptions: CreateCompilerPluginParams[0],
  styleOptions: CreateCompilerPluginParams[1]
): [esbuild.Plugin, Promise<void>] {
  const originalPlugin = createCompilerPlugin(pluginOptions, styleOptions);

  let resolveDispose: () => void;
  const onDisposePromise = new Promise<void>(resolve => {
    resolveDispose = resolve;
  });

  const wrappedPlugin: esbuild.Plugin = {
    ...originalPlugin,
    setup(build: esbuild.PluginBuild) {
      const onLoad = resolveStyleAssetsOnLoad(build, styleOptions.workspaceRoot);
      // Wrap the build object to intercept onDispose and onLoad
      const wrappedBuild = new Proxy(build, {
        get(target, prop) {
          if (prop === 'onDispose') {
            return (callback: () => void | Promise<void>) => {
              return target.onDispose(() => {
                callback();
                resolveDispose();
              });
            };
          }
          if (prop === 'onLoad') return onLoad;
          return target[prop as keyof esbuild.PluginBuild];
        },
      });

      return originalPlugin.setup(wrappedBuild);
    },
  };

  return [wrappedPlugin, onDisposePromise];
}
