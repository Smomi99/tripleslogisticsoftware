import type { AssistantTopic } from '@ff/shared';

import {
  BOOKING_PREFIX,
  DEBIT_INVOICE_PREFIX,
  formatDocumentNo,
  INQUIRY_PREFIX,
  QUOTATION_PREFIX,
} from '../inquiry-no';

/**
 * A record asked for by its code (owner, 2026-12-05): "open QTN-2026-0012",
 * "where is BK-0123?", "quotation 12".
 *
 * People write a code short: a prefix of their own, no year, the zeros left
 * off. The model returns it as written; this reads it into the series' own
 * form (QTN-2026-000012), so the list's search finds that record and only it.
 * Done here, in code, rather than by the model: a code is exact or useless.
 *
 * Only the yearly series the Assistant's lists hold. A code with a prefix
 * nobody uses for them, or none and no list to go on, is not read as a code.
 */

export type CodedTopic = Extract<AssistantTopic, 'INQUIRY' | 'QUOTATION' | 'BOOKING' | 'DEBIT_INVOICE'>;

const SERIES: Record<CodedTopic, string> = {
  INQUIRY: INQUIRY_PREFIX,
  QUOTATION: QUOTATION_PREFIX,
  BOOKING: BOOKING_PREFIX,
  DEBIT_INVOICE: DEBIT_INVOICE_PREFIX,
};

/** What people write before the number, the series' own prefix first. */
const WRITTEN: Record<CodedTopic, readonly string[]> = {
  INQUIRY: [INQUIRY_PREFIX, 'ENQ', 'INQUIRY', 'ENQUIRY'],
  QUOTATION: [QUOTATION_PREFIX, 'QT', 'QUO', 'QUOTE', 'QUOTATION'],
  BOOKING: [BOOKING_PREFIX, 'BK', 'BOOKING'],
  DEBIT_INVOICE: [DEBIT_INVOICE_PREFIX, 'INV', 'INVOICE'],
};

const CODED = Object.keys(SERIES) as CodedTopic[];

export interface RecordCode {
  topic: CodedTopic;
  /** In the series' own form: QTN-2026-000012. */
  code: string;
  /** No year was written, so the workspace's current year was taken. */
  yearAssumed: boolean;
}

/**
 * `written` as the model returned it; `listTopic` the list the question was
 * read as, for a number written without a prefix; `today` the workspace's day.
 */
export function readRecordCode(written: string, listTopic: AssistantTopic | null, today: string): RecordCode | null {
  const text = written
    .toUpperCase()
    .replace(/\bNO\b\.?|#/g, ' ')
    .trim();
  const parts = /^([A-Z]+)?[\s\-.:/]*(?:(\d{4})[\s\-./]+)?(\d{1,9})$/.exec(text);
  if (parts === null) return null;
  const [, prefix, yearText, numberText] = parts;

  const topic =
    prefix === undefined
      ? CODED.find((t) => t === listTopic)
      : CODED.find((t) => WRITTEN[t].includes(prefix));
  if (topic === undefined) return null;

  const year = yearText === undefined ? Number(today.slice(0, 4)) : Number(yearText);
  if (year < 2000 || year > 2099) return null;
  const sequence = Number(numberText);
  if (sequence < 1) return null;

  return {
    topic,
    code: formatDocumentNo(SERIES[topic], year, sequence),
    yearAssumed: yearText === undefined,
  };
}
