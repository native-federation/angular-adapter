import type { BuilderOutput } from '@angular-devkit/architect';
import type { MockInstance } from 'vitest';

import { exitWhenRunEnds } from './exit-when-run-ends.js';

async function drain(run: AsyncIterable<BuilderOutput>): Promise<BuilderOutput[]> {
  const outputs: BuilderOutput[] = [];
  for await (const output of exitWhenRunEnds(run)) outputs.push(output);
  return outputs;
}

describe('exitWhenRunEnds', () => {
  let exit: MockInstance<typeof process.exit>;

  // The exit is scheduled on a timer: fake it, and stub process.exit so the suite survives.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    exit.mockRestore();
    vi.useRealTimers();
  });

  it('passes every output through and exits 0 once a successful run has ended', async () => {
    async function* run() {
      yield { success: false };
      yield { success: true };
    }

    expect(await drain(run())).toEqual([{ success: false }, { success: true }]);
    expect(exit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when the last output failed', async () => {
    async function* run() {
      yield { success: true };
      yield { success: false };
    }

    await drain(run());
    vi.advanceTimersByTime(500);

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  // The old in-builder exit read the last status, so an error after a success exited 0 (#237).
  it('exits 1 when the run throws after a successful output', async () => {
    const error = new Error('dispose failed');
    async function* run() {
      yield { success: true };
      throw error;
    }

    await expect(drain(run())).rejects.toBe(error);
    vi.advanceTimersByTime(500);

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('leaves the process alone, after the run cleaned up, when the caller stops early', async () => {
    let cleanedUp = false;
    async function* run() {
      try {
        yield { success: true };
        yield { success: true };
      } finally {
        cleanedUp = true;
      }
    }

    for await (const output of exitWhenRunEnds(run())) {
      expect(output).toEqual({ success: true });
      break;
    }
    vi.runAllTimers();

    expect(cleanedUp).toBe(true);
    expect(exit).not.toHaveBeenCalled();
  });
});
