/**
 * CLI provider adapters.
 *
 * Every provider is invoked directly with an argv array and stdin (no shell),
 * gets a fresh process per call, and can apply read-only restrictions. Provider
 * versions are checked before a new-profile review starts; legacy Guard calls
 * keep their old invocation flags.
 */

import { compactDiagnostic, ProviderError, sanitizeArgs } from './errors';
import { defaultProcessRunner } from './process';
import type {
  ProcessRunner,
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderName,
  ProviderPurpose,
  ProviderUsage,
} from './types';

/** True when a provider meters subscription credits per request. */
export function providerMetersCredits(provider: ProviderName): boolean {
  return provider === 'qoder-cli';
}

interface CliSpec {
  name: ProviderAdapter['name'];
  command: string;
  minVersion: [number, number, number];
  authHint: string;
  /** Prompt is written to stdin instead of argv. */
  stdinPrompt: boolean;
  reportsUsage: boolean;
  buildArgs(request: ProviderCallRequest, fullPrompt: string): string[];
}

export interface CliAdapterSpecOverrides extends Partial<CliSpec> {}

const CLI_CAPABILITIES: ProviderCapabilities = {
  review: true,
  verification: true,
  structuredJson: true,
  freshSession: true,
  readOnly: true,
  reportsUsage: false,
};

function withUsage(capabilities: ProviderCapabilities, reportsUsage: boolean): ProviderCapabilities {
  return { ...capabilities, reportsUsage };
}

/** Parse the first major.minor(.patch) version in version command output. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = text.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function formatVersion(v: [number, number, number]): string {
  return v.join('.');
}

const AUTH_FAILURE_PATTERN =
  /not\s+(?:logged\s+in|authenticated|signed\s+in|authori[sz]ed)|login\s+required|sign\s*in\s+required|please\s+(?:log|sign)\s*in|(?:please\s+)?run\s+[^\r\n]{0,80}\blogin\b|failed\s+to\s+(?:get|obtain|retrieve|refresh)\s+(?:auth(?:entication)?|credentials?|token)|auth(?:entication)?\s+(?:failed|required|expired|invalid|error)|unauthori[sz]ed|invalid\s+api\s+key|api\s+key\s+(?:missing|required|invalid)|credentials?\s+(?:expired|invalid|missing|required)|status\s*[:=]?\s*401|status\s*[:=]?\s*403/i;

/**
 * Kiro documents that an unavailable/invalid --model only writes a warning to
 * stderr and lets the run continue. Treat those warnings as configuration
 * failures so a record is never labelled with a model that did not run.
 */
const MODEL_PIN_WARNING_PATTERN = new RegExp(
  [
    String.raw`\b(?:failed\s+to|could\s+not|cannot|can't|unable\s+to)\s+(?:set|apply|select|switch\s+to|use)\s+(?:the\s+)?(?:requested\s+)?model\b`,
    String.raw`\brequested\s+model\b[^\r\n]{0,120}?\b(?:not\s+available|unavailable|not\s+found|not\s+supported|unsupported|unknown|invalid|failed|error)\b`,
    String.raw`\bmodel\b[^\r\n]{0,120}?\b(?:(?:is\s+)?(?:not\s+available|not\s+found|not\s+supported|unsupported|invalid))\b`,
    String.raw`\b(?:unknown|invalid|unsupported)\s+model\b`,
    String.raw`\bmodel\b[^\r\n]{0,120}?\bkeeps?\s+(?:its|the)\s+default\s+model\b`,
    String.raw`\bfalling\s+back\b[^\r\n]{0,80}?\bmodel\b`,
  ].join('|'),
  'i',
);

function nonEmptyModel(request: ProviderCallRequest): string | undefined {
  const model = request.model?.trim();
  return model ? model : undefined;
}

