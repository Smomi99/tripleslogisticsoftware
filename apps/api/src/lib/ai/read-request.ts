import { AI_READ_MAX_FILES, aiReadInputSchema } from '@ff/shared';
import type { Request, RequestHandler } from 'express';

import { AI_CONFIG, type AiConfig } from '../../config/env';
import { uploadUpTo } from '../../middleware/upload';
import { HttpError } from '../http-error';
import { type ReadAttachments, readAttachments } from './attachments';
import { AiError } from './openrouter';
import { messageReadLimiter } from './rate-limit';

/**
 * The road every "Fill from message" route takes between its permission guard
 * and its reader: the files come in, the request is checked, the person's
 * hourly limit is counted, and the files are opened on this server.
 *
 * The text and the files are not stored and not logged: the files are held in
 * memory for the length of the request and never reach the file store.
 */

/** Comes after `requirePermission`: nobody's files are taken in only to be turned away. */
export const uploadMessageFiles: RequestHandler = uploadUpTo(AI_READ_MAX_FILES);

export interface MessageToRead {
  config: AiConfig;
  text: string;
  attachments: ReadAttachments;
  fileCount: number;
}

export async function messageToRead(
  req: Request,
  options: { maxCharacters: number; askFor: string },
): Promise<MessageToRead> {
  const auth = req.auth!;
  if (AI_CONFIG === null) {
    throw new HttpError(
      503,
      'AI_NOT_CONFIGURED',
      'Reading messages is not set up on this server. Fill the form by hand.',
    );
  }

  // Express leaves the body undefined when a form holds nothing but files.
  const input = aiReadInputSchema(options.maxCharacters).parse(req.body ?? {});
  const files = Array.isArray(req.files) ? req.files : [];
  if (input.text === '' && files.length === 0) throw HttpError.badRequest(options.askFor);

  const turn = messageReadLimiter.take(`${auth.tenantId}:${auth.userId}`);
  if (!turn.ok) {
    const minutes = Math.max(1, Math.ceil(turn.retryAfterSeconds / 60));
    throw new HttpError(
      429,
      'RATE_LIMITED',
      `You have read a lot of messages in the last hour. Try again in ${minutes} minutes, or fill the form by hand.`,
    );
  }

  return {
    config: AI_CONFIG,
    text: input.text,
    attachments: await readAttachments(files),
    fileCount: files.length,
  };
}

/**
 * Runs the reader, and says what a failed AI call means to the person waiting:
 * what it was reading, and what they can do without it.
 */
export async function orExplainAiFailure<T>(
  reading: Promise<T>,
  words: { read: string; instead: string } = { read: 'that message', instead: 'fill the form by hand' },
): Promise<T> {
  try {
    return await reading;
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    throw error.kind === 'unavailable'
      ? new HttpError(
          503,
          'AI_UNAVAILABLE',
          `The AI service did not answer. Try again in a moment, or ${words.instead}.`,
        )
      : new HttpError(
          502,
          'AI_BAD_ANSWER',
          `The AI could not read ${words.read}. Try again, or ${words.instead}.`,
        );
  }
}
