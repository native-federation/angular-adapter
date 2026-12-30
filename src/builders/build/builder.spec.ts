import type * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { BuilderContext, BuilderOutput } from "@angular-devkit/architect";
import { buildApplication } from "@angular/build";
import { serveWithVite } from "@angular/build/private";
import { AbortedError, logger } from "@softarc/native-federation/internal";
import type { MockInstance } from "vitest";

import runBuilderAndExit, { runBuilder } from "./builder.js";
import { federationBuildNotifier } from "./federation-build-notifier.js";
import { getI18nConfig, translateFederationArtifacts } from "./i18n.js";

// runBuilder is exported through ./internal, so it has to leave the process to its caller: only
// the CLI entry exits (#237). Everything it reaches outside this file is faked.
const adapter = vi.hoisted(() => ({
  disposeFederationContexts: vi.fn(async () => {}),
}));
const fb = vi.hoisted(() => ({
  config: { name: "app", shared: {}, sharedMappings: {}, exposes: { "./cmp": "cmp.ts" } as Record<string, string> },
  options: { outputPath: "dist/app/browser", workspaceRoot: "/ws" },
  inputs: [],
  outputFiles: [],
  bareImports: [],
  build: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  createMappingImportResolver: () => undefined,
}));

// What the faked adapter, Angular build and file watcher report to the builder.
const hooks = vi.hoisted(() => ({
  built: () => {},
  asset: () => {},
  save: (_p: string) => {},
  dirty: new Set<string>(),
}));
vi.mock("./internal-angular-builder.js", () => ({
  createInternalAngularBuilder: (_e: unknown, o: { onAssetChange?: () => void }) => {
    hooks.asset = o.onAssetChange ?? (() => {});
  },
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
  SourceFileCache: class {
    invalidate() {}
  },
}));
vi.mock("@softarc/native-federation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  federationBuilder: { init: async () => fb },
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
  sharedMappingDirs: () => ["/ws/libs"],
  createNfWatcher: (o: { onChange: (p: string) => void }) => ({
    addPaths: () => {
      hooks.save = (p) => {
        hooks.dirty.add(p);
        o.onChange(p);
      };
    },
    get: () => hooks.dirty,
    clear: () => hooks.dirty.clear(),
    close: async () => {},
  }),
}));
vi.mock("../../tools/esbuild/angular-esbuild-adapter.js", () => ({
  createAngularBuildAdapter: async (...args: unknown[]) => {
    hooks.built = (args[3] as () => void) ?? (() => {});
    return adapter;
  },
}));
vi.mock("../../utils/disk-case.js", () => ({
  withDiskCaseWorkspaceRoot: (c: unknown) => c,
}));
vi.mock("../../utils/check-for-invalid-imports.js", () => ({
  checkForInvalidImports: () => {},
}));
vi.mock("../../utils/resolve-cache-path.js", () => ({
  resolveCachePath: () => "/cache",
  resolveCompilerCacheDir: () => "/cache/ng-cache/app",
}));
vi.mock("./i18n.js", () => ({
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

    expect(fb.close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
  });

  // This path used to call process.exit(1) before anything was disposed.
  it("reports a failed federation build as a result, after cleaning up", async () => {
    fb.build.mockRejectedValueOnce(
      new Error("Could not resolve ./src/missing.ts"),
    );

    expect(await runOnce()).toEqual([{ success: false }]);
    vi.runAllTimers();

    expect(fb.close).toHaveBeenCalledOnce();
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
    expect(fb.close).toHaveBeenCalledOnce();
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
    fb.build.mockResolvedValueOnce().mockRejectedValueOnce(
      new Error("Could not resolve ./src/missing.ts"),
    );

    expect(await runOnce()).toContainEqual({ success: false });

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Could not resolve ./src/missing.ts"),
    );
  });

  // Guards the wiring: createBuilder(runBuilder) would pass every other spec.
  it("exits 1 from the CLI entry once the run has ended", async () => {
    fb.build.mockRejectedValueOnce(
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

// #224: a page that reloads for nothing also loses Angular's hot update.
describe("telling the page about a rebuild", () => {
  const completed = vi.spyOn(federationBuildNotifier, "broadcastBuildCompletion");
  afterAll(() => completed.mockRestore());
  type Step = () => Promise<void> | void;

  beforeEach(() => {
    vi.clearAllMocks();
    completed.mockReturnValue();
    fb.build.mockReset();
    // The first build always builds bundles, and no page has seen anything older.
    buildsBundle();
    hooks.dirty.clear();
  });

  afterEach(() => {
    fb.config.exposes = { "./cmp": "cmp.ts" };
  });

  const settle = () => new Promise((r) => setTimeout(r, 60));
  const buildsBundle = () => void fb.build.mockImplementationOnce(async () => hooks.built());

  // Runs each step before an Angular output of its own, and returns how often the page had been
  // told after each of them.
  async function serve(steps: Step[], localize = false): Promise<number[]> {
    const told: number[] = [];
    vi.mocked(serveWithVite).mockImplementationOnce(async function* () {
      yield { success: true };
      for (const step of steps) {
        await step();
        yield { success: true };
        await settle();
        told.push(completed.mock.calls.length);
      }
    } as unknown as typeof serveWithVite);
    if (localize) {
      vi.mocked(getI18nConfig).mockResolvedValueOnce({
        sourceLocale: "en-US",
        locales: { de: "de.xlf" },
      });
    }
    const serveContext = {
      ...context,
      validateOptions: async () => ({
        ...appOptions,
        watch: true,
        ...(localize ? { localize: ["de"] } : {}),
      }),
    } as unknown as BuilderContext;
    const options = { target: "app:serve", rebuildDelay: 0, dev: true } as Parameters<
      typeof runBuilder
    >[0];

    for await (const _ of runBuilder(options, serveContext));
    return told;
  }

  it("stays silent when no bundle was built", async () => {
    expect(await serve([() => {}])).toEqual([0]);
  });

  it("tells it once per rebuild that built a bundle", async () => {
    expect(await serve([buildsBundle, () => {}])).toEqual([1, 1]);
  });

  it.each(["failed", "aborted"])("tells it after a rebuild that %s past the bundle", async (how) => {
    const stopsHalfway = () =>
      void fb.build.mockImplementationOnce(async () => {
        hooks.built();
        throw how === "aborted" ? new AbortedError("x") : new Error("x");
      });
    expect(await serve([stopsHalfway, () => {}])).toEqual([0, 1]);
  });

  it("tells it for a changed asset", async () => {
    expect(await serve([() => hooks.asset()])).toEqual([1]);
  });

  // Angular already reloads the app's own page for it.
  it("ignores assets when the project exposes nothing", async () => {
    fb.config.exposes = {};
    expect(await serve([() => hooks.asset()])).toEqual([0]);
  });

  // An asset in a mapped library's folder: the watcher's rebuild makes the loop skip the one for
  // Angular's output, which is what brings the asset.
  it("tells it for an asset that arrives after the watcher's rebuild", async () => {
    const watcherFirst = async () => {
      hooks.save("/ws/libs/logo.svg");
      await settle();
      expect(completed).not.toHaveBeenCalled();
      hooks.asset();
    };
    expect(await serve([watcherFirst, () => {}])).toEqual([1, 1]);
    expect(fb.build).toHaveBeenCalledTimes(3);
  });

  // Nothing reports a changed translation file.
  it("tells it on every rebuild with translations", async () => {
    expect(await serve([() => {}], true)).toEqual([1]);
  });
});

// The page takes the address from the served remoteEntry.json, relative to where it found that file.
it.each(
  [undefined, "/", "/mfe1/", "/mfe1"].flatMap((baseHref) => [
    [baseHref, "/events"],
    [baseHref, "events"],
  ]),
)(
  "states a newer build to a page that missed one, with base href %s and endpoint %s",
  async (baseHref, endpoint) => {
    const real = await vi.importActual<typeof fs>("node:fs");
    const workspaceRoot = real.mkdtempSync(path.join(os.tmpdir(), "nf-builder-"));
    const base = (baseHref ?? "").replace(/\/$/, "");
    const request = (middleware: unknown[], url: string) => {
      const written: unknown[] = [];
      const res = {
        writeHead: () => {},
        write: (chunk: unknown) => void written.push(chunk),
        end: (chunk?: unknown) => void written.push(chunk),
      };
      const handlers = middleware as ((req: object, res: object, next: () => void) => void)[];
      const run = (i: number): void =>
        handlers[i]?.({ url, headers: {}, on: () => {} }, res, () => run(i + 1));
      run(0);
      return written.join("");
    };

    let loaded = 0;
    let stated = 0;
    vi.mocked(serveWithVite).mockImplementationOnce(async function* (...args: unknown[]) {
      const { middleware } = args[5] as { middleware: unknown[] };
      const output = path.join(workspaceRoot, "dist/app/browser");
      real.mkdirSync(output, { recursive: true });
      real.writeFileSync(
        path.join(output, "remoteEntry.json"),
        JSON.stringify({ buildNotificationsEndpoint: endpoint }),
      );
      // A manifest that joins two slashes.
      expect(request(middleware, `${base}//remoteEntry.json`)).toContain(endpoint);
      expect(request(middleware, `/${base}/remoteEntry.json`)).toContain(endpoint);
      const { buildNotificationsEndpoint, builtAt } = JSON.parse(
        request(middleware, `${base}/remoteEntry.json`),
      );
      federationBuildNotifier.broadcastBuildCompletion();
      // As the orchestrator joins it.
      const events = `${base}/${buildNotificationsEndpoint.replace(/^\//, "")}`;
      const answer = request(middleware, events);
      expect(request(middleware, `/${events}`)).toContain('"type":"connected"');
      loaded = builtAt;
      stated = Number(/"builtAt":(\d+)/.exec(answer)?.[1]);
      yield { success: true };
    } as unknown as typeof serveWithVite);
    fb.options.workspaceRoot = workspaceRoot;
    const options = {
      target: "app:serve",
      dev: true,
      baseHref,
      buildNotifications: { enable: true, endpoint },
    } as Parameters<typeof runBuilder>[0];

    try {
      for await (const _ of runBuilder(options, context));
    } finally {
      fb.options.workspaceRoot = "/ws";
      real.rmSync(workspaceRoot, { recursive: true, force: true });
    }

    expect(stated).toBeGreaterThan(loaded);
  },
);
