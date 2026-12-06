'use client';

import {
  INQUIRY_READ_TEXT_MAX,
  inquiryReadFilledLabels,
  type InquiryReadResultDto,
  inquiryReadRouteLabel,
} from '@ff/shared';

import { MessageReader } from '@/components/ai/message-reader';
import { Button } from '@/components/ui/button';

/**
 * Sales → Live Inquiry → "Fill from message".
 *
 * The dialog the customer's message goes into, and the notice that sits above
 * the New inquiry form once it has been read. Reading saves nothing. The form
 * opens with suggestions in it and the person checks them and presses Save —
 * which is the ordinary create, and which emails rate requests to the contacts
 * ticked on the form.
 *
 * A message with several routes opens one form per route, one after another;
 * the page keeps the place, and `carryToLaterRoutes` (@ff/shared) hands each later route
 * what the person settled on the earlier ones.
 */

export function InquiryAiPaste({
  open,
  onClose,
  onRead,
}: {
  open: boolean;
  onClose: () => void;
  onRead: (result: InquiryReadResultDto) => void;
}) {
  return (
    <MessageReader<InquiryReadResultDto>
      open={open}
      onClose={onClose}
      endpoint="/api/tenant/sales/inquiries/read-message"
      description="Paste the customer's email or WhatsApp message, add the files that came with it, or both. The inquiry form opens filled in, and you check it before saving."
      label="Customer's message"
      maxCharacters={INQUIRY_READ_TEXT_MAX}
      onRead={(result) => {
        onRead(result);
        return null;
      }}
    />
  );
}

/**
 * Above the form after a read: which route this is, what was filled, what was
 * not and what to do about it, and why it matters to look — Save sends the
 * rate requests.
 */
export function InquiryAiNotice({
  result,
  index,
  canAddCustomer,
  onSkip,
}: {
  result: InquiryReadResultDto;
  /** Which draft the form below holds. */
  index: number;
  canAddCustomer: boolean;
  /** Leaves this route unsaved and opens the next one. */
  onSkip: () => void;
}) {
  const draft = result.drafts[index];
  if (draft === undefined) return null;

  const total = result.drafts.length;
  const next = result.drafts[index + 1];
  const filled = inquiryReadFilledLabels(draft.prefill);
  const nothing = filled.length === 0;

  const notes = [...result.notMatched, ...draft.notMatched.map((note) => note.text)];
  if (result.newCustomer !== null && draft.prefill.customerId === undefined) {
    notes.unshift(
      canAddCustomer
        ? `Customer "${result.newCustomer.name}" is not in your customers. Use "Add as new customer" under Customer, or choose one.`
        : `Customer "${result.newCustomer.name}" is not in your customers. Choose one, or ask someone who can add customers.`,
    );
  }

  return (
    <div
      role="status"
      className="mb-4 flex flex-col gap-1.5 rounded-card border border-signal/30 bg-signal/10 p-3 text-cell text-signal-ink"
    >
      {total > 1 && (
        <p className="font-semibold">
          Route {index + 1} of {total}: {inquiryReadRouteLabel(draft)}
        </p>
      )}
      <p className="font-medium">
        {nothing
          ? 'Nothing in that message fitted the form. Fill it in by hand.'
          : 'Filled from the message. Check every field before you save.'}
      </p>
      {!nothing && (
        <p>Saving can email rate requests to the contacts you tick, so make sure the details are right.</p>
      )}
      {total > 1 && index === 0 && (
        <p>This message asks for {total} routes, so it becomes {total} inquiries, one after another.</p>
      )}
      {next !== undefined && (
        <p>After you save, the next route opens: {inquiryReadRouteLabel(next)}.</p>
      )}
      {!nothing && <p>Filled in: {filled.join(', ')}.</p>}
      {notes.length > 0 && (
        <ul className="list-disc pl-5">
          {notes.map((line, i) => (
            <li key={`${i}-${line}`}>{line}</li>
          ))}
        </ul>
      )}
      {next !== undefined && (
        <div className="pt-1">
          <Button type="button" variant="secondary" onClick={onSkip} className="max-sm:w-full">
            Skip this route
          </Button>
        </div>
      )}
    </div>
  );
}
