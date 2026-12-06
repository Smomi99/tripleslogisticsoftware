import { describe, expect, it, vi } from 'vitest';

import type { AiConfig } from '../../config/env';
import { AiError, chatJson } from './openrouter';

/**
 * The OpenRouter client, against a fake network. Nothing here reaches a real
 * service or spends a cent; what is pinned is what the client SENDS (the key,
 * the privacy ceiling, the schema) and what it does when a call goes wrong.
 */

const config: AiConfig = {
  apiKey: 'sk-test-not-a-real-key',
  model: 'first/model',
  fallbackModel: 'second/model',
  dataCollection: 'deny',
};

const request = {
  system: 'You read messages.',
  user: '<message>hello</message>',
  schemaName: 'thing',
  schema: { type: 'object' },
};

const parse = (content: string): { ok: boolean } => JSON.parse(content) as { ok: boolean };

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function answer(content: string, finishReason = 'stop'): Response {
  return reply({
    choices: [{ finish_reason: finishReason, message: { content } }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  });
}

/** A fake fetch that serves the given responses in order. */
function network(...responses: (Response | Error)[]) {
  const queue = [...responses];
  return vi.fn(async (): Promise<Response> => {
    const next = queue.shift();
    if (next === undefined) throw new Error('the test did not expect another call');
    if (next instanceof Error) throw next;
    return next;
  });
}

function run(fake: ReturnType<typeof network>, using: AiConfig = config) {
  return chatJson(using, request, parse, fake as unknown as typeof fetch);
}

describe('chatJson — what it sends', () => {
  it('sends the key, the schema and the privacy ceiling, and nothing about who is asking', async () => {
    const fake = network(answer('{"ok":true}'));
    await run(fake);

    const [url, init] = fake.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');

    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${config.apiKey}`);
    // No attribution headers: they would name the workspace to a third party.
    expect(Object.keys(headers).sort()).toEqual(['Authorization', 'Content-Type']);

    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('first/model');
    expect(body.temperature).toBe(0);
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.provider).toEqual({ require_parameters: true, data_collection: 'deny' });
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'thing', strict: true, schema: { type: 'object' } },
    });
    expect(body.messages).toEqual([
      { role: 'system', content: request.system },
      { role: 'user', content: request.user },
    ]);
  });

  it('sends pictures after the text, under the same privacy ceiling', async () => {
    const fake = network(answer('{"ok":true}'));
    const images = ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
    await chatJson(config, { ...request, images }, parse, fake as unknown as typeof fetch);
    const [, init] = fake.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      messages: { role: string; content: unknown }[];
      provider: unknown;
    };
    expect(body.messages[1]!.content).toEqual([
      { type: 'text', text: request.user },
      { type: 'image_url', image_url: { url: images[0] } },
      { type: 'image_url', image_url: { url: images[1] } },
    ]);
    expect(body.provider).toEqual({ require_parameters: true, data_collection: 'deny' });
  });

  it('passes data_collection through when the workspace allows it', async () => {
    const fake = network(answer('{"ok":true}'));
    await run(fake, { ...config, dataCollection: 'allow' });
    const [, init] = fake.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { provider: { data_collection: string } };
    expect(body.provider.data_collection).toBe('allow');
  });
});

describe('chatJson — the answer', () => {
  it('returns the parsed value, the model that answered and the token counts', async () => {
    const result = await run(network(answer('{"ok":true}')));
    expect(result).toEqual({
      value: { ok: true },
      model: 'first/model',
      promptTokens: 12,
      completionTokens: 5,
    });
  });

  it('asks only once when the first model answers', async () => {
    const fake = network(answer('{"ok":true}'));
    await run(fake);
    expect(fake).toHaveBeenCalledTimes(1);
  });
});

describe('chatJson — when the first model fails, the second is asked', () => {
  const cases: [string, Response | Error][] = [
    ['an HTTP error', reply({ error: { code: 500, message: 'upstream' } }, 500)],
    ['an error inside a 200', reply({ error: { code: 502, message: 'provider failed' } })],
    ['a rejected key', reply({ error: { code: 401, message: 'no auth' } }, 401)],
    ['no network', new TypeError('fetch failed')],
    ['an answer that is not JSON', answer('Sure! Here is your form.')],
    ['an empty answer', answer('')],
    ['an answer cut off by the token limit', answer('{"ok":tr', 'length')],
  ];

  it.each(cases)('after %s', async (_label, first) => {
    const fake = network(first, answer('{"ok":true}'));
    const result = await run(fake);
    expect(result.model).toBe('second/model');
    expect(result.value).toEqual({ ok: true });
    expect(fake).toHaveBeenCalledTimes(2);
  });
});

describe('chatJson — when nothing works', () => {
  it('says "unavailable" when both models cannot be reached', async () => {
    const fake = network(reply({}, 503), reply({}, 503));
    await expect(run(fake)).rejects.toMatchObject({ name: 'AiError', kind: 'unavailable' });
  });

  it('says "bad-output" when both answer in a shape that cannot be used', async () => {
    const fake = network(answer('nope'), answer('still nope'));
    await expect(run(fake)).rejects.toMatchObject({ name: 'AiError', kind: 'bad-output' });
  });

  it('does not ask a second model that is not configured', async () => {
    const fake = network(reply({}, 500));
    await expect(run(fake, { ...config, fallbackModel: null })).rejects.toBeInstanceOf(AiError);
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it('never puts the key in the error', async () => {
    const fake = network(
      new TypeError(`fetch failed for Bearer ${config.apiKey}`),
      new TypeError('fetch failed'),
    );
    const error = await run(fake).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(AiError);
    expect(String((error as Error).message)).not.toContain(config.apiKey);
  });
});