/** Parse Codex exec --json event output and optional token usage. */
export function parseCodexCliOutput(stdout: string): { text: string; usage: ProviderUsage } {
  const emptyUsage: ProviderUsage = { available: false, source: 'unavailable' };
  const trimmed = stdout.trim();
  if (!trimmed) return { text: '', usage: emptyUsage };

  type Event = Record<string, unknown>;
  const events: Event[] = [];

  const tryWhole = (): Event | Event[] | null => {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is Event => !!x && typeof x === 'object');
      if (parsed && typeof parsed === 'object') return parsed as Event;
    } catch {
      /* not a single JSON document */
    }
    return null;
  };

  const whole = tryWhole();
  if (whole) {
    if (Array.isArray(whole)) events.push(...whole);
    else events.push(whole);
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(candidate) as unknown;
        if (parsed && typeof parsed === 'object') events.push(parsed as Event);
      } catch {
        /* keep looking for event lines */
      }
    }
  }

  const messages: string[] = [];
  const deltas: string[] = [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  const extractUsage = (usage: unknown): void => {
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Record<string, unknown>;
    const input = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens;
    const output = u.output_tokens ?? u.outputTokens ?? u.completion_tokens;
    if (typeof input === 'number' && Number.isFinite(input)) inputTokens = input;
    if (typeof output === 'number' && Number.isFinite(output)) outputTokens = output;
  };

  for (const event of events) {
    const type = typeof event.type === 'string' ? event.type : '';
    if (event.usage) extractUsage(event.usage);

    const item = event.item && typeof event.item === 'object'
      ? event.item as Record<string, unknown>
      : undefined;

    if (type === 'item.completed' && item) {
      const itemType = typeof item.type === 'string' ? item.type : '';
      if ((itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') &&
          typeof item.text === 'string') {
        messages.push(item.text);
      }
    } else if ((type === 'agent_message' || type === 'assistant_message') && typeof event.text === 'string') {
      messages.push(event.text);
    } else if (type === 'message' && typeof event.text === 'string') {
      messages.push(event.text);
    } else if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
      deltas.push(event.delta);
    } else if (typeof event.text === 'string' && type === '') {
      messages.push(event.text);
    }
  }

  // A plain final JSON response may have been printed as one JSON object.
  const wholeObject = !Array.isArray(whole) && whole ? whole : null;
  if (wholeObject && ('violations' in wholeObject || 'status' in wholeObject)) {
    return { text: trimmed, usage: emptyUsage };
  }

  const chosen = messages.length > 0
    ? messages[messages.length - 1]
    : deltas.length > 0
      ? deltas.join('')
      : '';

  const usage: ProviderUsage = inputTokens !== undefined || outputTokens !== undefined
    ? {
        inputTokens,
        outputTokens,
        available: true,
        source: 'provider',
      }
    : emptyUsage;

  return { text: chosen || trimmed, usage };
}

const QODER_QUOTA_ERROR_CODES = new Set<number>([110, 113, 114, 115, 116, 117, 118, 119, 122]);

