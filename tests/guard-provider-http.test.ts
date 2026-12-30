/**
 * HTTP/Ollama adapter tests with mocked fetch/clock-free waits. No network.
 */

import { getProviderAdapter, ProviderError } from '../src/guard/providers';
import type { ProviderCallRequest } from '../src/guard/providers';

const GOOD = JSON.stringify({ violations: [], status: 'pass', summary: 'ok' });

function request(overrides: Partial<ProviderCallRequest> = {}): ProviderCallRequest {
  return {
    purpose: 'review',
    systemPrompt: 'system',
    userPrompt: 'user',
    model: 'm',
    restricted: true,
    ...overrides,
  };
}

describe('HTTP provider adapters', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('OpenAI returns structured text and reported usage', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        choices: [{ message: { content: GOOD } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      }),
      text: async () => '',
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = getProviderAdapter('openai');
    expect(adapter.transport).toBe('byok');
    const result = await adapter.call(request({ apiKey: 'sk-test-key-123456', maxOutputTokens: 1234 }));
    expect(result.text).toBe(GOOD);
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 30, available: true, source: 'provider' });
    expect(result.diagnostics).not.toHaveProperty('apiKey');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const openAiBody = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(openAiBody.max_tokens).toBe(1234);
  });

  it('OpenAI reports unavailable usage when the API omits token counts', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ choices: [{ message: { content: GOOD } }] }),
      text: async () => '',
    })) as unknown as typeof fetch;

    const result = await getProviderAdapter('openai').call(
      request({ apiKey: 'sk-test-key-123456' }),
    );
    expect(result.usage).toEqual({ available: false, source: 'unavailable' });
  });

  it('OpenAI maps 401 to an authentication error without echoing the key', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => 'invalid key sk-test-key-123456',
    })) as unknown as typeof fetch;

    const err = await getProviderAdapter('openai')
      .call(request({ apiKey: 'sk-test-key-123456' }))
      .then(() => null, (e: ProviderError) => e);
    expect(err?.code).toBe('authentication');
    expect(err?.message).toContain('authentication failed');
    expect(err?.message).not.toContain('sk-test-key-123456');
  });

  it('requires a key for OpenAI and Gemini and never calls fetch without one', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      getProviderAdapter('openai').call(request({ apiKey: undefined })),
    ).rejects.toMatchObject({ code: 'authentication', message: /OPENAI_API_KEY/ });
    await expect(
      getProviderAdapter('gemini').call(request({ apiKey: undefined })),
    ).rejects.toMatchObject({ code: 'authentication', message: /GEMINI_API_KEY/ });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Ollama uses the loopback default and reports available usage counts', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        message: { content: GOOD },
        prompt_eval_count: 50,
        eval_count: 10,
      }),
      text: async () => '',
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = getProviderAdapter('ollama');
    expect(adapter.transport).toBe('local');
    const result = await adapter.call(request({ model: 'llama3', maxOutputTokens: 777 }));
    expect(result.usage).toEqual({ inputTokens: 50, outputTokens: 10, available: true, source: 'provider' });
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:11434/api/chat', expect.anything());
    const ollamaBody = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(ollamaBody.options).toEqual({ num_predict: 777 });
  });

  it('honors timeout and cancellation signals and distinguishes them', async () => {
    const hangingFetch = jest.fn((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }));
    global.fetch = hangingFetch as unknown as typeof fetch;

    const timed = await getProviderAdapter('ollama')
      .call(request({ timeoutMs: 20 }))
      .then(() => null, (e: ProviderError) => e);
    expect(timed?.code).toBe('timeout');
    expect(timed?.message).toMatch(/timed out after 20ms/);

    const ac = new AbortController();
    const pending = getProviderAdapter('ollama')
      .call(request({ timeoutMs: 5000, signal: ac.signal }))
      .then(() => null, (e: ProviderError) => e);
    setTimeout(() => ac.abort(), 20);
    const cancelled = await pending;
    expect(cancelled?.code).toBe('cancelled');
    expect(cancelled?.message).toMatch(/cancelled/i);
  });
});
