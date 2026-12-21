import type { BuilderOutput } from '@angular-devkit/architect';

// Only Angular's application build shuts down its Sass compiler (shutdownSassWorkerPool isn't in
// @angular/build/private), so a run that never reaches it keeps Node alive. The CLI entries exit
// here; runBuilder and runRemoteBuilder, which ./internal exports, don't (#237).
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