export interface ParsedQoderOutput {
  text: string;
  usage: ProviderUsage;
  reportedModels?: string[];
  error?: {
    code?: number | string;
    subtype?: string;
    message: string;
  };
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function totalInputTokensFromUsage(u: Record<string, unknown>): number | undefined {
  const base = nonNegativeNumber(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens);
  const cacheRead = nonNegativeNumber(u.cache_read_input_tokens ?? u.cacheReadInputTokens);
  const cacheCreate = nonNegativeNumber(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens);
  if (base === undefined && cacheRead === undefined && cacheCreate === undefined) return undefined;
  const total = (base ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0);
  // Treat all-zero placeholder counts as omitted so fallback sources or chars/4 estimates apply.
  return total > 0 ? total : undefined;
}

/** Parse Qoder CLI headless --output-format json (and stream-json) output, token usage and credits. */
export function parseQoderCliOutput(stdout: string): ParsedQoderOutput {
  const emptyUsage: ProviderUsage = {
    available: false,
    source: 'unavailable',
    creditStatus: 'unknown',
    creditUnknownReason: 'qodercli response did not report numeric credits',
  };
  const trimmed = stdout.trim();
  if (!trimmed) return { text: '', usage: emptyUsage };

  type Event = Record<string, unknown>;
  const events: Event[] = [];

  let whole: Event | Event[] | null = null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      whole = parsed.filter((x): x is Event => !!x && typeof x === 'object');
    } else if (parsed && typeof parsed === 'object') {
      whole = parsed as Event;
    }
  } catch {
    /* not a single JSON document; try JSONL */
  }

  if (whole) {
    if (Array.isArray(whole)) events.push(...whole);
    else events.push(whole);
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(candidate) as unknown;
        if (parsed && typeof parsed === 'object') events.push(parsed as Event);
      } catch {
        /* ignore non-JSON lines */
      }
    }
  }

  const wholeObject = !Array.isArray(whole) && whole ? whole : null;
  if (
    wholeObject &&
    wholeObject.type !== 'result' &&
    wholeObject.type !== 'assistant' &&
    ('violations' in wholeObject || 'status' in wholeObject)
  ) {
    return { text: trimmed, usage: emptyUsage };
  }

  let resultText: string | undefined;
  let resultInputTokens: number | undefined;
  let resultOutputTokens: number | undefined;
  let resultCredits: number | undefined;
  let resultError: ParsedQoderOutput['error'];
  const reportedModels = new Set<string>();

  const assistantTexts: string[] = [];
  let assistantInputTokens = 0;
  let assistantOutputTokens = 0;
  let hasAssistantInput = false;
  let hasAssistantOutput = false;
  let assistantCredits = 0;
  let hasAssistantCredits = false;

  for (const event of events) {
    const type = typeof event.type === 'string' ? event.type : '';

    if (type === 'system' && event.subtype === 'init' && typeof event.model === 'string' && event.model.trim()) {
      reportedModels.add(event.model.trim());
    } else if (type === 'result') {
      const subtype = typeof event.subtype === 'string' ? event.subtype : undefined;
      const isError = event.is_error === true || (subtype !== undefined && subtype !== 'success');
      if (isError) {
        const errorList = Array.isArray(event.errors)
          ? event.errors.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
          : [];
        const fallbackMsg = typeof event.result === 'string' && event.result.trim()
          ? event.result.trim()
          : subtype || 'execution error';
        const errorCode =
          typeof event.error_code === 'number' || typeof event.error_code === 'string'
            ? event.error_code
            : undefined;
        resultError = {
          ...(errorCode !== undefined ? { code: errorCode } : {}),
          ...(subtype ? { subtype } : {}),
          message: errorList.length > 0 ? errorList.join('; ') : fallbackMsg,
        };
      }

      if (typeof event.result === 'string') {
        resultText = event.result;
      }

      if (event.usage && typeof event.usage === 'object') {
        const u = event.usage as Record<string, unknown>;
        const input = totalInputTokensFromUsage(u);
        const output = positiveNumber(u.output_tokens ?? u.outputTokens ?? u.completion_tokens);
        if (input !== undefined) resultInputTokens = input;
        if (output !== undefined) resultOutputTokens = output;
      }

      const totalCredits = nonNegativeNumber(event.total_credits);
      if (totalCredits !== undefined) {
        resultCredits = totalCredits;
      }

      const rawModelUsage = event.modelUsage ?? event.model_usage;
      if (rawModelUsage && typeof rawModelUsage === 'object' && !Array.isArray(rawModelUsage)) {
        let modelInput = 0;
        let modelOutput = 0;
        let hasModelInput = false;
        let hasModelOutput = false;
        let modelCredits = 0;
        let hasModelCredits = false;
        for (const [modelKey, entry] of Object.entries(rawModelUsage as Record<string, unknown>)) {
          if (modelKey.trim()) reportedModels.add(modelKey.trim());
          if (!entry || typeof entry !== 'object') continue;
          const m = entry as Record<string, unknown>;
          const inp = totalInputTokensFromUsage(m);
          const out = positiveNumber(m.outputTokens ?? m.output_tokens);
          const cr = nonNegativeNumber(m.credits);
          if (inp !== undefined) {
            modelInput += inp;
            hasModelInput = true;
          }
          if (out !== undefined) {
            modelOutput += out;
            hasModelOutput = true;
          }
          if (cr !== undefined) {
            modelCredits += cr;
            hasModelCredits = true;
          }
        }
        if (resultInputTokens === undefined && hasModelInput) resultInputTokens = modelInput;
        if (resultOutputTokens === undefined && hasModelOutput) resultOutputTokens = modelOutput;
        if (resultCredits === undefined && hasModelCredits) resultCredits = modelCredits;
      }
    } else if (type === 'assistant') {
      const msg = event.message && typeof event.message === 'object'
        ? (event.message as Record<string, unknown>)
        : undefined;
      if (msg && Array.isArray(msg.content)) {
        const blocks: string[] = [];
        for (const part of msg.content) {
          if (part && typeof part === 'object') {
            const p = part as Record<string, unknown>;
            if (p.type === 'text' && typeof p.text === 'string') blocks.push(p.text);
          }
        }
        if (blocks.length > 0) assistantTexts.push(blocks.join(''));
      }
      const u = (msg?.usage ?? event.usage) as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const input = totalInputTokensFromUsage(u);
        const output = positiveNumber(u.output_tokens ?? u.outputTokens ?? u.completion_tokens);
        const cr = nonNegativeNumber(u.credits);
        if (input !== undefined) {
          assistantInputTokens += input;
          hasAssistantInput = true;
        }
        if (output !== undefined) {
          assistantOutputTokens += output;
          hasAssistantOutput = true;
        }
        if (cr !== undefined) {
          assistantCredits += cr;
          hasAssistantCredits = true;
        }
      }
    }
  }

  const inputTokens = resultInputTokens ?? (hasAssistantInput ? assistantInputTokens : undefined);
  const outputTokens = resultOutputTokens ?? (hasAssistantOutput ? assistantOutputTokens : undefined);
  // Cumulative result.total_credits takes precedence; never add request-level credits to it.
  const credits = resultCredits ?? (hasAssistantCredits ? assistantCredits : undefined);

  const creditMissingFields: Partial<ProviderUsage> =
    credits !== undefined
      ? { credits }
      : {
          creditStatus: 'unknown',
          creditUnknownReason: 'qodercli response did not report numeric credits',
        };

  const usage: ProviderUsage =
    inputTokens !== undefined || outputTokens !== undefined
      ? {
          inputTokens,
          outputTokens,
          ...creditMissingFields,
          available: true,
          source: 'provider',
        }
      : {
          ...creditMissingFields,
          available: false,
          source: 'unavailable',
        };

  const chosen =
    resultText !== undefined && resultText.trim().length > 0
      ? resultText
      : assistantTexts.length > 0
        ? assistantTexts[assistantTexts.length - 1]
        : resultText ?? trimmed;

  return {
    text: chosen,
    usage,
    ...(reportedModels.size > 0 ? { reportedModels: Array.from(reportedModels) } : {}),
    ...(resultError ? { error: resultError } : {}),
  };
}

