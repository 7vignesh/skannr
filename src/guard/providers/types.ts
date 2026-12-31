/**
 * Typed provider adapter contracts for Guard.
 *
 * Legacy providers keep their existing behavior; the new review profile uses
 * the same adapters with explicit capability checks, read-only sessions,
 * cancellation and structured diagnostics.
 */

import type { GuardConfig } from '../types';

export type ProviderName = GuardConfig['provider'];
export type ProviderPurpose = 'review' | 'verification';

/**
 * How source leaves the machine:
 * - local: loopback process/server only (Ollama or a loopback OpenAI-compatible URL)
 * - subscription: installed coding-agent CLI using the user's existing login
 * - byok: remote HTTP API using a user-supplied API key
 */
export type ProviderTransport = 'local' | 'subscription' | 'byok';

export interface ProviderCapabilities {
  review: boolean;
  verification: boolean;
  structuredJson: boolean;
  /** A new process/request is created for every call; no resumed session. */
  freshSession: boolean;
  /** The adapter can restrict the session to read-only analysis. */
  readOnly: boolean;
  /** True when the provider may return token usage counts. */
  reportsUsage: boolean;
}

export type ProviderCreditStatus = 'reported' | 'unknown' | 'not-applicable';

export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** Provider-reported subscription credits consumed by this call, when emitted. */
  credits?: number;
  /** Tri-state credit accounting when credit metering applies. */
  creditStatus?: ProviderCreditStatus;
  /** Reason credits are unknown when creditStatus === 'unknown'. */
  creditUnknownReason?: string;
  /** True only when the provider itself returned usage numbers. */
  available: boolean;
  source: 'provider' | 'unavailable';
}

export interface ProviderCallRequest {
  purpose: ProviderPurpose;
  systemPrompt: string;
  userPrompt: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  /** Project root used as the fresh session's working directory. */
  root?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Provider-side output token ceiling when the adapter supports it. */
  maxOutputTokens?: number;
  /**
   * Apply read-only/non-interactive restrictions where the CLI supports them.
   * Legacy Guard calls leave this false to preserve the old provider commands.
   */
  restricted?: boolean;
}

export interface ProviderDiagnostics {
  provider: ProviderName;
  command?: string;
  args?: string[];
  exitCode?: number | null;
  version?: string;
  /** Backend model identifier(s) reported by the provider envelope, when emitted. */
  reportedModels?: string[];
}

export interface ProviderCallResult {
  text: string;
  usage: ProviderUsage;
  diagnostics?: ProviderDiagnostics;
}

export interface ProviderDiscoveryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProviderDiscoveryResult {
  provider: ProviderName;
  available: boolean;
  version?: string;
  /** Human-readable reason when available is false. */
  reason?: string;
  capabilities: ProviderCapabilities;
  transport: ProviderTransport;
}

export interface ProviderAdapter {
  readonly name: ProviderName;
  readonly transport: ProviderTransport;
  readonly capabilities: ProviderCapabilities;
  /** Documented way to authorize the provider. Guard never reads credential files. */
  readonly authHint: string;
  discover(options?: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult>;
  checkCapability(purpose: ProviderPurpose): void;
  call(request: ProviderCallRequest): Promise<ProviderCallResult>;
}

export interface ProcessRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBuffer?: number;
}

export interface ProcessRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error & { code?: string };
  timedOut?: boolean;
  aborted?: boolean;
}

/** Runs a program directly (no shell). Injected so tests never need real binaries. */
export type ProcessRunner = (
  command: string,
  args: string[],
  options?: ProcessRunOptions,
) => Promise<ProcessRunResult>;
