import type { BuilderOutput } from '@angular-devkit/architect';

// Safety net for a one-shot build that something still keeps alive (#106). Only the CLI entry exits
// here; runBuilder, which ./internal exports, doesn't (#237).
export async function* exitAfterRun(
  run: AsyncIterable<BuilderOutput>
): AsyncIterable<BuilderOutput> {
  let success = false;
  let ended = false;
  try {
    for await (const output of run) {
      success = output.success;
      yield output;
    }
    ended = true;
  } catch (error) {
    success = false;
    ended = true;
    throw error;
  } finally {
    // A caller that stops the run early (watch mode) keeps its process.
    if (ended) setTimeout(() => process.exit(success ? 0 : 1), 500).unref();
  }
}
