import {
  createNfWatcher,
  isUnderAnyDir,
  isUnderDir,
  type NfFileWatcher,
} from '@softarc/native-federation/internal';
import { watchpackWatch } from '../../utils/watchpack-watch.js';

export interface DebouncedChangeWatcher {
  watcher: NfFileWatcher;
  pendingPaths: Set<string>;
  waitForChange: () => Promise<void>;
  resetChangePromise: () => void;
  dispose: () => void;
}

export function createDebouncedChangeWatcher(
  rebuildDelay: number,
  ignoredDirs: readonly string[]
): DebouncedChangeWatcher {
  const pendingPaths = new Set<string>();
  // A path joins pendingPaths with its wake, so a re-save aborts the rebuild or follows it (#239).
  const arrivedPaths = new Set<string>();

  let notifyChange: () => void = () => {};
  let changePromise: Promise<void> = new Promise<void>(r => (notifyChange = r));

  const resetChangePromise = (): void => {
    changePromise = new Promise<void>(r => (notifyChange = r));
  };

  const debounceMs = Math.max(10, rebuildDelay);
  let debounceTimer: NodeJS.Timeout | undefined;
  const scheduleNotify = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      for (const p of arrivedPaths) pendingPaths.add(p);
      arrivedPaths.clear();
      notifyChange();
    }, debounceMs);
  };

  const watcher = createNfWatcher({
    watch: watchpackWatch,
    onChange: p => {
      // A watched folder can contain the output, and a rebuild's own writes would wake it forever.
      if (isUnderAnyDir(p, ignoredDirs)) return;
      // Creating the output also reports the folders above it.
      if (ignoredDirs.some(dir => isUnderDir(dir, p))) return;
      arrivedPaths.add(p);
      scheduleNotify();
    },
  });

  return {
    watcher,
    pendingPaths,
    waitForChange: () => changePromise,
    resetChangePromise,
    dispose: () => {
      if (debounceTimer) clearTimeout(debounceTimer);
    },
  };
}
