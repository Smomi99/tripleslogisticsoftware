'use client';

import type { QuotationConvertedCharge, QuotationDto } from '@ff/shared';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { use, useEffect, useState } from 'react';

import { EmptyState } from '@/components/ui/empty-state';
import { backLinkClasses } from '@/components/ui/form-layout';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

import { ConvertedChargesNotice, takeConvertedCharges } from '../converted-charges-notice';
import { QuotationForm, type QuotationOptions } from '../quotation-form';

/**
 * One quotation (§6.5).
 *
 * A full page rather than a modal: the client's layout is a header block, two
 * line grids and a totals row, which is well past §8's eight-field threshold
 * and needs every pixel of a dense table.
 */
export default function QuotationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { authorizedRequest } = useSession();
  const [quotation, setQuotation] = useState<QuotationDto | null>(null);
  const [options, setOptions] = useState<QuotationOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [converted, setConverted] = useState<QuotationConvertedCharge[] | null>(null);

  // Left by the new-quotation page when the price list's charges were converted.
  // Read once and only ever set, so a second run of this effect keeps it.
  useEffect(() => {
    const taken = takeConvertedCharges(id);
    if (taken !== null) setConverted(taken);
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [row, opts] = await Promise.all([
          authorizedRequest<QuotationDto>(`/api/tenant/cs/quotations/${id}`),
          authorizedRequest<QuotationOptions>('/api/tenant/cs/quotation-options'),
        ]);
        if (cancelled) return;
        setQuotation(row);
        setOptions(opts);
      } catch (caught) {
        if (cancelled) return;
        setError(
          caught instanceof ApiError ? caught.message : 'Could not load that quotation.',
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authorizedRequest, id]);

  if (error !== null) {
    return (
      <div className="flex flex-col gap-4">
        <Link href={{ pathname: '/cs/quotation' }} className={backLinkClasses}>
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          Back to list
        </Link>
        <EmptyState title="Not available" description={error} />
      </div>
    );
  }

  if (quotation === null || options === null) {
    return <p className="text-body text-steel">Loading…</p>;
  }

  return (
    <QuotationForm
      quotation={quotation}
      options={options}
      onSaved={(next) => setQuotation(next)}
      chargesNotice={converted === null ? undefined : <ConvertedChargesNotice charges={converted} />}
    />
  );
}
