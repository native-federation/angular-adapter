import * as fs from 'fs';
import * as path from 'path';

export function inferFederationConfigPath(
  tsConfig: string,
  workspaceRoot: string,
  federationConfigPath = 'federation.config.mjs'
): string {
  const relProjectPath = path.dirname(tsConfig);
  const configPath = path.join(relProjectPath, federationConfigPath);

  if (fs.existsSync(path.resolve(workspaceRoot, configPath))) {
    return configPath;
  }

  return path.join(relProjectPath, 'federation.config.js');
}
