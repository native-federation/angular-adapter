import type { BuilderContext, BuilderOutput } from "@angular-devkit/architect";
import { buildApplication } from "@angular/build";
import { serveWithVite } from "@angular/build/private";
import { buildForFederation, rebuildForFederation } from "@softarc/native-federation";
import { logger } from "@softarc/native-federation/internal";
import type { MockInstance } from "vitest";

import runBuilderAndExit, { runBuilder } from "./builder.js";
import { getI18nConfig, translateFederationArtifacts } from "../../utils/i18n.js";

// runBuilder is exported through ./internal, so it has to leave the process to its caller: only
// the CLI entry exits (#237). Everything it reaches outside this file is faked.
const adapter = vi.hoisted(() => ({
  dispose: vi.fn(async () => {}),
  disposeFederationContexts: vi.fn(async () => {}),
}));

vi.mock("./setup-builder-env-variables.js", () => ({}));
// createBuilder returns its handler, so the default export is runBuilderAndExit itself.
vi.mock("@angular-devkit/architect", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createBuilder: (handler: unknown) => handler,
}));
vi.mock("fs", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  mkdirSync: () => undefined,
  rmSync: () => undefined,
}));
vi.mock("@angular/build", () => ({
  buildApplication: vi.fn(async function* () {
    yield { success: true };
  }),
}));
vi.mock("@angular/build/private", () => ({
  normalizeDevServerOptions: async () => ({}),
  serveWithVite: vi.fn(() => {
    throw new Error("a one-shot build does not start the dev server");
  }),
  SourceFileCache: class {},
}));
vi.mock("@softarc/native-federation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildForFederation: vi.fn(async () => {}),
  rebuildForFederation: vi.fn(async () => {}),
  getExternals: () => [],
  normalizeFederationOptions: async () => ({
    config: { shared: {}, sharedMappings: {} },
    options: {
      federationCache: { bundlerCache: {} },
      outputPath: "dist/app/browser",
      workspaceRoot: "/ws",
    },
  }),
  setBuildAdapter: () => {},
  createFederationCache: () => ({}),
}));
vi.mock("@softarc/native-federation/internal", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logger: {
    info: () => {},
    warn: () => {},
    error: vi.fn(),
    verbose: () => {},
    measure: () => {},
  },
  setLogLevel: () => {},
  syncNfFileWatcher: () => {},
  linkedSharedDirs: () => [],
  sharedMappingDirs: () => [],
  createNfWatcher: () => ({
    addPaths: () => {},
    get: () => new Set<string>(),
    clear: () => {},
    close: async () => {},
  }),
}));
vi.mock("../../utils/angular-esbuild-adapter.js", () => ({
  createAngularBuildAdapter: async () => adapter,
}));
vi.mock("../../utils/disk-case.js", () => ({
  withDiskCaseWorkspaceRoot: (c: unknown) => c,
}));
vi.mock("../../utils/check-for-invalid-imports.js", () => ({
  checkForInvalidImports: () => {},
}));
vi.mock("../../utils/warn-flat-externals.js", () => ({
  warnFlatExternals: () => {},
}));
vi.mock("../../utils/federation-source-files.js", () => ({
  federationSourceFiles: () => [],
}));
vi.mock("../../utils/resolve-cache-path.js", () => ({
  resolveCachePath: () => "/cache",
  resolveCompilerCacheDir: () => "/cache/ng-cache/app",
}));
vi.mock("../../utils/i18n.js", () => ({
  getI18nConfig: vi.fn(async () => undefined),
  getSourceLocaleCode: () => "",
  getLocaleSubPath: () => "",
  translateFederationArtifacts: vi.fn(() => {}),
}));

const appOptions = {
  tsConfig: "projects/app/tsconfig.app.json",
  outputPath: "dist/app",
};

