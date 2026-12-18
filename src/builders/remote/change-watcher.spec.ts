import { createDebouncedChangeWatcher } from './change-watcher.js';

const fakeNfWatcher = vi.hoisted(() => ({ onChange: (_path: string): void => {} }));

vi.mock('@softarc/native-federation/internal', () => ({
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
    const changeWatcher = createDebouncedChangeWatcher(10);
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
});
