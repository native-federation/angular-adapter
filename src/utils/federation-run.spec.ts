import { logger, type NormalizedFederationConfig } from '@softarc/native-federation/internal';
import { typescriptAnalyzer } from '@softarc/native-federation-typescript-analyzer';

import { federationRunOptions, warnIgnoredProjectName } from './federation-run.js';

vi.mock('@softarc/native-federation/internal', () => ({ logger: { warn: vi.fn() } }));
vi.mock('@softarc/native-federation-typescript-analyzer', () => ({ typescriptAnalyzer: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('federationRunOptions', () => {
  const analyzer = {} as ReturnType<typeof typescriptAnalyzer>;
  const options = {
    workspaceRoot: '/ws',
    outputPath: 'dist/app',
    federationConfig: 'federation.config.mjs',
    dev: true,
  };

  beforeEach(() => {
    vi.mocked(typescriptAnalyzer).mockReturnValue(analyzer);
  });

  it('creates the analyzer for the given tsconfig', () => {
    federationRunOptions({ ...options, tsConfig: 'tsconfig.federation.json' });

    expect(typescriptAnalyzer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(typescriptAnalyzer).mock.calls[0]).toStrictEqual([
      { tsConfig: 'tsconfig.federation.json' },
    ]);
  });

  // toStrictEqual: core 5 no longer knows tsConfig, navigator or analysis.
  it('passes the other options through next to the analyzer', () => {
    const result = federationRunOptions({ ...options, tsConfig: 'tsconfig.federation.json' });

    expect(result).toStrictEqual({ ...options, analyzer });
    expect(result.analyzer).toBe(analyzer);
  });
});

describe('warnIgnoredProjectName', () => {
  const config = { name: 'shell' } as NormalizedFederationConfig;

  it('warns when the name differs from the federation config', () => {
    warnIgnoredProjectName('other', config);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'other'"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'shell'"));
  });

  it.each(['shell', undefined])('is silent for %s', projectName => {
    warnIgnoredProjectName(projectName, config);

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