const context = {
  workspaceRoot: "/ws",
  target: { project: "app", target: "build" },
  getTargetOptions: async () => ({}),
  getBuilderNameForTarget: async () => "@angular/build:application",
  // A copy per run, because runBuilder writes to the options it gets.
  validateOptions: vi.fn(async () => ({ ...appOptions })),
} as unknown as BuilderContext;

async function runOnce(run: typeof runBuilder = runBuilder): Promise<BuilderOutput[]> {
  const options = { target: "app:esbuild" } as Parameters<typeof runBuilder>[0];
  const outputs: BuilderOutput[] = [];
  for await (const output of run(options, context)) outputs.push(output);
  return outputs;
}

describe("runBuilder", () => {
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    exit.mockRestore();
    vi.useRealTimers();
  });

  it("ends with the build's result and leaves the process to its caller", async () => {
    expect(await runOnce()).toEqual([{ success: true }]);
    vi.runAllTimers();

    expect(adapter.dispose).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
  });

  // This path used to call process.exit(1) before anything was disposed.
  it("reports a failed federation build as a result, after cleaning up", async () => {
    vi.mocked(buildForFederation).mockRejectedValueOnce(
      new Error("Could not resolve ./src/missing.ts"),
    );

    expect(await runOnce()).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(adapter.dispose).toHaveBeenCalledOnce();
    expect(buildApplication).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  // #245 exited here before anything was disposed; under --watch, the open federation contexts
  // then made esbuild's service print a Go deadlock trace below the translation error.
  it("reports a failed translation of the federation artifacts as a result, after cleaning up", async () => {
    vi.mocked(context.validateOptions).mockResolvedValueOnce({ ...appOptions, localize: true });
    vi.mocked(getI18nConfig).mockResolvedValueOnce({
      sourceLocale: "en-US",
      locales: { de: "src/locale/messages.de.xlf" },
    });
    vi.mocked(translateFederationArtifacts).mockImplementationOnce(() => {
      throw new Error('No translation found for "greeting"');
    });

    expect(await runOnce()).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(translateFederationArtifacts).toHaveBeenCalledOnce();
    expect(adapter.dispose).toHaveBeenCalledOnce();
    expect(buildApplication).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  // The second Angular output drives a federation rebuild.
  it("logs why a watch rebuild failed", async () => {
    vi.useRealTimers();
    vi.mocked(context.validateOptions).mockResolvedValueOnce({ ...appOptions, watch: true });
    vi.mocked(buildApplication).mockImplementationOnce(async function* () {
      yield { success: true };
      yield { success: true };
      // Stay in flight, as Angular does: a next output or an end would interrupt the rebuild.
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());
    } as unknown as typeof buildApplication);
    vi.mocked(rebuildForFederation).mockRejectedValueOnce(
      new Error("Could not resolve ./src/missing.ts"),
    );

    expect(await runOnce()).toContainEqual({ success: false });

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Could not resolve ./src/missing.ts"),
    );
  });

  // Guards the wiring: createBuilder(runBuilder) would pass every other spec.
  it("exits 1 from the CLI entry once the run has ended", async () => {
    vi.mocked(buildForFederation).mockRejectedValueOnce(
      new Error("Could not resolve ./src/missing.ts"),
    );

    expect(await runOnce(runBuilderAndExit)).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

// The dev server validates the application options again, through the context it is given.
it("gives the dev server a context that keeps unset conditions unset", async () => {
  vi.mocked(serveWithVite).mockImplementationOnce(async function* () {
    yield { success: true };
  } as unknown as typeof serveWithVite);
  const serveContext = {
    ...context,
    validateOptions: async () => ({ ...appOptions, conditions: [] }),
  } as unknown as BuilderContext;
  const options = { target: "app:serve", rebuildDelay: 0 } as Parameters<typeof runBuilder>[0];

  for await (const _ of runBuilder(options, serveContext));

  const devServerContext = vi.mocked(serveWithVite).mock.lastCall![3];
  expect(await devServerContext.validateOptions({}, "")).toEqual(appOptions);
});
