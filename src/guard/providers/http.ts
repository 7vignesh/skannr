/**
 * HTTP provider adapters (OpenAI-compatible, Gemini API, local Ollama).
 *
 * Prompts leave the machine only for OpenAI/Gemini; Ollama uses loopback by
 * default. All calls honor cancellation/timeouts and only report usage when the
 * provider actually returned token counts.
 */

import { compactDiagnostic, ProviderError } from './errors';
import type {
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderDiscoveryResult,
  ProviderPurpose,
  ProviderTransport,
  ProviderUsage,
} from './types';

const HTTP_CAPABILITIES: ProviderCapabilities = {
  review: true,
  verification: true,
  structuredJson: true,
  freshSession: true,
  readOnly: true,
  reportsUsage: true,
};

export function isLoopbackUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

function checkPurpose(name: string, purpose: ProviderPurpose): void {
  if (purpose === 'review' && !HTTP_CAPABILITIES.review) {
    throw new ProviderError('missing-capability', name, `Provider ${name} does not support the review purpose.`);
  }
  if (purpose === 'verification' && !HTTP_CAPABILITIES.verification) {
    throw new ProviderError('missing-capability', name, `Provider ${name} does not support the verification purpose.`);
  }
  if (!HTTP_CAPABILITIES.structuredJson || !HTTP_CAPABILITIES.freshSession) {
    throw new ProviderError('missing-capability', name, `Provider ${name} lacks a required capability.`);
  }
}

interface CallControl {
  signal: AbortSignal;
  cleanup(): void;
  wasTimedOut(): boolean;
  wasAborted(): boolean;
}

function createCallControl(signal: AbortSignal | undefined, timeoutMs: number | undefined): CallControl {
  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  let timer: NodeJS.Timeout | undefined;

  const onAbort = (): void => {
    aborted = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup(): void {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
    wasTimedOut: () => timedOut,
    wasAborted: () => aborted || Boolean(signal?.aborted),
  };
}

function mapAbort(name: string, timeoutMs: number | undefined, control: CallControl): ProviderError {
  if (control.wasAborted() && !control.wasTimedOut()) {
    return new ProviderError('cancelled', name, `Provider call cancelled (${name}).`);
  }
  return new ProviderError(
    'timeout',
    name,
    `Provider call timed out after ${timeoutMs ?? 120_000}ms (${name}).`,
  );
}

function unavailableUsage(): ProviderUsage {
  return { available: false, source: 'unavailable' };
}

function makeUsage(inputTokens?: number, outputTokens?: number): ProviderUsage {
  if (inputTokens === undefined && outputTokens === undefined) return unavailableUsage();
  return { inputTokens, outputTokens, available: true, source: 'provider' };
}

async function callOllama(
  request: ProviderCallRequest,
): Promise<ProviderCallResult> {
  const baseUrl = request.baseUrl || process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
  const url = `${baseUrl.replace(/\/$/, '')}/api/chat`;
  const timeoutMs = request.timeoutMs ?? 120_000;
  const control = createCallControl(request.signal, timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: request.model || 'llama3',
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userPrompt },
        ],
        stream: false,
        format: 'json',
        ...(request.maxOutputTokens !== undefined
          ? { options: { num_predict: request.maxOutputTokens } }
          : {}),
      }),
      signal: control.signal,
    });

    if (!response.ok) {
      const detail = compactDiagnostic(await response.text().catch(() => ''));
      throw new ProviderError(
        response.status === 401 || response.status === 403 ? 'authentication' : 'nonzero-exit',
        'ollama',
        `Ollama error: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ''}`,
      );
    }

    const data = await response.json() as any;
    const input = typeof data.prompt_eval_count === 'number' ? data.prompt_eval_count : undefined;
    const output = typeof data.eval_count === 'number' ? data.eval_count : undefined;
    return {
      text: data.message?.content ?? '',
      usage: makeUsage(input, output),
      diagnostics: { provider: 'ollama', command: url },
    };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (control.signal.aborted) throw mapAbort('ollama', timeoutMs, control);
    throw new ProviderError(
      'unavailable',
      'ollama',
      `Ollama error: ${compactDiagnostic(err instanceof Error ? err.message : String(err))}`,
    );
  } finally {
    control.cleanup();
  }
}

