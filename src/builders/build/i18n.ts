import type { BuilderContext } from '@angular-devkit/architect';
import { logger } from '@softarc/native-federation/internal';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import fs from 'fs';

type WorkspaceConfig = {
  i18n?: I18nConfig;
};

type LocaleTranslation = string | string[];

type LocaleObject = {
  translation: LocaleTranslation;
  baseHref?: string;
  subPath?: string;
};

export type I18nConfig = {
  sourceLocale?: string | SourceLocaleObject;
  locales?: Record<string, LocaleTranslation | LocaleObject>;
};

type SourceLocaleObject = {
  code?: string;
  baseHref?: string;
  subPath?: string;
};

type TranslationDiagnostic = 'error' | 'warning' | 'ignore';

export type TranslationOptions = {
  missingTranslation?: TranslationDiagnostic;
  duplicateTranslation?: TranslationDiagnostic;
};

export async function getI18nConfig(context: BuilderContext): Promise<I18nConfig | undefined> {
  const workspaceConfig = (await context.getProjectMetadata(
    context.target?.project || ''
  )) as WorkspaceConfig;

  const i18nConfig = workspaceConfig?.i18n;
  return i18nConfig;
}

// @angular/build defaults a missing sourceLocale (or sourceLocale.code) to en-US
export function getSourceLocaleCode(i18n: I18nConfig): string {
  const sourceLocale = i18n.sourceLocale;
  return (typeof sourceLocale === 'string' ? sourceLocale : sourceLocale?.code) ?? 'en-US';
}

// Mirrors @angular/build's i18n-options: a locale's output folder is its subPath, defaulting to the code
export function getLocaleSubPath(i18n: I18nConfig, locale: string): string {
  if (locale === getSourceLocaleCode(i18n)) {
    return typeof i18n.sourceLocale === 'string' ? locale : (i18n.sourceLocale?.subPath ?? locale);
  }
  const config = i18n.locales?.[locale];
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    return config.subPath ?? locale;
  }
  return locale;
}

// Logs every error it throws, so a caller that exits on failure does not lose the cause
export function translateFederationArtifacts(
  ...args: Parameters<typeof translate>
): ReturnType<typeof translate> {
  try {
    return translate(...args);
  } catch (error) {
    if (!(error instanceof TranslationError)) {
      logger.error((error as Error)?.message ?? 'Translating the artifacts failed');
    }
    throw error;
  }
}

function translate(
  i18n: I18nConfig,
  localize: boolean | string[],
  outputPath: string,
  federationFiles: string[],
  workspaceRoot: string,
  { missingTranslation, duplicateTranslation }: TranslationOptions = {}
) {
  outputPath = path.resolve(workspaceRoot, outputPath);
  const sourceLocale = getSourceLocaleCode(i18n);
  const configuredLocales = i18n.locales ?? {};
  const neededLocales = Array.isArray(localize) ? localize : Object.keys(configuredLocales);

  const targetLocales = Object.keys(configuredLocales).filter(locale => neededLocales.includes(locale));

  // The federation output is not built by Angular, so its source locale copy needs inlining too
  const inlineSourceLocale =
    localize === true || (Array.isArray(localize) && localize.includes(sourceLocale));

  if (targetLocales.length === 0 && !inlineSourceLocale) {
    return;
  }

  logger.info('Writing Translations');

  // localize-translate expects a list of files for one locale as `[a,b]`
  const translationFiles = targetLocales
    .map(loc => configuredLocales[loc])
    .map(config =>
      typeof config === 'string' || Array.isArray(config) ? config : config!.translation!
    )
    .map(files => (Array.isArray(files) ? `[${files.join(',')}]` : files));

  // {{LOCALE}} expands to the locale code, not its subPath, so translate into a staging folder first
  const stagingPath = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-i18n-'));
  const translationOutPath = path.join(stagingPath, '{{LOCALE}}');

  const localePath = (locale: string) =>
    path.join(outputPath, getLocaleSubPath(i18n, locale));
  const sourceLocalePath = localePath(sourceLocale);

  const localizeTranslate = resolveLocalizeTranslate(workspaceRoot);

  const inputPath = path.join(stagingPath, '.input');

  const args = [
    localizeTranslate,
    '-r',
    inputPath,
    '-s',
    '**/*',
    '-t',
    ...translationFiles,
    '-o',
    translationOutPath,
    ...(missingTranslation ? ['-m', missingTranslation] : []),
    ...(duplicateTranslation ? ['-d', duplicateTranslation] : []),
    ...(targetLocales.length > 0 ? ['--target-locales', ...targetLocales] : []),
    // -l inlines the source folder in place, and a watch rebuild then translates that inlined copy
    ...(inlineSourceLocale ? ['-l', sourceLocale] : []),
  ];

  try {
    // An exhaustive list, not `*.js`: on a watch rebuild the source locale folder also holds Angular's output
    stageFiles(federationFiles, sourceLocalePath, inputPath);

    logger.debug('Running: ' + [process.execPath, ...args].join(' '));
    execCommand(process.execPath, args, workspaceRoot, path.join(stagingPath, 'localize.log'));

    // Only once translating succeeded: a manifest naming chunks the locale folder lacks breaks the remote
    const targetPaths = targetLocales.map(localePath);
    ensureDistFolders(targetPaths);
    copyRemoteEntry(targetPaths, sourceLocalePath);

    const translatedPaths: string[] = [];
    for (const locale of new Set([sourceLocale, ...targetLocales])) {
      const staged = path.join(stagingPath, locale);
      if (fs.existsSync(staged)) {
        fs.cpSync(staged, localePath(locale), { recursive: true });
        translatedPaths.push(localePath(locale));
      }
    }

    // Translating changes the bundles, so the integrity hashes in the copied manifests are stale
    refreshIntegrity(translatedPaths);
  } finally {
    fs.rmSync(stagingPath, { recursive: true, force: true });
  }
}

