import { inspect } from 'util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from '@anthropic-ai/sdk';
import { z } from 'zod';
import { getCatalogProvider } from '../contracts/aiCatalog';
import { bindCapabilities } from '../services/ai/capabilities';
import { CLASSIFICATION_CONTRACT } from '../services/ai/contracts';
import { JobExtractionV12Schema } from '../services/ai/extractionVersions';
import { ProviderFailure } from '../services/ai/errors';
import { classifyAnthropicError, createAnthropicClient } from '../services/ai/providers/anthropic';
import { strictJsonSchema } from '../services/ai/providers/jsonSchema';

const create = vi.fn();
const retrieve = vi.fn();
vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  const AnthropicMock = vi.fn().mockImplementation(function () {
    return { messages: { create }, models: { retrieve } };
  });
  return { ...actual, default: AnthropicMock, Anthropic: AnthropicMock };
});

const SENTINEL = 'sk-ant-test-SENTINEL private email body';
const apiError = (
  status: number,
  type?: string,
  message = SENTINEL,
  headers: Record<string, string> = {},
) =>
  APIError.generate(
    status,
    { type: 'error', error: { type, message } },
    undefined,
    new Headers(headers),
  );
/** What Node's fetch throws when a connection fails: the system or undici error is its cause. */
const fetchFailed = (code: string) =>
  new TypeError(`fetch failed ${SENTINEL}`, {
    cause: Object.assign(new Error(`connect ${code} ${SENTINEL}`), { code }),
  });
const connectionError = (code: string) =>
  new APIConnectionError({ message: 'Connection error.', cause: fetchFailed(code) });
const failure = (pending: Promise<unknown>) =>
  pending.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: ProviderFailure) => err,
  );

const claude = getCatalogProvider('anthropic')!;
const [haiku, sonnet] = claude.models;
const client = () => createAnthropicClient(claude, 'sk-ant-test-key');
const usage = { input_tokens: 30, output_tokens: 12 };
const toolReply = (input: unknown, extra: object = {}, name = 'email_relevance') => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 't', name, input }],
  usage,
  ...extra,
});
const textReply = (text: string, extra: object = {}) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text }],
  usage,
  ...extra,
});
const extraction = Object.fromEntries(
  Object.keys(JobExtractionV12Schema.shape).map((k) => [k, null]),
);

beforeEach(() => vi.clearAllMocks());

