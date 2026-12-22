'use client';

import type { QuotationConvertedCharge } from '@ff/shared';
import { ArrowRightLeft } from 'lucide-react';

/**
 * Local charges the price list held in another currency than the freight,
 * converted as the quotation was raised (owner, 2026-12-22).
 *
 * Said once, on the quotation the person lands on after pressing Create, so
 * they can check the converted figures before the customer sees them. Nothing
 * stores it: the quotation itself holds only the converted prices, like any
 * other, and the audit log keeps what the price list said.
 */

const KEY = (quotationId: string) => `ff.quotation.converted.${quotationId}`;

/** Kept for the quotation's own page, which the new-quotation page opens next. */
export function stashConvertedCharges(quotationId: string, charges: QuotationConvertedCharge[]): void {
  if (charges.length === 0) return;
  try {
    sessionStorage.setItem(KEY(quotationId), JSON.stringify(charges));
  } catch {
    // A browser that refuses storage loses the note, never the quotation.
  }
}

/** Read once: a reload, or coming back later, shows the quotation as it is. */
export function takeConvertedCharges(quotationId: string): QuotationConvertedCharge[] | null {
  try {
    const raw = sessionStorage.getItem(KEY(quotationId));
    if (raw === null) return null;
    sessionStorage.removeItem(KEY(quotationId));
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as QuotationConvertedCharge[]) : null;
  } catch {
    return null;
  }
}

/** "3000" -> "3,000.00". */
function amount(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "BDT", "BDT and AED", "BDT, AED and EUR". */
function listOf(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

export function ConvertedChargesNotice({ charges }: { charges: QuotationConvertedCharge[] }) {
  const count = charges.length;
  const from = listOf([...new Set(charges.map((c) => c.fromCurrencyCode || 'another currency'))]);
  const to = charges[0]?.toCurrencyCode || "the freight's currency";
  const rates = listOf([
    ...new Set(charges.map((c) => `1 ${c.rateUnit} = ${Number(c.rate).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${c.rateOf}`)),
  ]);

  return (
    <div
      role="status"
      className="flex gap-3 rounded-card border border-line bg-module-soft px-4 py-3 text-body text-hull"
    >
      <ArrowRightLeft aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-harbour" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {count === 1 ? '1 charge was' : `${count} charges were`} in {from} on the price list, so{' '}
          {count === 1 ? 'it is' : 'they are'} now in {to}, the freight&apos;s currency.
        </p>
        <p className="mt-0.5 text-steel">
          Converted at {rates}, the rate on Settings → Currency. Check{' '}
          {count === 1 ? 'it' : 'them'} before you send the quotation.
        </p>
        <ul className="mt-2 flex flex-col gap-1">
          {charges.map((c, index) => (
            <li key={index} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span className="min-w-0">
                {c.costHeadName}
                {c.containerSizeName !== null && (
                  <span className="text-steel"> · {c.containerSizeName}</span>
                )}
              </span>
              <span className="font-mono text-cell tabular-nums">
                {c.fromCurrencyCode} {amount(c.fromAmount)}
                <span className="text-steel"> → </span>
                <span className="font-medium">
                  {c.toCurrencyCode} {amount(c.toAmount)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
