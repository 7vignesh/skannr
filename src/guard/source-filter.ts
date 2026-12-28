/**
 * Source filtering for the opt-in review profile (#121).
 *
 * Model input is limited to project source: ignored files, .env files, home
 * credential data and unnecessary/generated files never reach a provider.
 */

import * as fs from 'fs';
import * as path from 'path';
import ignore from 'ignore';

export interface SourceFilterDecision {
  excluded: boolean;
  reason?: string;
}

export interface SourceFilterOptions {
  /** Extra gitignore-style patterns from .skannr/review.json or flags. */
  exclude?: string[];
}

export interface SourceFilter {
  check(relFile: string): SourceFilterDecision;
  isExcluded(relFile: string): boolean;
}

const DEFAULT_IGNORES = [
  '.git/',
  'node_modules/',
  'dist/',
  'build/',
  'coverage/',
  '.cache/',
  '.skannr/',
  '.next/',
  '.nuxt/',
  '__pycache__/',
  'vendor/',
  'target/',
  '*.min.js',
  '*.bundle.js',
  '*.map',
  '*.pyc',
  '*.pyo',
];

const UNNECESSARY_FILES = [
  /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|go\.sum)$/i,
  /\.snap$/i,
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff|pdf|zip|tar|gz|tgz|7z|rar|wasm|dll|exe|so|dylib|bin|class|jar|woff2?|ttf|otf|mp[34]|mov|avi)$/i,
];

const CREDENTIAL_PATH_PATTERNS = [
  /(^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.password-store|\.azure|\.config\/gcloud|\.config\/gh)(\/|$)/i,
  /(^|\/)(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd|credentials\.json)(\/|$)/i,
  /(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

function normalizeRelative(relFile: string): string {
  return String(relFile).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isUnsafePath(relFile: string, root: string): string | null {
  const normalized = normalizeRelative(relFile);
  if (!normalized) return 'empty path';
  if (normalized.startsWith('~')) return 'home path';
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    return 'absolute path outside project root';
  }
  if (normalized.split('/').some((part) => part === '..')) {
    return 'path escapes project root';
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, normalized);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    return 'path escapes project root';
  }
  return null;
}

/** Build a filter for files relative to `root`. */
export function createSourceFilter(root: string, options: SourceFilterOptions = {}): SourceFilter {
  const ig = ignore();
  ig.add(DEFAULT_IGNORES);

  const addIgnoreFile = (file: string): void => {
    try {
      if (fs.existsSync(file)) {
        ig.add(fs.readFileSync(file, 'utf-8'));
      }
    } catch {
      /* ignore unreadable ignore files */
    }
  };
  addIgnoreFile(path.join(root, '.gitignore'));
  addIgnoreFile(path.join(root, '.git', 'info', 'exclude'));
  if (options.exclude && options.exclude.length > 0) {
    ig.add(options.exclude);
  }

  const check = (rawRelFile: string): SourceFilterDecision => {
    const relFile = normalizeRelative(rawRelFile);
    const unsafe = isUnsafePath(relFile, root);
    if (unsafe) return { excluded: true, reason: unsafe };

    const segments = relFile.split('/');
    const base = segments[segments.length - 1];
    const lowerBase = base.toLowerCase();

    if (lowerBase === '.env' || lowerBase.startsWith('.env.')) {
      return { excluded: true, reason: '.env file' };
    }
    for (const pattern of CREDENTIAL_PATH_PATTERNS) {
      if (pattern.test(relFile)) {
        return { excluded: true, reason: 'credential/home data' };
      }
    }
    for (const pattern of UNNECESSARY_FILES) {
      if (pattern.test(base)) {
        return { excluded: true, reason: 'unnecessary/generated source' };
      }
    }
    try {
      if (ig.ignores(relFile)) {
        return { excluded: true, reason: 'ignored by .gitignore/project rules' };
      }
    } catch {
      return { excluded: true, reason: 'invalid path' };
    }
    return { excluded: false };
  };

  return {
    check,
    isExcluded: (relFile: string) => check(relFile).excluded,
  };
}