describe('Anthropic error mapping (plan §3.6)', () => {
  it.each([
    ['401 authentication_error', apiError(401, 'authentication_error'), 'KEY_REJECTED'],
    ['billing_error', apiError(400, 'billing_error'), 'ACCOUNT_OR_BILLING'],
    [
      '400 low credit balance',
      apiError(400, 'invalid_request_error', 'Your credit balance is too low to access the API.'),
      'ACCOUNT_OR_BILLING',
    ],
    ['403 permission_error', apiError(403, 'permission_error'), 'ACCOUNT_OR_BILLING'],
    ['404 not_found_error', apiError(404, 'not_found_error'), 'MODEL_UNAVAILABLE'],
    ['429 rate_limit_error', apiError(429, 'rate_limit_error'), 'RATE_LIMITED'],
    ['529 overloaded_error', apiError(529, 'overloaded_error'), 'PROVIDER_BUSY'],
    ['529 with no error type', apiError(529), 'PROVIDER_BUSY'],
    ['500 api_error', apiError(500, 'api_error'), 'PROVIDER_BUSY'],
    ['503', apiError(503), 'PROVIDER_BUSY'],
    ['504 timeout_error', apiError(504, 'timeout_error'), 'PROVIDER_BUSY'],
    ['409 conflict', apiError(409), 'PROVIDER_BUSY'],
    ['408 (not in the busy list)', apiError(408), 'OUTCOME_UNKNOWN'],
    ['502 (not in the busy list)', apiError(502), 'OUTCOME_UNKNOWN'],
    ['other 400', apiError(400, 'invalid_request_error'), 'INVALID_REQUEST'],
    ['413', apiError(413, 'request_too_large'), 'INVALID_REQUEST'],
    ['timeout', new APIConnectionTimeoutError({ message: SENTINEL }), 'OUTCOME_UNKNOWN'],
    ['unknown error', new Error(SENTINEL), 'OUTCOME_UNKNOWN'],
  ])('%s → %s, carrying no provider text', (_label, err, kind) => {
    const mapped = classifyAnthropicError(err);
    expect(mapped.kind).toBe(kind);
    expect(`${JSON.stringify(mapped)} ${inspect(mapped)} ${mapped.stack}`).not.toContain(
      'SENTINEL',
    );
    expect(`${JSON.stringify(mapped)}`).not.toContain('credit balance');
  });

  it.each([
    [
      "the library's own timer",
      Object.assign(new APIConnectionTimeoutError(), {
        cause: new DOMException('This operation was aborted', 'AbortError'),
      }),
      'TIMEOUT',
    ],
    ['a timeout with no cause', new APIConnectionTimeoutError({ message: SENTINEL }), 'TIMEOUT'],
    [
      'undici connect timeout (the library drops its cause)',
      new APIConnectionTimeoutError(),
      'TIMEOUT',
    ],
    ['no DNS answer', connectionError('ENOTFOUND'), 'NETWORK', 'ENOTFOUND'],
    ['connection refused', connectionError('ECONNREFUSED'), 'NETWORK', 'ECONNREFUSED'],
    ['dropped after sending', connectionError('ECONNRESET'), 'NETWORK_AFTER_SEND', 'ECONNRESET'],
    [
      'closed while reading the answer',
      new TypeError('terminated', {
        cause: Object.assign(new Error(SENTINEL), { code: 'UND_ERR_SOCKET' }),
      }),
      'NETWORK_AFTER_SEND',
      'UND_ERR_SOCKET',
    ],
    [
      'a connection error with no code',
      new APIConnectionError({ message: SENTINEL }),
      'NETWORK_AFTER_SEND',
    ],
    ['an abort we never ask for', new APIUserAbortError({ message: SENTINEL }), 'UNCLASSIFIED'],
    ['unknown error', new Error(SENTINEL), 'UNCLASSIFIED'],
  ])('%s with no answer: cause %s', (_label, err, failureCause, networkCode?: string) => {
    const mapped = classifyAnthropicError(err);
    // A request that never left is busy (no try used); anything else is no answer in time.
    const kind = failureCause === 'NETWORK' ? 'PROVIDER_BUSY' : 'OUTCOME_UNKNOWN';
    expect(mapped).toMatchObject({ kind, failureCause, networkCode });
    expect(`${JSON.stringify(mapped)} ${inspect(mapped)} ${mapped.stack}`).not.toContain(
      'SENTINEL',
    );
  });

  it.each([409, 500, 503, 504, 529])(
    '%i is an answer, not a deadline: cause PROVIDER_ANSWER',
    (status) => {
      expect(classifyAnthropicError(apiError(status))).toMatchObject({
        failureCause: 'PROVIDER_ANSWER',
      });
    },
  );

  it("keeps Anthropic's request ID, so a failure can be found with Anthropic, and only an ID", () => {
    expect(
      classifyAnthropicError(
        apiError(529, 'overloaded_error', 'x', { 'request-id': 'req_011CSHoEeqs5C35K2UUqR7Fy' }),
      ),
    ).toMatchObject({ kind: 'PROVIDER_BUSY', providerRequestId: 'req_011CSHoEeqs5C35K2UUqR7Fy' });
    expect(classifyAnthropicError(apiError(529)).providerRequestId).toBeUndefined();
    const odd = classifyAnthropicError(
      apiError(529, 'overloaded_error', 'x', { 'request-id': `req ${SENTINEL}` }),
    );
    expect(odd.providerRequestId).toBeUndefined();
    expect(`${JSON.stringify(odd)} ${inspect(odd)}`).not.toContain('SENTINEL');
  });

  it('keeps the error type token and the retry-after delay', () => {
    expect(
      classifyAnthropicError(apiError(429, 'rate_limit_error', 'x', { 'retry-after': '12' })),
    ).toMatchObject({
      providerCode: 'rate_limit_error',
      retryAfterMs: 12_000,
    });
  });
});

