import type { BuilderOutput } from '@angular-devkit/architect';

// Angular's Sass compiler process keeps Node alive after a one-shot build; only Angular's own
// builders can shut it down (shutdownSassWorkerPool isn't in @angular/build/private), so the CLI
// entries exit once their run has ended. Kept out of the builders that ./internal exports (#237).
export async function* exitWhenRunEnds(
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
