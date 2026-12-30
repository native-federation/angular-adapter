import { createRequire } from 'node:module';
import * as path from 'node:path';
import type * as TypeScript from 'typescript';

// The workspace's compiler, the one Angular builds with; the adapter ships none.
export function loadWorkspaceTypeScript(workspaceRoot: string): typeof TypeScript {
  return createRequire(path.join(workspaceRoot, 'package.json'))('typescript');
}
