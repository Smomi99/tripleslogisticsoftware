import { z } from 'zod';

/**
 * "Fill from message" (CLAUDE.md §14): what every screen that reads a pasted
 * message or the files it came in shares — the limits, and the request itself.
 * What each one reads is its own: inquiry-ai.ts, rate-ai.ts, bl-ai.ts.
 */

/**
 * Files read with a message, or instead of one (owner request, 2026-12-03):
 * the PDF, Word document, photo or screenshot it came in.
 */
export const AI_READ_MAX_FILES = 5;

/** Pages in one PDF. */
export const AI_READ_MAX_PAGES = 10;

/** The API's own upload limit, so the dialog can say so before sending. */
export const AI_READ_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** For the file picker. What a file really is, the API decides from its contents. */
export const AI_READ_ACCEPT = '.pdf,.docx,.doc,.jpg,.jpeg,.png';

/**
 * The pasted text beside the files. Empty is allowed here because a file alone
 * is a message too; the route refuses when there is neither.
 */
export function aiReadInputSchema(maxCharacters: number) {
  return z.object({
    text: z
      .string()
      .trim()
      .max(
        maxCharacters,
        `That message is too long. Paste only the part that matters (under ${maxCharacters.toLocaleString('en-US')} characters).`,
      )
      .default(''),
  });
}
