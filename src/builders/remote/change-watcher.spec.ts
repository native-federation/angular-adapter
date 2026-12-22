import { createDebouncedChangeWatcher } from './change-watcher.js';

const fakeNfWatcher = vi.hoisted(() => ({ onChange: (_path: string): void => {} }));

vi.mock('@softarc/native-federation/internal', async importOriginal => ({
  ...(await importOriginal<object>()),
  createNfWatcher: (options: { onChange: (p: string) => void }) => {
    fakeNfWatcher.onChange = options.onChange;
    return {};
  },
}));

describe('createDebouncedChangeWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // The remote watch loop deletes the paths a successful rebuild took. A re-save that
  // reached pendingPaths before its debounce fired could be deleted by the rebuild that
  // was running when it happened, and no rebuild followed (#239).
  it('adds a changed path to pendingPaths only when its debounce wakes the loop', async () => {
    const changeWatcher = createDebouncedChangeWatcher(10, []);
    let woken = false;
    void changeWatcher.waitForChange().then(() => (woken = true));

    fakeNfWatcher.onChange('/ws/a.ts');
    await vi.advanceTimersByTimeAsync(9);
    expect([...changeWatcher.pendingPaths]).toEqual([]);
    expect(woken).toBe(false);

    fakeNfWatcher.onChange('/ws/b.ts');
    await vi.advanceTimersByTimeAsync(10);
    expect([...changeWatcher.pendingPaths]).toEqual(['/ws/a.ts', '/ws/b.ts']);
    expect(woken).toBe(true);

    changeWatcher.dispose();
  });

  // With a tsconfig at the workspace root, the watched folder contains the output and any
  // cachePath in the workspace, so every rebuild woke the next one.
  it('ignores the output and cache folders, but not a source beside them', async () => {
    const changeWatcher = createDebouncedChangeWatcher(10, ['/ws/dist/remote/browser', '/ws/.nf']);
    let woken = false;
    void changeWatcher.waitForChange().then(() => (woken = true));

    fakeNfWatcher.onChange('/ws/dist/remote/browser/remoteEntry.json');
    fakeNfWatcher.onChange('/ws/.nf/remote/meta.json');
    // Watchpack reports the parents of a new folder as changed.
    fakeNfWatcher.onChange('/ws/dist');
    fakeNfWatcher.onChange('/ws/dist/remote');
    await vi.advanceTimersByTimeAsync(10);
    expect(woken).toBe(false);

    fakeNfWatcher.onChange('/ws/dist/remote/browser-utils.ts');
    await vi.advanceTimersByTimeAsync(10);
    expect(woken).toBe(true);
    expect([...changeWatcher.pendingPaths]).toEqual(['/ws/dist/remote/browser-utils.ts']);

    changeWatcher.dispose();
  });
});
