'use client';

import {
  carryRateEdits,
  fillRateProfit,
  fillSeller,
  fillSharedField,
  type InquiryReadNewPortDto,
  isoCurrency,
  isProfitValue,
  type LookupOption,
  missingRateFields,
  previewSellPrice,
  PROFIT_TYPE_LABEL,
  PROFIT_TYPES,
  type ProfitType,
  PURCHASE_SOURCE_LABEL,
  type PurchaseSourceType,
  purchasePrice,
  type RateChargeChoice,
  type RateMode,
  type RateQueueItem,
  type RateReadChargeDto,
  sellerOf,
  sharedRateValue,
  type SharedRateField,
} from '@ff/shared';
import { type ReactNode, useId } from 'react';

import { Button } from '@/components/ui/button';
import { controlClasses } from '@/components/ui/control';
import { Field, Input, Select } from '@/components/ui/field';
import { Status } from '@/components/ui/status';
import { useIsPhone } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

/**
 * Purchase → "Fill from message", once an offer has been read (owner,
 * 2026-12-03: "make this action easier"). One short form in three steps: fill
 * once what is the same for every rate, check the prices, see where the extra
 * charges go. Then one button adds them all.
 *
 * It saves nothing itself. The button sends each ticked rate through the same
 * create as one typed by hand, and the line beside it always says what is
 * still needed. The add row's other fields are behind Edit.
 */

export interface OfferCharge {
  charge: RateReadChargeDto;
  /** Null until the person has said; most start with a suggestion. */
  choice: RateChargeChoice | null;
  /** Why it could not go there. */
  error: string | null;
}

export interface OfferFlow {
  queue: RateQueueItem[];
  charges: OfferCharge[];
  /** What is true of the whole message. */
  notes: string[];
  /** Today in the workspace's zone. */
  today: string;
  /** The rate whose every field is open in the add row, if any. */
  editing: number | null;
}

export interface OfferOptions {
  ports: LookupOption[];
  carriers: LookupOption[];
  agents: LookupOption[];
  vendors: LookupOption[];
  goodsTypes: LookupOption[];
  currencies: LookupOption[];
  costHeads: LookupOption[];
  containerSizes: LookupOption[];
  tiers: { id: string; code: string; label: string }[];
}

const NOTICE =
  'rounded-manifest border border-signal/30 bg-signal/10 px-3 py-2 text-cell text-signal-ink';

/** The lane in the message's words, so it can be found on the sheet again. */
export function offerLane(item: RateQueueItem): string {
  return `${item.origin ?? 'POL not given'} → ${item.destination ?? 'POD not given'}`;
}

const isReady = (item: RateQueueItem): boolean =>
  item.state === 'waiting' && missingRateFields(item.draft).length === 0;

/** The rates the button adds: ticked, with nothing missing. */
export function readyRates(queue: RateQueueItem[]): number[] {
  return queue.flatMap((item, index) => (isReady(item) ? [index] : []));
}

/** What only one rate can be missing, as its own line of the list says it. */
const OWN_FIELDS = new Set(['POL', 'POD', 'a price']);
const ownMissing = (item: RateQueueItem): string[] =>
  missingRateFields(item.draft).filter((field) => OWN_FIELDS.has(field));

