import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockInitFederation = vi.fn();
const mockUseShimImportMap = vi.fn();
const mockUseDefaultImportMap = vi.fn();
const mockConsoleLogger = vi.fn();
const mockGlobalThisStorageEntry = vi.fn();

vi.mock('@softarc/native-federation-orchestrator', () => ({
  initFederation: mockInitFederation,
  NativeFederationResult: undefined,
}));

vi.mock('@softarc/native-federation-orchestrator/options', () => ({
  useShimImportMap: mockUseShimImportMap,
  useDefaultImportMap: mockUseDefaultImportMap,
  consoleLogger: mockConsoleLogger,
  globalThisStorageEntry: mockGlobalThisStorageEntry,
  LogType: undefined,
}));

describe('initFederation', () => {
  beforeEach(() => {
    vi.resetModules();
    mockInitFederation.mockReset();
    mockUseShimImportMap.mockReset();
    mockUseDefaultImportMap.mockReset();
    mockConsoleLogger.mockReset();
    mockGlobalThisStorageEntry.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes sse: true to orchestrator when options.sse is true', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { sse: true });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.sse).toBe(true);
  });

  it('passes sse: false to orchestrator when options.sse is false', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { sse: false });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.sse).toBe(false);
  });

  it('passes sse: undefined to orchestrator when options.sse is not set', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, {});

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.sse).toBeUndefined();
  });

  it('does not pass sse when options is omitted', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({});

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.sse).toBeUndefined();
  });

  it('uses the shim import map by default', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    mockUseDefaultImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({});

    expect(mockUseShimImportMap).toHaveBeenCalledWith({ shimMode: true });
    expect(mockUseDefaultImportMap).not.toHaveBeenCalled();
  });

  it('uses native import maps when shimMode is false', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    mockUseDefaultImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { shimMode: false });

    expect(mockUseDefaultImportMap).toHaveBeenCalledTimes(1);
    expect(mockUseShimImportMap).not.toHaveBeenCalled();
  });

  it('uses the shim import map when shimMode is true', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    mockUseDefaultImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { shimMode: true });

    expect(mockUseShimImportMap).toHaveBeenCalledWith({ shimMode: true });
    expect(mockUseDefaultImportMap).not.toHaveBeenCalled();
  });

  // The orchestrator applies hostRemoteEntry.cacheTag to the host only;
  // profile.cacheTag reaches every remote (native-federation/orchestrator#173).
  it('applies cacheTag to the host and to every remote via the profile', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { cacheTag: 'v1' });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.hostRemoteEntry).toEqual({ url: './remoteEntry.json', cacheTag: 'v1' });
    expect(options.profile).toEqual({ cacheTag: 'v1' });
  });

  it('merges cacheTag into a user-provided profile', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { cacheTag: 'v1', profile: { latestSharedExternal: true } });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.profile).toEqual({ latestSharedExternal: true, cacheTag: 'v1' });
  });

  it('keeps an explicit profile.cacheTag over the cacheTag option', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { cacheTag: 'v1', profile: { cacheTag: 'remotes-v2' } });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.hostRemoteEntry.cacheTag).toBe('v1');
    expect(options.profile).toEqual({ cacheTag: 'remotes-v2' });
  });

  it('passes the profile through untouched without a cacheTag', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { profile: { latestSharedExternal: true } });
    initFederation({}, {});

    expect(mockInitFederation.mock.calls[0]![1].profile).toEqual({ latestSharedExternal: true });
    expect(mockInitFederation.mock.calls[1]![1].profile).toBeUndefined();
  });

  it('lets an explicit hostRemoteEntry override the host entry but still tags remotes', async () => {
    mockInitFederation.mockReturnValue(Promise.resolve({}));
    mockUseShimImportMap.mockReturnValue({});
    const { initFederation } = await import('./index.js');

    initFederation({}, { cacheTag: 'v1', hostRemoteEntry: false });

    const options = mockInitFederation.mock.calls[0]![1];
    expect(options.hostRemoteEntry).toBe(false);
    expect(options.profile).toEqual({ cacheTag: 'v1' });
  });
});