function claudeArgs(request: ProviderCallRequest, fullPrompt: string): string[] {
  void fullPrompt;
  const args = ['--print'];
  if (request.restricted) args.push('--permission-mode', 'plan');
  const model = nonEmptyModel(request);
  if (model) args.push('--model', model);
  return args;
}

function geminiArgs(request: ProviderCallRequest, fullPrompt: string): string[] {
  const args: string[] = [];
  const model = nonEmptyModel(request);
  if (model) args.push('-m', model);
  if (request.restricted) args.push('--approval-mode', 'plan');
  // Prompt is passed as an argv element: no shell, no command substitution (#47).
  args.push('-p', fullPrompt);
  return args;
}

function kiroArgs(request: ProviderCallRequest, fullPrompt: string): string[] {
  void fullPrompt;
  // No tools trusted, non-interactive, prompt on stdin.
  const args = ['chat', '--no-interactive', '--trust-tools='];
  const model = nonEmptyModel(request);
  if (model) args.push('--model', model);
  return args;
}

function codexArgs(request: ProviderCallRequest, fullPrompt: string): string[] {
  void fullPrompt;
  const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check'];
  const model = nonEmptyModel(request);
  if (model) args.push('-m', model);
  // '-' reads the prompt from stdin, avoiding argv size limits.
  args.push('-');
  return args;
}

function qoderArgs(request: ProviderCallRequest, fullPrompt: string): string[] {
  void fullPrompt;
  // Fresh headless session: disable built-in tools, MCP servers, and repo-local
  // settings/hooks; never persist sessions; enforce default permissions; emit JSON.
  const args = [
    '--tools', '',
    '--print',
    '--output-format', 'json',
    '--no-session-persistence',
    '--permission-mode', 'default',
    '--strict-mcp-config',
    '--setting-sources', 'user',
  ];
  const model = nonEmptyModel(request);
  if (model) args.push('--model', model);
  const maxOutputTokens =
    request.maxOutputTokens !== undefined && Number.isFinite(request.maxOutputTokens)
      ? Math.floor(request.maxOutputTokens)
      : 0;
  if (maxOutputTokens > 0) {
    args.push('--max-output-tokens', String(maxOutputTokens));
  }
  return args;
}

