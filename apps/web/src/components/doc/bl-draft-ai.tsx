'use client';

import { BL_READ_TEXT_MAX, type BlReadResultDto } from '@ff/shared';

import { MessageReader } from '@/components/ai/message-reader';
import { Button } from '@/components/ui/button';

/**
 * Documentation → BL Draft → "Fill from shipping instruction" (CLAUDE.md §14).
 *
 * The dialog the shipper's instruction goes into, and the notice that sits
 * above the form once it has been read. Reading saves nothing: the form below
 * fills in, and the person checks it and presses Draft or Save changes, the
 * ordinary routes. How a reading goes into the form is `applyBlReading`
 * (@ff/shared).
 */

export function BlInstructionReader({
  open,
  onClose,
  shipmentId,
  onRead,
}: {
  open: boolean;
  onClose: () => void;
  shipmentId: string;
  /** Returns null, or why there is nothing in it to use. */
  onRead: (result: BlReadResultDto) => string | null;
}) {
  return (
    <MessageReader<BlReadResultDto>
      open={open}
      onClose={onClose}
      endpoint={`/api/tenant/documentation/bookings/${shipmentId}/bl-draft/read-message`}
      description="Paste the shipper's instruction, add the file it came in, or both. The form fills in, and you check it before saving."
      label="Shipping instruction"
      title="Fill from shipping instruction"
      maxCharacters={BL_READ_TEXT_MAX}
      onRead={onRead}
    />
  );
}

export interface BlReadNoticeState {
  /** Labels of the fields the instruction filled or replaced. */
  filled: string[];
  /** The booking's figures kept, the ports, containers and seals that differ. */
  check: string[];
  /** What the instruction asks that the form has no box for. */
  instructions: string[];
}

/** Above the form after a read: what was filled, what to check, and the way back. */
export function BlReadNotice({ notice, onUndo }: { notice: BlReadNoticeState; onUndo: () => void }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-1.5 rounded-card border border-signal/30 bg-signal/10 p-3 text-cell text-signal-ink"
    >
      <p className="font-medium">
        {notice.filled.length === 0
          ? 'The form already says what the instruction says.'
          : 'Filled from the shipping instruction. Check every field before you save.'}
      </p>
      {notice.filled.length > 0 && <p>Filled in: {notice.filled.join(', ')}.</p>}
      {notice.check.length > 0 && (
        <>
          <p className="font-medium">Check these:</p>
          <ul className="list-disc pl-5">
            {notice.check.map((line, i) => (
              <li key={`${i}-${line}`}>{line}</li>
            ))}
          </ul>
        </>
      )}
      {notice.instructions.length > 0 && (
        <>
          <p className="font-medium">The instruction also asks:</p>
          <ul className="list-disc pl-5">
            {notice.instructions.map((line, i) => (
              <li key={`${i}-${line}`}>{line}</li>
            ))}
          </ul>
        </>
      )}
      {notice.filled.length > 0 && (
        <div className="pt-1">
          <Button type="button" variant="secondary" onClick={onUndo} className="max-sm:w-full">
            Undo the fill
          </Button>
        </div>
      )}
    </div>
  );
}
