import { z } from 'zod';

import type { AiConfig } from '../../config/env';
import { logger } from '../logger';

/**
 * The one place this application talks to an AI service.
 *
 * OpenRouter speaks the OpenAI chat-completions dialect, so this is a plain
 * `fetch` rather than a vendor SDK: one endpoint, one request shape, and no
 * dependency to keep patched. Everything that follows from calling a service we
 * do not run lives here, so a route never has to think about it:
 *
 *   * **A hard timeout.** A provider that has not answered in 45 seconds is
 *     not going to, and the person is waiting at a form.
 *   * **A second model.** If the first fails or answers something unusable,
 *     the next one in AiConfig is asked, once.
 *   * **A privacy ceiling on every request.** `provider.data_collection`
 *     keeps the message away from providers that store or train on prompts, and
 *     `require_parameters` keeps it away from providers that would quietly
 *     ignore the JSON schema.
 *   * **Nothing sensitive in the log.** Never the key, never the message, never
 *     the answer: model, status, token counts and timing only. A customer's
 *     commercial request does not belong in a log file (the mailer's rule,
 *     applied here too).
 *
 * No optional attribution headers (HTTP-Referer, X-Title) are sent: they would
 * tell OpenRouter which company's workspace this is, and nothing needs it.
 */

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

/** Per attempt, so the worst case is two of these. */
const ATTEMPT_TIMEOUT_MS = 45_000;

/**
 * The answer is a few hundred tokens, but a reasoning model spends tokens
 * thinking before it writes one. A tight limit would cut the JSON off
 * mid-string, which is the failure this headroom exists to prevent. At these
 * models' prices the unused part costs nothing.
 */
const MAX_OUTPUT_TOKENS = 4_000;

/**
 * - `unavailable`: no usable answer came back — timeout, network, a provider
 *   error, a refused key or an empty balance. Nothing the person typed was at
 *   fault, so the screen says "try again or fill it by hand".
 * - `bad-output`: the service answered, but not with something we can use.
 */
export type AiFailure = 'unavailable' | 'bad-output';

export class AiError extends Error {
  readonly kind: AiFailure;

  constructor(kind: AiFailure, message: string) {
    super(message);
    this.name = 'AiError';
    this.kind = kind;
  }
}

export interface ChatJsonRequest {
  system: string;
  user: string;
  /** Pictures sent after the text, as data URLs. The model must take images. */
  images?: readonly string[];
  /** Names the schema to the provider; letters, digits and underscores. */
  schemaName: string;
  /** JSON Schema (draft 2020-12 is fine) for the one JSON object to return. */
  schema: Record<string, unknown>;
  /** For a long answer (a rate sheet of many lanes); the defaults suit a short one. */
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface ChatJsonResult<T> {
  value: T;
  /** The model that actually answered, which is the fallback when the first failed. */
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
}

/** Only what is read from the reply; anything else a provider adds is ignored. */
const replySchema = z.object({
  error: z
    .object({
      code: z.union([z.string(), z.number()]).optional(),
      message: z.string().optional(),
    })
    .optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable().optional(),
        message: z.object({ content: z.string().nullable().optional() }),
      }),
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
    })
    .optional(),
});

/** What a failed call may say about itself in the log: short, and never the prompt. */
function brief(text: string | undefined): string | undefined {
  return text === undefined ? undefined : text.slice(0, 200);
}

async function attempt<T>(
  config: AiConfig,
  model: string,
  request: ChatJsonRequest,
  parse: (content: string) => T,
  fetchImpl: typeof fetch,
): Promise<ChatJsonResult<T>> {
  const started = Date.now();

  let response: Response;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: request.system },
          {
            role: 'user',
            // Plain text stays a plain string: a list of parts is only needed,
            // and only understood everywhere, when there is a picture in it.
            content:
              request.images === undefined || request.images.length === 0
                ? request.user
                : [
                    { type: 'text', text: request.user },
                    ...request.images.map((url) => ({ type: 'image_url', image_url: { url } })),
                  ],
          },
        ],
        // Copying facts out of a message is not a creative task.
        temperature: 0,
        max_tokens: request.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        // Nor one to think hard about. Left alone, MiniMax thinks at its highest
        // setting and can spend the whole allowance before writing a word.
        reasoning: { effort: 'low' },
        response_format: {
          type: 'json_schema',
          json_schema: { name: request.schemaName, strict: true, schema: request.schema },
        },
        provider: { require_parameters: true, data_collection: config.dataCollection },
      }),
      signal: AbortSignal.timeout(request.timeoutMs ?? ATTEMPT_TIMEOUT_MS),
    });
  } catch (error) {
    // The error's name only ("TimeoutError", "TypeError"): its message can
    // carry the request URL, and nothing here needs more than the category.
    logger.warn(
      { model, reason: error instanceof Error ? error.name : 'unknown', ms: Date.now() - started },
      'ai call failed: no answer',
    );
    throw new AiError('unavailable', 'The AI service did not answer.');
  }

  const raw: unknown = await response.json().catch(() => null);
  const reply = replySchema.safeParse(raw);
  const body = reply.success ? reply.data : null;

  // A provider that fails after the request was accepted still answers 200,
  // with the failure in the body.
  if (!response.ok || body === null || body.error !== undefined) {
    logger.warn(
      {
        model,
        status: response.status,
        code: body?.error?.code,
        detail: brief(body?.error?.message),
        ms: Date.now() - started,
      },
      'ai call failed: provider error',
    );
    throw new AiError('unavailable', 'The AI service could not take the request.');
  }

  const choice = body.choices?.[0];
  const content = choice?.message.content;
  if (typeof content !== 'string' || content.trim() === '') {
    logger.warn({ model, finish: choice?.finish_reason }, 'ai call failed: empty answer');
    throw new AiError('bad-output', 'The AI service sent an empty answer.');
  }
  if (choice?.finish_reason === 'length') {
    // Cut off by the token limit: the JSON is not finished, so do not try it.
    logger.warn({ model }, 'ai call failed: answer cut off');
    throw new AiError('bad-output', 'The AI answer was cut off.');
  }

  let value: T;
  try {
    value = parse(content);
  } catch {
    logger.warn({ model }, 'ai call failed: answer did not match the format');
    throw new AiError('bad-output', 'The AI answer was not in the expected format.');
  }

  const result: ChatJsonResult<T> = {
    value,
    model,
    promptTokens: body.usage?.prompt_tokens ?? null,
    completionTokens: body.usage?.completion_tokens ?? null,
  };
  logger.info(
    {
      model,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      ms: Date.now() - started,
    },
    'ai call done',
  );
  return result;
}

/**
 * Asks for one JSON object and hands it to `parse` to check.
 *
 * `parse` throws on anything it will not accept; that counts as a failed
 * attempt, so the fallback model gets its turn on an answer in the wrong shape
 * just as it does on a timeout. The model is never trusted to have kept to the
 * schema — providers differ in how strictly they enforce it.
 */
export async function chatJson<T>(
  config: AiConfig,
  request: ChatJsonRequest,
  parse: (content: string) => T,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatJsonResult<T>> {
  const models = [config.model, ...(config.fallbackModel === null ? [] : [config.fallbackModel])];
  let last: AiError | null = null;
  for (const model of models) {
    try {
      return await attempt(config, model, request, parse, fetchImpl);
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      last = error;
    }
  }
  throw last ?? new AiError('unavailable', 'No AI model is configured.');
}