// Run the CLI script with node directly: .bin/localize-translate is a shell script on POSIX and a
// .cmd shim on Windows, which can only be started through cmd.exe (and its 8191 character limit)
function resolveLocalizeTranslate(workspaceRoot: string): string {
  const workspaceRequire = createRequire(path.join(workspaceRoot, 'package.json'));
  let packageJsonPath: string;
  try {
    packageJsonPath = workspaceRequire.resolve('@angular/localize/package.json');
  } catch {
    throw new Error(
      '@angular/localize could not be found. Install it to build with i18n translations.'
    );
  }
  const { bin } = workspaceRequire(packageJsonPath) as { bin: Record<string, string> };
  return path.resolve(path.dirname(packageJsonPath), bin['localize-translate']!);
}

// stderr goes to a file, not a pipe: a buffered pipe overflows maxBuffer (ENOBUFS) with many warnings,
// and the CLI exits right after writing them, which drops what a slow pipe has not taken yet
function execCommand(file: string, args: string[], cwd: string, logPath: string) {
  const log = fs.openSync(logPath, 'w');
  let failure: unknown;
  try {
    // translation file paths from angular.json are workspace-relative
    execFileSync(file, args, { cwd, stdio: ['ignore', 'ignore', log] });
  } catch (error) {
    failure = error;
  } finally {
    fs.closeSync(log);
  }

  const warnings: string[] = [];
  const output: string[] = [];
  for (const line of String(fs.readFileSync(logPath, 'utf8')).split(/\r?\n/)) {
    if (line) (/^warning:/i.test(line) ? warnings : output).push(line);
  }
  if (warnings.length > 0) {
    logger.warn(warnings.join('\n'));
  }

  if (!failure) {
    if (output.length > 0) {
      logger.warn(output.join('\n'));
    }
    logger.info('Successfully translated');
    return;
  }

  // Swallowing this would let the build succeed and ship locales without their federation files
  const message = output.length > 0 ? summarize(output) : (failure as Error).message;
  logger.error(output.length > 0 ? output.join('\n') : message);
  throw new TranslationError(message, { cause: failure });
}

// Already logged in full by execCommand
class TranslationError extends Error {}

// The thrown message reaches the dev server's error overlay. A crash of the CLI prints the source
// line of the throw before its message, and a stack after it: keep only the message.
function summarize(output: string[], max = 10) {
  const start = output.findIndex(line => /^\w*error:/i.test(line));
  const lines = output.slice(Math.max(start, 0)).filter(line => !/^\s+at /.test(line));
  const more = lines.length - max;
  return [...lines.slice(0, max), ...(more > 0 ? [`...and ${more} more`] : [])].join('\n');
}

function refreshIntegrity(localePaths: string[]) {
  for (const localePath of localePaths) {
    for (const manifest of ['remoteEntry.json', 'importmap.json']) {
      refreshManifestIntegrity(localePath, path.join(localePath, manifest));
    }
  }
}

function refreshManifestIntegrity(localePath: string, manifestPath: string) {
  if (!fs.existsSync(manifestPath)) {
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
    integrity?: Record<string, string>;
  };
  if (!manifest.integrity) {
    return;
  }

  for (const [file, previous] of Object.entries(manifest.integrity)) {
    const filePath = path.join(localePath, file);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const algorithm = previous.split('-')[0]!;
    const hash = createHash(algorithm).update(fs.readFileSync(filePath)).digest('base64');
    manifest.integrity[file] = `${algorithm}-${hash}`;
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

function copyRemoteEntry(targetPaths: string[], sourceLocalePath: string) {
  const remoteEntry = path.join(sourceLocalePath, 'remoteEntry.json');
  const importGraph = path.join(sourceLocalePath, 'nf-graph.json');

  for (const targetPath of targetPaths) {
    fs.copyFileSync(remoteEntry, path.join(targetPath, 'remoteEntry.json'));

    const targetGraph = path.join(targetPath, 'nf-graph.json');
    if (fs.existsSync(importGraph)) fs.copyFileSync(importGraph, targetGraph);
    else fs.rmSync(targetGraph, { force: true });
  }
}

// A listed file that is missing fails the build instead of being skipped
function stageFiles(files: string[], fromDir: string, toDir: string) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const file of new Set(files)) {
    fs.copyFileSync(path.join(fromDir, file), path.join(toDir, file));
  }
}

function ensureDistFolders(targetPaths: string[]) {
  for (const targetPath of targetPaths) {
    fs.mkdirSync(targetPath, { recursive: true });
  }
}
