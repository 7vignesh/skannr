/**
 * Provider adapter registry and capability helpers.
 */

import { ProviderError } from './errors';
import { createCliAdapter } from './cli';
import { geminiAdapter, ollamaAdapter, openaiAdapter } from './http';
import { defaultProcessRunner } from './process';
import type {
  ProcessRunner,
  ProviderAdapter,
  ProviderDiscoveryResult,
  ProviderName,
  ProviderPurpose,
} from './types';

export const PROVIDER_NAMES: ProviderName[] = [
  'openai',
  'gemini',
  'ollama',
  'claude-cli',
  'gemini-cli',
  'kiro-cli',
  'codex-cli',
  'qoder-cli',
];

export interface ProviderAdapterOptions {
  runner?: ProcessRunner;
}

/** Return the typed adapter for a provider. */
export function getProviderAdapter(
  name: ProviderName,
  options: ProviderAdapterOptions = {},
): ProviderAdapter {
  const runner = options.runner ?? defaultProcessRunner;
  switch (name) {
    case 'openai':
      return openaiAdapter;
    case 'gemini':
      return geminiAdapter;
    case 'ollama':
      return ollamaAdapter;
    case 'claude-cli':
      return createCliAdapter('claude-cli', {}, runner);
    case 'gemini-cli':
      return createCliAdapter('gemini-cli', {}, runner);
    case 'kiro-cli':
      return createCliAdapter('kiro-cli', {}, runner);
    case 'codex-cli':
      return createCliAdapter('codex-cli', {}, runner);
    case 'qoder-cli':
      return createCliAdapter('qoder-cli', {}, runner);
    default: {
      const unknown = name as string;
      throw new ProviderError('configuration', unknown, `Unsupported provider: ${unknown}`);
    }
  }
}

export function assertAdapterCapability(adapter: ProviderAdapter, purpose: ProviderPurpose): void {
  adapter.checkCapability(purpose);
}

/** Discover a provider and return its availability/version/capabilities. */
export async function discoverProvider(
  name: ProviderName,
  options: ProviderAdapterOptions & { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ProviderDiscoveryResult> {
  const adapter = getProviderAdapter(name, options);
  return adapter.discover({ signal: options.signal, timeoutMs: options.timeoutMs });
}

/** Discover and verify that a provider is installed/supported for a purpose. */
export async function verifyProviderCapability(
  name: ProviderName,
  purpose: ProviderPurpose,
  options: ProviderAdapterOptions & { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ProviderDiscoveryResult> {
  const adapter = getProviderAdapter(name, options);
  adapter.checkCapability(purpose);
  const discovery = await adapter.discover({ signal: options.signal, timeoutMs: options.timeoutMs });
  if (!discovery.available) {
    throw new ProviderError(
      'unavailable',
      name,
      `Provider ${name} is unavailable: ${discovery.reason ?? 'not installed or unsupported'}`,
      { version: discovery.version },
    );
  }
  return discovery;
}

export * from './types';
export * from './errors';
export { createCliAdapter, parseCodexCliOutput, parseQoderCliOutput, parseVersion, providerMetersCredits } from './cli';
export { defaultProcessRunner, runProcess } from './process';
export { isLoopbackUrl } from './http';