describe('Anthropic adapter', () => {
  it('uses the catalog endpoint, no hidden retries, and no token from the environment', async () => {
    create.mockResolvedValue(
      toolReply({ decision: 'IRRELEVANT', confidence: 1, reasoning: 'r', category: null }),
    );
    await bindCapabilities(client(), { fast: haiku, detailed: haiku }).classifier.classifyRelevance(
      { subject: 's' },
    );
    expect(Anthropic).toHaveBeenCalledWith({
      apiKey: 'sk-ant-test-key',
      authToken: null,
      baseURL: 'https://api.anthropic.com',
      maxRetries: 0,
    });
  });

  it('builds the answer format before calling Anthropic, so its error is never taken for an answer', async () => {
    const unbuildable = { ...CLASSIFICATION_CONTRACT, schema: z.object({ at: z.date() }) };
    const error = await failure(
      client().generateStructured({ contract: unbuildable, model: haiku, input: 'x' }),
    );
    expect(error).not.toBeInstanceOf(ProviderFailure);
    expect(create).not.toHaveBeenCalled();
  });

  it('forces a tool call with the strict schema when the model uses tool mode', async () => {
    create.mockResolvedValue(
      toolReply({ decision: 'RELEVANT', confidence: 0.9, reasoning: 'r', category: 'INTERVIEW' }),
    );
    const result = await bindCapabilities(client(), {
      fast: haiku,
      detailed: haiku,
    }).classifier.classifyRelevance({ subject: 'Interview' });
    const [body, options] = create.mock.calls[0];
    expect(body).toMatchObject({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 2048,
      system: CLASSIFICATION_CONTRACT.instructions,
      messages: [{ role: 'user', content: JSON.stringify({ subject: 'Interview' }) }],
      temperature: 0.1,
      tools: [
        { name: 'email_relevance', input_schema: strictJsonSchema(CLASSIFICATION_CONTRACT.schema) },
      ],
      tool_choice: { type: 'tool', name: 'email_relevance' },
    });
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('output_config');
    expect(options).toEqual({ timeout: 30_000 });
    expect(result).toMatchObject({
      data: { category: 'INTERVIEW' },
      usage: { inputTokens: 30, outputTokens: 12 },
    });
  });

  it('uses native JSON-schema output when the model supports it', async () => {
    create.mockResolvedValue(textReply(JSON.stringify(extraction)));
    const result = await bindCapabilities(client(), {
      fast: haiku,
      detailed: sonnet,
    }).analyzer.extractJobData('body');
    const [body, options] = create.mock.calls[0];
    expect(body).toMatchObject({
      model: 'claude-sonnet-5-5',
      output_config: { format: { type: 'json_schema' } },
    });
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('temperature');
    expect(options).toEqual({ timeout: 60_000 });
    expect(result.data.companyName).toBeNull();
  });

  it('turns a null optional field back into an absent one', async () => {
    create.mockResolvedValue(
      toolReply({ decision: 'IRRELEVANT', confidence: 0.9, reasoning: 'r', category: null }),
    );
    const result = await bindCapabilities(client(), {
      fast: haiku,
      detailed: haiku,
    }).classifier.classifyRelevance({ subject: 's' });
    expect(result.data).toEqual({ decision: 'IRRELEVANT', confidence: 0.9, reasoning: 'r' });
  });

  it.each([
    [
      'truncated output',
      toolReply({ decision: 'RELEVANT' }, { stop_reason: 'max_tokens' }),
      'max_tokens',
    ],
    ['a refusal', textReply(SENTINEL, { stop_reason: 'refusal' }), 'refusal'],
    ['no tool call', textReply(`no tool ${SENTINEL}`), undefined],
    ['schema-invalid input', toolReply({ decision: 'MAYBE', reasoning: SENTINEL }), undefined],
  ])(
    'reports %s as INVALID_OUTPUT with usage and no provider text',
    async (_label, reply, stopReason) => {
      create.mockResolvedValue(reply);
      const error = await failure(
        bindCapabilities(client(), { fast: haiku, detailed: haiku }).classifier.classifyRelevance({
          subject: 's',
        }),
      );
      expect(error).toMatchObject({
        kind: 'INVALID_OUTPUT',
        usage: { inputTokens: 30, outputTokens: 12 },
      });
      // Why it stopped early, or that the model refused: a token, never its text.
      expect(error.stopReason).toBe(stopReason);
      expect(`${JSON.stringify(error)} ${inspect(error)}`).not.toContain('SENTINEL');
    },
  );

  it('reports non-JSON native output as INVALID_OUTPUT', async () => {
    create.mockResolvedValue(textReply(`not json ${SENTINEL}`));
    const error = await failure(
      bindCapabilities(client(), { fast: haiku, detailed: sonnet }).analyzer.extractJobData('b'),
    );
    expect(error).toMatchObject({
      kind: 'INVALID_OUTPUT',
      message: 'AI provider returned invalid JSON',
    });
  });

  it('sanitizes SDK errors thrown by a call', async () => {
    create.mockRejectedValue(apiError(529, 'overloaded_error'));
    const error = await failure(
      bindCapabilities(client(), { fast: haiku, detailed: haiku }).classifier.classifyRelevance({
        subject: 's',
      }),
    );
    expect(error).toMatchObject({ kind: 'PROVIDER_BUSY', status: 529 });
    expect(error.message).not.toContain('SENTINEL');
  });
});