async function callOpenAI(
  request: ProviderCallRequest,
): Promise<ProviderCallResult> {
  const baseUrl = request.baseUrl || 'https://api.openai.com/v1';
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const timeoutMs = request.timeoutMs ?? 120_000;

  if (!request.apiKey) {
    throw new ProviderError(
      'authentication',
      'openai',
      'No API key. Set OPENAI_API_KEY or SKANNR_GUARD_API_KEY.',
    );
  }

  const control = createCallControl(request.signal, timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userPrompt },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
        ...(request.maxOutputTokens !== undefined
          ? { max_tokens: request.maxOutputTokens }
          : {}),
      }),
      signal: control.signal,
    });

    if (!response.ok) {
      const detail = compactDiagnostic(await response.text().catch(() => ''), [request.apiKey]);
      const auth = response.status === 401 || response.status === 403;
      throw new ProviderError(
        auth ? 'authentication' : 'nonzero-exit',
        'openai',
        auth
          ? `Provider authentication failed (openai): ${response.status} ${response.statusText}${detail ? `: ${detail}` : ''}. Check OPENAI_API_KEY.`
          : `OpenAI API error: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ''}`,
      );
    }

    const data = await response.json() as any;
    const usage = data.usage;
    return {
      text: data.choices?.[0]?.message?.content ?? '',
      usage: makeUsage(
        typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
        typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined,
      ),
      diagnostics: { provider: 'openai', command: url },
    };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (control.signal.aborted) throw mapAbort('openai', timeoutMs, control);
    throw new ProviderError(
      'unavailable',
      'openai',
      `Provider call failed (openai): ${compactDiagnostic(err instanceof Error ? err.message : String(err), [request.apiKey])}`,
    );
  } finally {
    control.cleanup();
  }
}

async function callGemini(
  request: ProviderCallRequest,
): Promise<ProviderCallResult> {
  const timeoutMs = request.timeoutMs ?? 120_000;
  if (!request.apiKey) {
    throw new ProviderError(
      'authentication',
      'gemini',
      'No API key. Set GEMINI_API_KEY or SKANNR_GUARD_API_KEY.',
    );
  }

  const control = createCallControl(request.signal, timeoutMs);
  if (control.signal.aborted) {
    control.cleanup();
    throw mapAbort('gemini', timeoutMs, control);
  }
  const abortPromise = new Promise<never>((_, reject) => {
    control.signal.addEventListener('abort', () => reject(mapAbort('gemini', timeoutMs, control)), { once: true });
  });

  try {
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(request.apiKey);
    const model = genAI.getGenerativeModel({
      model: request.model,
      generationConfig: {
        responseMimeType: 'application/json',
        ...(request.maxOutputTokens !== undefined
          ? { maxOutputTokens: request.maxOutputTokens }
          : {}),
      },
    });

    const result = await Promise.race([
      model.generateContent({
        contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
        systemInstruction: { role: 'system', parts: [{ text: request.systemPrompt }] },
      }),
      abortPromise,
    ]);

    const usageMetadata = (result.response as any).usageMetadata;
    return {
      text: result.response.text(),
      usage: makeUsage(
        typeof usageMetadata?.promptTokenCount === 'number' ? usageMetadata.promptTokenCount : undefined,
        typeof usageMetadata?.candidatesTokenCount === 'number' ? usageMetadata.candidatesTokenCount : undefined,
      ),
      diagnostics: { provider: 'gemini' },
    };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (control.signal.aborted) throw mapAbort('gemini', timeoutMs, control);
    const message = compactDiagnostic(err instanceof Error ? err.message : String(err), [request.apiKey]);
    const auth = /api\s*key|unauthori[sz]ed|401|403|authentication/i.test(message);
    throw new ProviderError(
      auth ? 'authentication' : 'unavailable',
      'gemini',
      auth
        ? `Provider authentication failed (gemini): ${message}. Check GEMINI_API_KEY.`
        : `Provider call failed (gemini): ${message}`,
    );
  } finally {
    control.cleanup();
  }
}

function makeHttpAdapter(
  name: 'openai' | 'gemini' | 'ollama',
  transport: ProviderTransport,
  call: (request: ProviderCallRequest) => Promise<ProviderCallResult>,
): ProviderAdapter {
  return {
    name,
    transport,
    capabilities: HTTP_CAPABILITIES,
    authHint: name === 'ollama'
      ? 'Start a local Ollama server (default http://localhost:11434) or set OLLAMA_BASE_URL.'
      : name === 'openai'
        ? 'Set OPENAI_API_KEY (and optionally OPENAI_BASE_URL).'
        : 'Set GEMINI_API_KEY.',

    checkCapability(purpose: ProviderPurpose): void {
      checkPurpose(name, purpose);
    },

    async discover(): Promise<ProviderDiscoveryResult> {
      return {
        provider: name,
        available: true,
        capabilities: HTTP_CAPABILITIES,
        transport,
      };
    },

    call(request: ProviderCallRequest): Promise<ProviderCallResult> {
      checkPurpose(name, request.purpose);
      return call(request);
    },
  };
}

export const ollamaAdapter: ProviderAdapter = makeHttpAdapter('ollama', 'local', callOllama);
export const openaiAdapter: ProviderAdapter = makeHttpAdapter('openai', 'byok', callOpenAI);
export const geminiAdapter: ProviderAdapter = makeHttpAdapter('gemini', 'byok', callGemini);
