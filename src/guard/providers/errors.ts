/**
 * Error types and credential redaction for provider adapters.
 */

export type ProviderErrorCode =
  | 'unavailable'
  | 'unsupported-version'
  | 'missing-capability'
  | 'authentication'
  | 'timeout'
  | 'cancelled'
  | 'nonzero-exit'
  | 'invalid-output'
  | 'configuration';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: string;
  readonly diagnostics?: Record<string, unknown>;

  constructor(
    code: ProviderErrorCode,
    provider: string,
    message: string,
    diagnostics?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.provider = provider;
    this.diagnostics = diagnostics;
  }
}

/** Credential-looking values that should never appear in an error or diagnostic. */
const CREDENTIAL_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password|passwd|token)\s*["']?\s*[:=]\s*["'])([^"'\r\n]{3,})(["'])/gi,
  /((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password|passwd|token)\s*[:=]\s*)([^\s"',;]{3,})/gi,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove configured secrets and common credential shapes from text. */
export function redactCredentials(text: string, secrets: Array<string | undefined> = []): string {
  let out = String(text ?? '');
  const known = secrets
    .filter((v): v is string => typeof v === 'string' && v.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of known) {
    out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
  }

  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, (...args: unknown[]) => {
      // Quoted assignment: keep the key name and quote shape, replace the value.
      if (typeof args[1] === 'string' && typeof args[2] === 'string' && typeof args[3] === 'string' && args[2].length > 0) {
        return `${args[1]}[REDACTED]${args[3]}`;
      }
      // Unquoted assignment: keep the key name before ':'/'='.
      if (typeof args[1] === 'string' && typeof args[2] === 'string' && args[2].length > 0) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }

  return out;
}

/** Show argv safely: prompt-bearing arguments are replaced by their size. */
export function sanitizeArgs(args: string[], prompt?: string): string[] {
  const out = args.map((arg) => {
    if (prompt && arg === prompt) return `<prompt:${prompt.length} chars>`;
    if (arg.length > 160) return `<arg:${arg.length} chars>`;
    return redactCredentials(arg);
  });
  return out;
}

/** Keep only the first useful lines of stderr, bounded and redacted. */
export function compactDiagnostic(text: string, secrets: Array<string | undefined> = [], max = 600): string {
  const clean = redactCredentials(text, secrets)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