describe('Anthropic content-free verification', () => {
  it('looks up each model once with a short timeout and sends no content', async () => {
    retrieve.mockResolvedValue({ id: 'claude-haiku-4-5-20251001' });
    expect(
      await client().verifyModels(['claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001']),
    ).toEqual({ result: 'VERIFIED' });
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledWith('claude-haiku-4-5-20251001', {}, { timeout: 10_000 });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [
      apiError(401, 'authentication_error'),
      { result: 'REJECTED', kind: 'KEY_REJECTED', modelId: 'claude-sonnet-5-5' },
    ],
    [
      apiError(404, 'not_found_error'),
      { result: 'REJECTED', kind: 'MODEL_UNAVAILABLE', modelId: 'claude-sonnet-5-5' },
    ],
    [
      apiError(529, 'overloaded_error'),
      { result: 'INCONCLUSIVE', failure: { httpStatus: 529, providerCode: 'overloaded_error' } },
    ],
    [
      new APIConnectionTimeoutError(),
      { result: 'INCONCLUSIVE', failure: { kind: 'NO_ANSWER_IN_TIME', cause: 'TIMEOUT' } },
    ],
  ])('maps a lookup failure (%#) without throwing, and says why', async (err, expected) => {
    retrieve.mockRejectedValue(err);
    const result = await client().verifyModels(['claude-sonnet-5-5']);
    expect(result).toMatchObject(expected);
    expect(result).toMatchObject({
      failure: { provider: 'anthropic', model: 'claude-sonnet-5-5', timeoutMs: 10_000 },
    });
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
  });
});

describe('Anthropic batch relevance contract', () => {
  it('uses the batch schema and accepts nullable category', async () => {
    create.mockResolvedValue(
      toolReply(
        { results: [{ key: 'e1', decision: 'UNCERTAIN', confidence: 0.5, category: null }] },
        {},
        'email_relevance_batch',
      ),
    );
    const result = await bindCapabilities(client(), {
      fast: haiku,
      detailed: haiku,
    }).classifier.classifyRelevanceBatch({
      items: [{ key: 'e1', sender: null, subject: 's', labels: [], snippet: null }],
    });
    expect(result.data.results).toHaveLength(1);
    expect(create.mock.calls[0][0]).toMatchObject({
      max_tokens: 4096,
      tools: [{ name: 'email_relevance_batch' }],
    });
  });

  it('treats max_tokens batch output as INVALID_OUTPUT', async () => {
    create.mockResolvedValue(
      toolReply({ results: [] }, { stop_reason: 'max_tokens' }, 'email_relevance_batch'),
    );
    const error = await failure(
      bindCapabilities(client(), {
        fast: haiku,
        detailed: haiku,
      }).classifier.classifyRelevanceBatch({ items: [] }),
    );
    expect(error.kind).toBe('INVALID_OUTPUT');
  });
});