const nameIn = (rows: LookupOption[], id: string): string =>
  rows.find((row) => row.id === id)?.name ?? '';

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function RateAiPanel({
  offer,
  options,
  canAddPort,
  canAddCostHead,
  mode,
  canManageProfit,
  adding,
  onQueue,
  onChoose,
  onAddPort,
  onEdit,
  onAdd,
  onDiscard,
}: {
  offer: OfferFlow;
  options: OfferOptions;
  canAddPort: boolean;
  canAddCostHead: boolean;
  mode: RateMode;
  /** §4 rule 6: the profit, and the sell price it makes, only for the price team. */
  canManageProfit: boolean;
  /** How far the adding has got, while it runs. */
  adding: { done: number; total: number } | null;
  onQueue: (queue: RateQueueItem[]) => void;
  onChoose: (charge: number, choice: RateChargeChoice | null) => void;
  onAddPort: (rate: number, port: InquiryReadNewPortDto) => void;
  onEdit: (rate: number) => void;
  onAdd: () => void;
  onDiscard: () => void;
}) {
  const id = useId();
  const isPhone = useIsPhone();
  const { queue, charges } = offer;

  const ticked = queue.filter((item) => item.state === 'waiting');
  const ready = readyRates(queue).length;
  const undecided = charges.filter((entry) => entry.choice === null);

  /* A column for every tier the offer prices; the others are behind Edit. */
  const tiers = options.tiers.filter((tier) =>
    queue.some((item) => item.draft.prices[tier.id] !== undefined),
  );

  /** A note all the rates carry is said once, above them. */
  const everywhere = (ticked[0]?.notes ?? []).filter(
    (note) =>
      note.field === null &&
      ticked.length > 1 &&
      ticked.every((item) => item.notes.some((other) => other.text === note.text)),
  );
  const notes = [...offer.notes, ...everywhere.map((note) => note.text)];

  // ------------------------------------------------------ what is still needed

  const sharedMissing = [
    ...new Set(ticked.flatMap((item) => missingRateFields(item.draft))),
  ].filter((field) => !OWN_FIELDS.has(field));
  const withoutPort = ticked.filter((item) => ownMissing(item).some((f) => f !== 'a price')).length;
  const withoutPrice = ticked.filter((item) => ownMissing(item).includes('a price')).length;

  const needs: string[] = [];
  if (ticked.length === 0) needs.push('Tick the rates you want to add.');
  if (sharedMissing.length > 0) needs.push(`Still to fill in step 1: ${sharedMissing.join(', ')}.`);
  if (withoutPort > 0) {
    needs.push(`${count(withoutPort, 'rate needs', 'rates need')} a port in step 2.`);
  }
  if (withoutPrice > 0) {
    needs.push(`${count(withoutPrice, 'rate needs', 'rates need')} a price in step 2.`);
  }
  if (undecided.length > 0) {
    needs.push(`Say where ${undecided.map((e) => e.charge.name).join(', ')} goes in step 3.`);
  }
  const profitUnread = canManageProfit && ticked.some((item) => !isProfitValue(item.draft.profitValue));
  if (profitUnread) needs.push('Enter the profit in step 1 as a number, e.g. 5 or 12.5.');
  const canAdd = ready > 0 && undecided.length === 0 && !profitUnread;

  return (
    <section
      aria-label="Rates read from the message"
      className={cn(
        // clip, not hidden: hidden would stop the bar at the foot from sticking.
        'overflow-clip rounded-card border border-line bg-surface shadow-manifest',
        adding !== null && 'opacity-70',
      )}
      // What is being added must not change underneath the saving.
      inert={adding !== null}
    >
      <div className="border-b border-line bg-module-soft px-4 py-3">
        <h2 className="text-section text-hull">
          {count(queue.length, 'rate')} read from the message
        </h2>
        <p className="text-cell text-steel">Nothing is saved until you press Add.</p>
      </div>

      <div className="flex flex-col gap-6 p-4">
        {notes.length > 0 && (
          <ul className={cn(NOTICE, 'list-disc pl-7')}>
            {notes.map((note, i) => (
              <li key={`${i}-${note}`}>{note}</li>
            ))}
          </ul>
        )}

        <Step number={1} title="Fill in once, for every rate">
          <SharedFields
            id={id}
            offer={offer}
            options={options}
            canManageProfit={canManageProfit}
            onQueue={onQueue}
          />
        </Step>

        <Step number={2} title="Check the prices">
          {isPhone ? (
            <ul className="flex flex-col gap-3">
              {queue.map((item, index) => (
                <li
                  key={index}
                  className={cn(
                    'flex flex-col gap-3 rounded-card border border-line p-3',
                    item.state === 'skipped' && 'bg-paper',
                  )}
                >
                  <div className="flex items-start gap-3">
                    <Tick item={item} index={index} queue={queue} onQueue={onQueue} />
                    <div className="min-w-0 flex-1">
                      <Lane
                        item={item}
                        index={index}
                        offer={offer}
                        options={options}
                        canAddPort={canAddPort}
                        onQueue={onQueue}
                        onAddPort={onAddPort}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {tiers.map((tier) => (
                      <label key={tier.id} className="flex flex-col gap-1">
                        <span className="label-manifest">{tier.code}</span>
                        <Price
                          item={item}
                          index={index}
                          tier={tier}
                          queue={queue}
                          sell={canManageProfit ? mode : null}
                          onQueue={onQueue}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <RateState item={item} />
                    {item.state !== 'added' && (
                      <Button
                        variant="secondary"
                        onClick={() => onEdit(index)}
                        aria-label={`Edit ${offerLane(item)}`}
                      >
                        Edit
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="max-h-[32rem] overflow-auto rounded-manifest border border-line">
              <table className="w-full border-collapse text-cell">
                <thead className="sticky top-0 z-10 bg-module-soft">
                  <tr>
                    <th scope="col" className="border-b border-line py-2 pl-3">
                      <span className="sr-only">Add this rate</span>
                    </th>
                    <th scope="col" className="label-manifest border-b border-line px-3 py-2 text-left">
                      Lane
                    </th>
                    {tiers.map((tier) => (
                      <th
                        key={tier.id}
                        scope="col"
                        title={tier.label}
                        className="label-manifest whitespace-nowrap border-b border-line px-2 py-2 text-right"
                      >
                        {tier.code}
                      </th>
                    ))}
                    <th scope="col" className="label-manifest border-b border-line px-3 py-2 text-left">
                      Status
                    </th>
                    <th scope="col" className="label-manifest border-b border-line px-3 py-2 text-right">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {queue.map((item, index) => (
                    <tr
                      key={index}
                      className={cn(
                        'border-b border-line align-top last:border-b-0',
                        item.state === 'skipped' && 'bg-paper',
                      )}
                    >
                      <td className="w-px py-3 pl-3">
                        <Tick item={item} index={index} queue={queue} onQueue={onQueue} />
                      </td>
                      <td className="min-w-64 px-3 py-2.5">
                        <Lane
                          item={item}
                          index={index}
                          offer={offer}
                          options={options}
                          canAddPort={canAddPort}
                          onQueue={onQueue}
                          onAddPort={onAddPort}
                        />
                      </td>
                      {tiers.map((tier) => (
                        <td key={tier.id} className="w-px px-2 py-2">
                          <div className="w-24">
                            <Price
                              item={item}
                              index={index}
                              tier={tier}
                              queue={queue}
                              sell={canManageProfit ? mode : null}
                              onQueue={onQueue}
                            />
                          </div>
                        </td>
                      ))}
                      <td className="px-3 py-3">
                        <RateState item={item} />
                      </td>
                      <td className="w-px px-3 py-2 text-right">
                        {item.state !== 'added' && (
                          <Button
                            variant="secondary"
                            size="compact"
                            onClick={() => onEdit(index)}
                            aria-label={`Edit ${offerLane(item)}`}
                          >
                            Edit
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Step>

        <Step number={3} title="Extra charges and remarks">
          <Charges
            offer={offer}
            options={options}
            canAddCostHead={canAddCostHead}
            onChoose={onChoose}
          />
          <SharedRemarks id={id} queue={queue} onQueue={onQueue} />
        </Step>
      </div>

      {/*
        Always in sight: what is still needed, and the one button. The offsets
        undo the page's own bottom padding, or rows would show beneath it.
      */}
      <div className="sticky -bottom-6 z-20 sm:-bottom-5 flex flex-col gap-3 border-t border-line bg-paper px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p role="status" className={cn('text-cell', needs.length > 0 ? 'text-signal-ink' : 'text-steel')}>
          {adding !== null
            ? `Adding ${Math.min(adding.done + 1, adding.total)} of ${adding.total}…`
            : needs.length > 0
              ? needs.join(' ')
              : 'Everything is filled in.'}
        </p>
        <div className="flex shrink-0 gap-2">
          <Button variant="secondary" onClick={onDiscard}>
            {ticked.length === 0 && queue.some((item) => item.state === 'added') ? 'Close' : 'Discard'}
          </Button>
          <Button disabled={!canAdd} onClick={onAdd} className="max-sm:flex-1">
            {ready === 0 || ready === ticked.length
              ? `Add ${count(ticked.length, 'rate')}`
              : `Add ${ready} of ${count(ticked.length, 'rate')}`}
          </Button>
        </div>
      </div>
    </section>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="flex items-center gap-2 text-body font-semibold text-hull">
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-harbour font-mono text-cell text-white"
        >
          {number}
        </span>
        {title}
      </h3>
      {children}
    </div>
  );
}

// ------------------------------------------------------------------ step 1

/** The note the message left about a field, while a rate still lacks it. */
function noteFor(queue: RateQueueItem[], field: 'carrierId' | 'goodsTypeId' | 'purchaseSourceId' | 'currencyId') {
  const notes = queue.flatMap((item) =>
    item.state === 'waiting' && item.draft[field] === ''
      ? item.notes.filter((note) => note.field === field).map((note) => note.text)
      : [],
  );
  return [...new Set(notes)].join(' ') || undefined;
}

function SharedFields({
  id,
  offer,
  options,
  canManageProfit,
  onQueue,
}: {
  id: string;
  offer: OfferFlow;
  options: OfferOptions;
  canManageProfit: boolean;
  onQueue: (queue: RateQueueItem[]) => void;
}) {
  const { queue, today } = offer;
  const ticked = queue.filter((item) => item.state === 'waiting');
  const seller = sharedRateValue(queue, sellerOf);
  const validTo = sharedRateValue(queue, 'validTo');
  const lapsed =
    validTo !== null && validTo !== '' && validTo < today && ticked.some((i) => i.draft.status === 'PUBLISHED');

  /** The empty option: what to do, or that the rates already differ. */
  const prompt = (value: string | null, blanks: number): string =>
    value !== null ? 'Select' : blanks > 0 ? `Fill the ${blanks} left blank` : 'Different on each rate';

  const dropdown = (
    field: 'carrierId' | 'goodsTypeId' | 'currencyId',
    label: string,
    rows: LookupOption[],
  ) => {
    const value = sharedRateValue(queue, field);
    const blanks = ticked.filter((item) => item.draft[field] === '').length;
    return (
      <Field id={`${id}-${field}`} label={label} required hint={noteFor(queue, field)}>
        <Select
          id={`${id}-${field}`}
          value={value ?? ''}
          disabled={value === null && blanks === 0}
          onChange={(e) => onQueue(fillSharedField(queue, field, e.target.value))}
        >
          <option value="">{prompt(value, blanks)}</option>
          {rows.map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
        </Select>
      </Field>
    );
  };

  const date = (field: 'validFrom' | 'validTo', label: string) => {
    const value = sharedRateValue(queue, field);
    const differs = value === null && ticked.every((item) => item.draft[field] !== '') && ticked.length > 0;
    return (
      <Field id={`${id}-${field}`} label={label} required hint={differs ? 'Different on each rate.' : undefined}>
        <Input
          id={`${id}-${field}`}
          type="date"
          numeric
          value={value ?? ''}
          disabled={differs}
          onChange={(e) => onQueue(fillSharedField(queue, field, e.target.value))}
        />
      </Field>
    );
  };

  const sellerBlanks = ticked.filter((item) => item.draft.purchaseSourceId === '').length;

  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {dropdown('carrierId', 'Carrier', options.carriers)}
        <Field id={`${id}-seller`} label="Bought from" required hint={noteFor(queue, 'purchaseSourceId')}>
          <Select
            id={`${id}-seller`}
            value={seller ?? ''}
            disabled={seller === null && sellerBlanks === 0}
            onChange={(e) => {
              const [type, sellerId] = e.target.value.split(':');
              onQueue(fillSeller(queue, (type || 'CARRIER') as PurchaseSourceType, sellerId ?? ''));
            }}
          >
            <option value="">{prompt(seller, sellerBlanks)}</option>
            {(
              [
                ['CARRIER', options.carriers],
                ['AGENT', options.agents],
                ['VENDOR', options.vendors],
              ] as const
            ).map(([type, rows]) => (
              <optgroup key={type} label={PURCHASE_SOURCE_LABEL[type]}>
                {rows.map((row) => (
                  <option key={row.id} value={`${type}:${row.id}`}>
                    {row.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
        {dropdown('goodsTypeId', 'Goods type', options.goodsTypes)}
        {date('validFrom', 'Valid from')}
        {date('validTo', 'Valid to')}
        {dropdown('currencyId', 'Currency', options.currencies)}
        {canManageProfit && <ProfitFields id={id} queue={queue} onQueue={onQueue} />}
      </div>
      {lapsed && (
        <p className={NOTICE}>
          This offer ended on <span className="font-mono tabular-nums">{validTo}</span>. Change Valid
          to if it was extended. If not, the rates are saved as expired and sales cannot quote them.
        </p>
      )}
    </>
  );
}

/**
 * The profit on every rate, as the add row's Profit and Value. It starts at 5
 * percent (OFFER_PROFIT); the sell price it makes shows under each buy price.
 */
function ProfitFields({
  id,
  queue,
  onQueue,
}: {
  id: string;
  queue: RateQueueItem[];
  onQueue: (queue: RateQueueItem[]) => void;
}) {
  // With nothing ticked there is nothing to differ: the fields are just empty.
  const waiting = queue.some((item) => item.state === 'waiting');
  const type = waiting ? sharedRateValue(queue, (draft) => draft.profitType) : '';
  const value = waiting ? sharedRateValue(queue, (draft) => draft.profitValue) : '';
  const differs = 'Different on each rate. A change here sets every rate.';
  return (
    <>
      <Field id={`${id}-profitType`} label="Profit" hint={type === null ? differs : undefined}>
        <Select
          id={`${id}-profitType`}
          value={type ?? ''}
          onChange={(e) => onQueue(fillRateProfit(queue, { profitType: e.target.value }))}
        >
          {(type === null || type === '') && (
            <option value="">{type === null ? 'Different on each rate' : 'Select'}</option>
          )}
          {PROFIT_TYPES.map((profitType) => (
            <option key={profitType} value={profitType}>
              {PROFIT_TYPE_LABEL[profitType]}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        id={`${id}-profitValue`}
        label="Value"
        hint={value === null && type !== null ? differs : undefined}
        error={value !== null && !isProfitValue(value) ? 'Enter a number, e.g. 5 or 12.5.' : undefined}
      >
        <Input
          id={`${id}-profitValue`}
          numeric
          inputMode="decimal"
          value={value ?? ''}
          aria-invalid={value !== null && !isProfitValue(value)}
          aria-describedby={value !== null && !isProfitValue(value) ? `${id}-profitValue-error` : undefined}
          onChange={(e) => onQueue(fillRateProfit(queue, { profitValue: e.target.value }))}
          className="text-right"
        />
      </Field>
    </>
  );
}

// ------------------------------------------------------------------ step 2

interface RateProps {
  item: RateQueueItem;
  index: number;
}

function Tick({
  item,
  index,
  queue,
  onQueue,
}: RateProps & { queue: RateQueueItem[]; onQueue: (queue: RateQueueItem[]) => void }) {
  return (
    // The whole 36px around the box takes the tap.
    <label className="-m-2 flex size-9 items-center justify-center">
      <input
        type="checkbox"
        aria-label={`Add ${offerLane(item)}`}
        checked={item.state !== 'skipped'}
        disabled={item.state === 'added'}
        onChange={(e) => {
          const state = e.target.checked ? ('waiting' as const) : ('skipped' as const);
          onQueue(queue.map((other, i) => (i === index ? { ...other, state, error: null } : other)));
        }}
        className="size-4 accent-harbour"
      />
    </label>
  );
}

/** As the server stores it: anything but Percent is Flat. */
const profitTypeOf = (value: string): ProfitType => (value === 'PERCENT' ? 'PERCENT' : 'FLAT');

function Price({
  item,
  index,
  tier,
  queue,
  sell,
  onQueue,
}: RateProps & {
  tier: { id: string; code: string; label: string };
  queue: RateQueueItem[];
  /** The mode to work the sell price out in; null when it is not shown. */
  sell: RateMode | null;
  onQueue: (queue: RateQueueItem[]) => void;
}) {
  const buy = item.draft.prices[tier.id] ?? '';
  const { profitType, profitValue } = item.draft;
  // A preview, as the Price Add-on shows one: the database works out the stored figure.
  const sellPrice =
    sell === null || buy.trim() === '' || !isProfitValue(profitValue)
      ? null
      : previewSellPrice(buy, profitTypeOf(profitType), profitValue.trim() === '' ? '0' : profitValue, sell);
  return (
    <div className="flex flex-col gap-1">
      <Input
        numeric
        inputMode="decimal"
        aria-label={`${tier.label}, ${offerLane(item)}`}
        value={buy}
        disabled={item.state !== 'waiting'}
        onChange={(e) =>
          onQueue(
            carryRateEdits(queue, index, {
              ...item.draft,
              prices: { ...item.draft.prices, [tier.id]: e.target.value },
            }),
          )
        }
        className="text-right"
      />
      {sellPrice !== null && sellPrice !== '—' && (
        <p className="text-right text-cell text-steel">
          Sell <span className="font-mono tabular-nums text-hull">{sellPrice}</span>
        </p>
      )}
    </div>
  );
}

/** Where from, where to, and whatever else the message said about this lane alone. */
function Lane({
  item,
  index,
  offer,
  options,
  canAddPort,
  onQueue,
  onAddPort,
}: RateProps & {
  offer: OfferFlow;
  options: OfferOptions;
  canAddPort: boolean;
  onQueue: (queue: RateQueueItem[]) => void;
  onAddPort: (rate: number, port: InquiryReadNewPortDto) => void;
}) {
  const { queue } = offer;
  const { draft } = item;

  /** Said on the rate only where the rates differ; otherwise step 1 says it. */
  const ifDiffers = (field: SharedRateField, text: string): string[] =>
    sharedRateValue(queue, field) === null && text !== '' ? [text] : [];
  const facts = [
    ...ifDiffers('carrierId', nameIn(options.carriers, draft.carrierId)),
    ...ifDiffers('goodsTypeId', nameIn(options.goodsTypes, draft.goodsTypeId)),
    ...(sharedRateValue(queue, 'validFrom') === null || sharedRateValue(queue, 'validTo') === null
      ? [`${draft.validFrom || '?'} to ${draft.validTo || '?'}`]
      : []),
    ...(draft.route === '' ? [] : [draft.route]),
    ...(draft.transitDays === '' ? [] : [`${draft.transitDays} days transit`]),
    ...(draft.freeDays === '' ? [] : [`${draft.freeDays} free days`]),
  ];
  const notes = item.notes.filter(
    (note) =>
      note.field === null &&
      // One that is on every rate is said once, at the top.
      !(queue.length > 1 && queue.every((other) => other.notes.some((n) => n.text === note.text))),
  );

  const end = (field: 'polId' | 'podId', label: string, said: string | null) => {
    if (draft[field] !== '') return null;
    const offered = item.newPorts.find((port) => port.field === field);
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-signal-ink">
          {said === null
            ? `${label} is not in the message.`
            : offered === undefined
              ? (item.notes.find((note) => note.field === field)?.text ?? `Choose the ${label}.`)
              : 'Not in your ports:'}
        </p>
        <div className="w-40">
          <Select
            aria-label={`${label}, ${offerLane(item)}`}
            value=""
            onChange={(e) => onQueue(carryRateEdits(queue, index, { ...draft, [field]: e.target.value }))}
          >
            <option value="">Choose a port</option>
            {options.ports.map((port) => (
              <option key={port.id} value={port.id}>
                {port.name}
              </option>
            ))}
          </Select>
        </div>
        {canAddPort && offered !== undefined && (
          <Button variant="secondary" onClick={() => onAddPort(index, offered)}>
            Add as new port
          </Button>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div>
        <p className="font-medium text-hull">
          {nameIn(options.ports, draft.polId) || (item.origin ?? '?')}
          <span aria-label="to" className="px-1.5 text-steel">
            →
          </span>
          {nameIn(options.ports, draft.podId) || (item.destination ?? '?')}
        </p>
        <p className="text-steel">
          In the message: {offerLane(item)}
          {facts.length > 0 && ` · ${facts.join(' · ')}`}
        </p>
      </div>
      {item.state === 'waiting' && end('polId', 'POL', item.origin)}
      {item.state === 'waiting' && end('podId', 'POD', item.destination)}
      {notes.map((note, i) => (
        <p key={`${i}-${note.text}`} className="text-signal-ink">
          {note.text}
        </p>
      ))}
      {sharedRateValue(queue, 'remarks') === null && draft.remarks !== '' && (
        <p className="max-w-prose whitespace-pre-line text-steel">Remarks: {draft.remarks}</p>
      )}
      {item.error !== null && (
        <p role="alert" className="text-alert">
          {item.error}
        </p>
      )}
    </div>
  );
}

function RateState({ item }: { item: RateQueueItem }) {
  if (item.state === 'added') return <Status tone="active">Added</Status>;
  if (item.state === 'skipped') return <Status tone="inactive">Left out</Status>;
  if (item.error !== null) return <Status tone="overdue">Not added</Status>;
  const own = ownMissing(item);
  if (own.length > 0) return <Status tone="pending">Needs {own.join(', ')}</Status>;
  return isReady(item) ? <Status tone="active">Ready</Status> : <Status tone="pending">See step 1</Status>;
}

// ------------------------------------------------------------------ step 3

const REMARKS = 'remarks';

const choiceValue = (choice: RateChargeChoice | null): string =>
  choice === null
    ? ''
    : choice.kind === 'NEW'
      ? `new:${choice.unitId}`
      : choice.kind === 'COST_HEAD'
        ? `head:${choice.costHeadId}`
        : REMARKS;

function choiceFrom(value: string): RateChargeChoice | null {
  if (value === REMARKS) return { kind: 'REMARKS' };
  const [kind, id = ''] = value.split(':');
  if (kind === 'new') return { kind: 'NEW', unitId: id };
  if (kind === 'head') return { kind: 'COST_HEAD', costHeadId: id };
  return null;
}

function Charges({
  offer,
  options,
  canAddCostHead,
  onChoose,
}: {
  offer: OfferFlow;
  options: OfferOptions;
  canAddCostHead: boolean;
  onChoose: (charge: number, choice: RateChargeChoice | null) => void;
}) {
  const ticked = offer.queue.filter((item) => item.state === 'waiting');
  const known = sharedRateValue(offer.queue, (draft) => JSON.stringify(draft.localCharges));
  const lines = known === null ? [] : (ticked[0]?.draft.localCharges ?? []);
  const fresh = offer.charges.filter((entry) => entry.choice?.kind === 'NEW').length;

  if (offer.charges.length === 0 && lines.length === 0 && known !== null) {
    return <p className="text-cell text-steel">The message has no extra charges.</p>;
  }
  return (
    <>
      <ul className="divide-y divide-line rounded-manifest border border-line">
        {known === null && (
          <li className="px-3 py-2.5 text-cell text-steel">
            The local charges differ between the rates. Press Edit on a rate to see them.
          </li>
        )}
        {lines.map((line, i) => (
          <li
            key={i}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2.5 text-cell text-hull"
          >
            <span>
              {nameIn(options.costHeads, line.costHeadId)}:{' '}
              <span className="font-mono tabular-nums">
                {isoCurrency(nameIn(options.currencies, line.currencyId))}{' '}
                {purchasePrice(line.amount)}
              </span>
              {(line.containerSizeId ?? '') !== '' &&
                ` per ${nameIn(options.containerSizes, line.containerSizeId ?? '')}`}
            </span>
            <span className="text-steel">Local charge at {line.side ?? 'POL'}</span>
          </li>
        ))}
        {offer.charges.map(({ charge, choice, error }, index) => (
          <li key={charge.key} className="flex flex-col gap-2 px-3 py-2.5 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0 text-cell text-hull">
              <p className="break-words">{charge.wording}</p>
              {error !== null && (
                <p role="alert" className="text-alert">
                  {error}
                </p>
              )}
            </div>
            <div className="shrink-0 md:w-72">
              <Select
                aria-label={`Where ${charge.name} goes`}
                value={choiceValue(choice)}
                onChange={(e) => onChoose(index, choiceFrom(e.target.value))}
              >
                {choice === null && <option value="">Choose where it goes</option>}
                {canAddCostHead &&
                  charge.units.map((unit) => (
                    <option key={unit.id} value={`new:${unit.id}`}>
                      New cost head, per {unit.name}
                    </option>
                  ))}
                <option value={REMARKS}>Only in Remarks</option>
                {options.costHeads.length > 0 && (
                  <optgroup label="Your cost heads">
                    {options.costHeads.map((head) => (
                      <option key={head.id} value={`head:${head.id}`}>
                        {head.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
            </div>
          </li>
        ))}
      </ul>
      {offer.charges.length > 0 && (
        <p className="text-cell text-steel">
          These go on every rate you add.
          {fresh > 0 &&
            ` ${count(fresh, 'new cost head is', 'new cost heads are')} added to Settings too, so the next offer fills in by itself.`}
        </p>
      )}
    </>
  );
}

function SharedRemarks({
  id,
  queue,
  onQueue,
}: {
  id: string;
  queue: RateQueueItem[];
  onQueue: (queue: RateQueueItem[]) => void;
}) {
  const value = sharedRateValue(queue, 'remarks');
  if (value === null) {
    return (
      <p className="text-cell text-steel">
        Each rate has its own remarks, shown under its lane. Press Edit to change one.
      </p>
    );
  }
  return (
    <Field id={`${id}-remarks`} label="Remarks, on every rate">
      <textarea
        id={`${id}-remarks`}
        rows={3}
        maxLength={2000}
        value={value}
        onChange={(e) => onQueue(fillSharedField(queue, 'remarks', e.target.value))}
        className={cn(controlClasses, 'h-auto min-h-20 resize-y py-2 sm:h-auto')}
      />
    </Field>
  );
}
