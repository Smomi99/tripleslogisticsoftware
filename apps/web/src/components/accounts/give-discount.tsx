'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { type DebitInvoiceDiscountInput, debitInvoiceDiscountSchema, type DebitInvoiceDto } from '@ff/shared';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

import { money } from './format';

/** What the dialog needs of an invoice: a list row and the invoice page both have it. */
export type DiscountableInvoice = Pick<
  DebitInvoiceDto,
  'id' | 'code' | 'customerName' | 'currencyCode' | 'outstandingAmount'
>;

/** Whether `Give discount` is offered: sent, still owed on, and this person may. */
export function useCanGiveDiscount(): (invoice: Pick<DebitInvoiceDto, 'displayStatus'>) => boolean {
  const { can } = useSession();
  return (invoice) =>
    (invoice.displayStatus === 'UNPAID' || invoice.displayStatus === 'PARTIAL') && can('ACCOUNTS.DEBIT_INVOICE.DISCOUNT');
}

/** "750.0000" -> "750.00", and "17.0234" as it is, so the full due closes to nothing. */
function typed(value: string): string {
  return value.replace(/(\.\d{2}\d*?)0+$/, '$1');
}

/**
 * `Give discount` (owner, 2026-12-31; docs/MODULE_ACCOUNTS.md §23): what is
 * still due on an invoice, let go. It opens on the full due, so the usual case
 * is a reason and one button.
 */
export function GiveDiscount({
  invoice,
  onClose,
  onGiven,
}: {
  invoice: DiscountableInvoice | null;
  onClose: () => void;
  /** Called with the invoice as the server now holds it. */
  onGiven: (next: DebitInvoiceDto) => void;
}) {
  return (
    <Modal
      open={invoice !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Give discount on ${invoice?.code ?? ''}`.trim()}
      {...(invoice === null
        ? {}
        : { description: `${invoice.customerName} still owes ${money(invoice.currencyCode, invoice.outstandingAmount)}.` })}
    >
      {invoice !== null && <DiscountForm key={invoice.id} invoice={invoice} onClose={onClose} onGiven={onGiven} />}
    </Modal>
  );
}

function DiscountForm({
  invoice,
  onClose,
  onGiven,
}: {
  invoice: DiscountableInvoice;
  onClose: () => void;
  onGiven: (next: DebitInvoiceDto) => void;
}) {
  const { authorizedRequest } = useSession();
  const {
    register,
    handleSubmit,
    setError,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<DebitInvoiceDiscountInput>({
    resolver: zodResolver(debitInvoiceDiscountSchema),
    defaultValues: {
      amount: typed(invoice.outstandingAmount),
      discountDate: new Date().toISOString().slice(0, 10),
      reason: '',
    },
  });

  const left = Number(invoice.outstandingAmount) - Number(watch('amount'));
  const hint =
    left > 0
      ? `${money(invoice.currencyCode, String(left))} will still be due.`
      : 'The full amount due. Enter less to keep the rest due.';

  const submit = handleSubmit(async (values) => {
    if (left < 0) {
      setError('amount', { message: `Only ${money(invoice.currencyCode, invoice.outstandingAmount)} is due. Enter that or less.` });
      return;
    }
    try {
      const next = await authorizedRequest<DebitInvoiceDto>(`/api/tenant/accounts/debit-invoices/${invoice.id}/discount`, {
        method: 'POST',
        body: values,
      });
      toast.success(`Discount given on ${invoice.code}`);
      onGiven(next);
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'Could not give the discount.');
    }
  });

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field id="discountAmount" label={`Discount (${invoice.currencyCode})`} required hint={hint} error={errors.amount?.message}>
          <Input id="discountAmount" numeric inputMode="decimal" className="text-right" {...register('amount')} />
        </Field>
        <Field id="discountDate" label="Date" required error={errors.discountDate?.message}>
          <Input id="discountDate" type="date" numeric {...register('discountDate')} />
        </Field>
      </div>
      <Field id="discountReason" label="Reason" required error={errors.reason?.message}>
        <Input id="discountReason" placeholder="Agreed with the customer by phone" {...register('reason')} />
      </Field>
      <p className="text-cell text-steel">
        No money moves. The discount is booked as a cost, and the invoice no longer asks for it. If the bank kept a fee,
        use Bank charge on Receive instead.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end sm:gap-3">
        <Button type="button" variant="secondary" className="max-sm:w-full" onClick={onClose}>
          Keep it due
        </Button>
        <Button type="submit" className="max-sm:w-full" disabled={isSubmitting}>
          {isSubmitting ? 'Saving…' : 'Give discount'}
        </Button>
      </div>
    </form>
  );
}