type CliProviderName = 'claude-cli' | 'gemini-cli' | 'kiro-cli' | 'codex-cli' | 'qoder-cli';

const CLI_SPECS: Record<CliProviderName, CliSpec> = {
  'claude-cli': {
    name: 'claude-cli',
    command: 'claude',
    minVersion: [1, 0, 0],
    authHint: 'Run "claude auth login" (or start claude once) to authorize the installed CLI.',
    stdinPrompt: true,
    reportsUsage: false,
    buildArgs: claudeArgs,
  },
  'gemini-cli': {
    name: 'gemini-cli',
    command: 'gemini',
    minVersion: [0, 1, 0],
    authHint: 'Run the gemini CLI once and complete its login flow.',
    stdinPrompt: false,
    reportsUsage: false,
    buildArgs: geminiArgs,
  },
  'kiro-cli': {
    name: 'kiro-cli',
    command: 'kiro-cli',
    minVersion: [3, 0, 0],
    authHint: 'Run "kiro-cli login" (or authenticate with kiro-cli).',
    stdinPrompt: true,
    reportsUsage: false,
    buildArgs: kiroArgs,
  },
  'codex-cli': {
    name: 'codex-cli',
    command: 'codex',
    minVersion: [0, 1, 0],
    authHint: 'Run "codex login" and confirm with "codex login status".',
    stdinPrompt: true,
    reportsUsage: true,
    buildArgs: codexArgs,
  },
  'qoder-cli': {
    name: 'qoder-cli',
    command: 'qodercli',
    minVersion: [1, 2, 0],
    authHint: 'Run "qodercli login" (or set QODER_PERSONAL_ACCESS_TOKEN) and verify with "qodercli status".',
    stdinPrompt: true,
    reportsUsage: true,
    buildArgs: qoderArgs,
  },
};

