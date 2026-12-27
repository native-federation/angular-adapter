// Core loads the federation config inside `federationBuilder.init` and passes it nothing, so the
// builders record the workspace root here first. Unset when another tool loads a config.
let workspaceRoot: string | undefined;

export function setConfigWorkspaceRoot(root: string | undefined): void {
  workspaceRoot = root;
}

export function configWorkspaceRoot(): string | undefined {
  return workspaceRoot;
}