/** Create a typed CLI adapter, optionally overriding the spec (used by tests). */
export function createCliAdapter(
  name: CliProviderName,
  overrides: CliAdapterSpecOverrides = {},
  runner: ProcessRunner = defaultProcessRunner,
): ProviderAdapter {
  const spec: CliSpec = { ...CLI_SPECS[name], ...overrides };
  const capabilities = withUsage(CLI_CAPABILITIES, spec.reportsUsage);

  const adapter: ProviderAdapter = {
    name: spec.name,
    transport: 'subscription',
    capabilities,
    authHint: spec.authHint,

    checkCapability(purpose: ProviderPurpose): void {
      if (purpose === 'review' && !capabilities.review) {
        throw new ProviderError(
          'missing-capability',
          spec.name,
          `Provider ${spec.name} does not support the review purpose.`,
        );
      }
      if (purpose === 'verification' && !capabilities.verification) {
        throw new ProviderError(
          'missing-capability',
          spec.name,
          `Provider ${spec.name} does not support the verification purpose.`,
        );
      }
      if (!capabilities.structuredJson) {
        throw new ProviderError(
          'missing-capability',
          spec.name,
          `Provider ${spec.name} does not support structured JSON output.`,
        );
      }
      if (!capabilities.freshSession) {
        throw new ProviderError(
          'missing-capability',
          spec.name,
          `Provider ${spec.name} cannot start a fresh session.`,
        );
      }
    },

    async discover(options: ProviderDiscoveryOptions = {}): Promise<ProviderDiscoveryResult> {
      const timeoutMs = options.timeoutMs ?? 3000;
      const r = await runner(spec.command, ['--version'], {
        timeoutMs,
        signal: options.signal,
        maxBuffer: 1024 * 1024,
      });

      const base = {
        provider: spec.name,
        capabilities,
        transport: adapter.transport,
      } as const;

      if (r.aborted) {
        return { ...base, available: false, reason: `version check cancelled for ${spec.name}` };
      }
      if (r.timedOut) {
        return { ...base, available: false, reason: `version check timed out for ${spec.name}` };
      }
      if (r.error) {
        const code = r.error.code;
        const detail = code === 'ENOENT'
          ? `not installed ("${spec.command}" not found)`
          : compactDiagnostic(r.error.message);
        return { ...base, available: false, reason: `${detail}. ${spec.authHint}` };
      }
      if (r.status !== 0) {
        const detail = compactDiagnostic(r.stderr || r.stdout) || `status ${r.status}`;
        return { ...base, available: false, reason: `version check failed (${detail}). ${spec.authHint}` };
      }

      const version = parseVersion(`${r.stdout}\n${r.stderr}`);
      if (!version) {
        return {
          ...base,
          available: false,
          reason: `could not determine ${spec.name} version from "${spec.command} --version".`,
        };
      }
      if (compareVersions(version, spec.minVersion) < 0) {
        return {
          ...base,
          available: false,
          version: formatVersion(version),
          reason:
            `${spec.name} ${formatVersion(version)} is older than the supported minimum ` +
            `${formatVersion(spec.minVersion)}.`,
        };
      }

      return {
        ...base,
        available: true,
        version: formatVersion(version),
      };
    },

    async call(request: ProviderCallRequest): Promise<ProviderCallResult> {
      adapter.checkCapability(request.purpose);

      const fullPrompt = `${request.systemPrompt}\n\n${request.userPrompt}`;
      const args = spec.buildArgs(request, fullPrompt);
      const timeoutMs = request.timeoutMs ?? 120_000;
      const secrets = [request.apiKey];

      const r = await runner(spec.command, args, {
        cwd: request.root,
        input: spec.stdinPrompt ? fullPrompt : undefined,
        timeoutMs,
        signal: request.signal,
      });

      const qoderCreditDiag = (): Record<string, unknown> => {
        if (!providerMetersCredits(spec.name)) return {};
        if (r.stdout && r.stdout.trim()) {
          const partial = parseQoderCliOutput(r.stdout);
          if (typeof partial.usage.credits === 'number' && Number.isFinite(partial.usage.credits)) {
            return { providerCredits: partial.usage.credits, creditStatus: 'reported' };
          }
        }
        return { creditStatus: 'unknown' };
      };

      if (r.aborted) {
        throw new ProviderError(
          'cancelled',
          spec.name,
          `Provider call cancelled (${spec.name}).`,
          {
            command: spec.command,
            args: sanitizeArgs(args, fullPrompt),
            exitCode: r.status,
            aborted: true,
            ...qoderCreditDiag(),
          },
        );
      }
      if (r.timedOut) {
        throw new ProviderError(
          'timeout',
          spec.name,
          `Provider call timed out after ${timeoutMs}ms (${spec.name}).`,
          {
            command: spec.command,
            args: sanitizeArgs(args, fullPrompt),
            exitCode: r.status,
            timedOut: true,
            timeoutMs,
            ...qoderCreditDiag(),
          },
        );
      }
      if (r.error) {
        const code = r.error.code;
        const detail = code === 'ENOENT'
          ? `executable "${spec.command}" not found. ${spec.authHint}`
          : compactDiagnostic(r.error.message, secrets);
        throw new ProviderError(
          code === 'ENOENT' ? 'unavailable' : 'nonzero-exit',
          spec.name,
          `Provider call failed (${spec.name}): ${detail}`,
          {
            command: spec.command,
            args: sanitizeArgs(args, fullPrompt),
            ...(code === 'ENOENT' ? { creditStatus: 'not-applicable' } : qoderCreditDiag()),
          },
        );
      }

      if (r.status !== 0) {
        const diagnostic = compactDiagnostic(`${r.stderr}\n${r.stdout}`, secrets);
        const exitDiag = {
          command: spec.command,
          args: sanitizeArgs(args, fullPrompt),
          exitCode: r.status,
          ...qoderCreditDiag(),
        };
        if (spec.name === 'qoder-cli' && r.status === 130) {
          throw new ProviderError(
            'cancelled',
            spec.name,
            `Provider call cancelled (${spec.name}).`,
            exitDiag,
          );
        }
        const authFailure =
          (spec.name === 'qoder-cli' && r.status === 41) ||
          AUTH_FAILURE_PATTERN.test(diagnostic);
        if (authFailure) {
          throw new ProviderError(
            'authentication',
            spec.name,
            `Provider authentication failed (${spec.name}): ${diagnostic || 'not authorized'}. ${spec.authHint}`,
            exitDiag,
          );
        }
        if (spec.name === 'qoder-cli' && (r.status === 42 || r.status === 52)) {
          throw new ProviderError(
            'configuration',
            spec.name,
            `Provider configuration error (${spec.name}, exit ${r.status})${diagnostic ? `: ${diagnostic}` : ''}`,
            exitDiag,
          );
        }
        throw new ProviderError(
          'nonzero-exit',
          spec.name,
          `Provider call failed (${spec.name}): exited with status ${r.status}` +
            `${diagnostic ? `: ${diagnostic}` : ''}`,
          exitDiag,
        );
      }

      const requestedModel = nonEmptyModel(request);
      if ((spec.name === 'kiro-cli' || spec.name === 'qoder-cli') && requestedModel) {
        const modelDiagnostic = compactDiagnostic(r.stderr, secrets);
        if (modelDiagnostic && MODEL_PIN_WARNING_PATTERN.test(modelDiagnostic)) {
          throw new ProviderError(
            'configuration',
            spec.name,
            `Provider ${spec.name} could not honor requested model "${requestedModel}": ${modelDiagnostic}`,
            {
              command: spec.command,
              args: sanitizeArgs(args, fullPrompt),
              exitCode: r.status,
              ...qoderCreditDiag(),
            },
          );
        }
      }

      let parsed: { text: string; usage: ProviderUsage; reportedModels?: string[] };
      if (spec.name === 'codex-cli') {
        parsed = parseCodexCliOutput(r.stdout);
      } else if (spec.name === 'qoder-cli') {
        const qoder = parseQoderCliOutput(r.stdout);
        if (qoder.error) {
          const detail = compactDiagnostic(qoder.error.message, secrets);
          const code = qoder.error.code;
          const diag = {
            command: spec.command,
            args: sanitizeArgs(args, fullPrompt),
            exitCode: r.status,
            ...(code !== undefined ? { errorCode: code } : {}),
            ...(qoder.error.subtype ? { subtype: qoder.error.subtype } : {}),
            ...(typeof qoder.usage.credits === 'number' && Number.isFinite(qoder.usage.credits)
              ? { providerCredits: qoder.usage.credits, creditStatus: 'reported' }
              : { creditStatus: 'unknown' }),
          };
          if (code === 105 || AUTH_FAILURE_PATTERN.test(detail)) {
            throw new ProviderError(
              'authentication',
              spec.name,
              `Provider authentication failed (${spec.name}${code !== undefined ? `, error_code ${code}` : ''}): ${detail || 'not authorized'}. ${spec.authHint}`,
              diag,
            );
          }
          if (typeof code === 'number' && QODER_QUOTA_ERROR_CODES.has(code)) {
            throw new ProviderError(
              'configuration',
              spec.name,
              `Provider quota or credits exhausted (${spec.name}, error_code ${code}): ${detail}`,
              diag,
            );
          }
          if (code === 430 || (requestedModel && MODEL_PIN_WARNING_PATTERN.test(detail))) {
            throw new ProviderError(
              'configuration',
              spec.name,
              `Provider configuration error (${spec.name}${code !== undefined ? `, error_code ${code}` : ''}): ${detail}`,
              diag,
            );
          }
          throw new ProviderError(
            'nonzero-exit',
            spec.name,
            `Provider call failed (${spec.name}, ${qoder.error.subtype ?? 'error'}${code !== undefined ? `, error_code ${code}` : ''}): ${detail}`,
            diag,
          );
        }
        parsed = {
          text: qoder.text,
          usage: qoder.usage,
          ...(qoder.reportedModels ? { reportedModels: qoder.reportedModels } : {}),
        };
      } else {
        parsed = { text: r.stdout, usage: { available: false, source: 'unavailable' } };
      }

      return {
        text: parsed.text,
        usage: parsed.usage,
        diagnostics: {
          provider: spec.name,
          command: spec.command,
          args: sanitizeArgs(args, fullPrompt),
          exitCode: r.status,
          ...(parsed.reportedModels ? { reportedModels: parsed.reportedModels } : {}),
        },
      };
    },
  };

  return adapter;
}
