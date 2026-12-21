'use client';

import {
  type ApiMeta,
  carryRateEdits,
  type CostHeadDto,
  DEFAULT_PAGE_SIZE,
  type FreightRateDto,
  type InquiryReadNewPortDto,
  type LookupOption,
  OFFER_PROFIT,
  type PortDto,
  portLabel,
  PROFIT_TYPES,
  PROFIT_TYPE_LABEL,
  PURCHASE_SOURCE_LABEL,
  PURCHASE_SOURCE_TYPES,
  type PurchaseSourceType,
  RATE_READ_TEXT_MAX,
  type RateChargeChoice,
  type RateDraftFields,
  type RateMode,
  type RateReadResultDto,
  RATE_STATUS_LABEL,
  purchasePrice,
  settleRateCharge,
  withSellerFromCarrier,
} from '@ff/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { MessageReader } from '@/components/ai/message-reader';
import { PortQuickAdd } from '@/components/sales/port-quick-add';
import { Button } from '@/components/ui/button';
import { controlClasses } from '@/components/ui/control';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, Select } from '@/components/ui/field';
import { MultiSelect } from '@/components/ui/multi-select';
import { PageHeader } from '@/components/ui/form-layout';
import { ConfirmDialog } from '@/components/ui/modal';
import { RowActions } from '@/components/ui/row-actions';
import { LinkedRecordsNote } from '@/components/ui/linked-records';
import { Status } from '@/components/ui/status';
import {
  ColumnScrollButtons,
  PINNED_END_EDGE,
  PINNED_START_EDGE,
  useHorizontalScroll,
} from '@/components/ui/table-scroll';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';
import { useLinkedIds, useLinkedSearch } from '@/lib/use-linked-search';
import { useIsPhone } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

import { LocalChargePanel } from './local-charge-panel';
import { type OfferFlow, offerLane, RateAiPanel, readyRates } from './rate-ai';
import { RateCard } from './rate-card';

/**
 * Purchase rate entry (MODULE_PURCHASE_SALES §5.1).
 *
 * One component for all three modes. Which tiers become columns comes from the
 * server's rate-tier list for this mode, so Sea LCL and Air are this same screen
 * with a different `mode` prop — §7 phase F asks for nine screens and one
 * component set, and that only holds if nothing here is FCL-specific.
 *
 * Keyboard-first by §5.1: the add row is a real row of inputs, Tab walks it in
 * column order, and Enter anywhere in it submits. The pricing team enters dozens
 * of lanes in a sitting and will not reach for the mouse.
 *
 * "Fill from message" (CLAUDE.md §14) reads an offer into one draft per lane.
 * While it is open its own short form (rate-ai.tsx) takes the add row's place;
 * the row comes back for one rate at a time, to change what the form leaves
 * out. Every rate is saved by the same create as one typed by hand.
 */

interface RateOptions {
  ports: LookupOption[];
  carriers: LookupOption[];
  containerSizes: LookupOption[];
  goodsTypes: LookupOption[];
  currencies: LookupOption[];
  vendors: LookupOption[];
  agents: LookupOption[];
  tiers: { id: string; code: string; label: string }[];
  costHeads: LookupOption[];
  canSeeBuyPrice: boolean;
  canManageProfit: boolean;
  /** Whether "Fill from message" is set up on the server. */
  aiEnabled: boolean;
}

const EMPTY_OPTIONS: RateOptions = {
  ports: [],
  carriers: [],
  containerSizes: [],
  goodsTypes: [],
  currencies: [],
  vendors: [],
  agents: [],
  tiers: [],
  costHeads: [],
  canSeeBuyPrice: false,
  canManageProfit: false,
  aiEnabled: false,
};

/** What the message is, on each screen, for the dialog that reads it. */
const OFFER_FROM: Record<RateMode, string> = {
  SEA_FCL: "the carrier's or agent's offer",
  SEA_LCL: "the co-loader's or agent's offer",
  AIR: "the airline's or agent's offer",
};

/** The add row as typed. Shared with "Fill from message", whose rates wait in this shape. */
type DraftRow = RateDraftFields;

const byName = (rows: LookupOption[]): LookupOption[] =>
  [...rows].sort((a, b) => a.name.localeCompare(b.name));

/** The rate with the offer's extra charges on it; null when one is on it already. */
function withCharges(row: DraftRow, charges: OfferFlow['charges']): DraftRow | null {
  let next: DraftRow | null = row;
  for (const { charge, choice } of charges) {
    // One still to be made a cost head cannot be there yet.
    if (next === null || choice === null || choice.kind === 'NEW') continue;
    next = settleRateCharge(next, charge, choice);
  }
  return next;
}

function emptyDraft(currencyId: string): DraftRow {
  return {
    polId: '',
    podId: '',
    carrierId: '',
    goodsTypeId: '',
    purchaseSourceType: 'CARRIER',
    purchaseSourceId: '',
    currencyId,
    validFrom: '',
    validTo: '',
    route: '',
    transitDays: '',
    freeDays: '',
    remarks: '',
    // A buyer records a rate because it has been bought, so the default is the
    // one that reaches sales. Draft is there for staging a lane that is not
    // agreed yet — see the note on status in the report for phase E.
    status: 'PUBLISHED',
    prices: {},
    profitType: 'FLAT',
    profitValue: '',
    localCharges: [],
  };
}

export function RateEntryScreen({
  mode,
  feature,
  title,
  description,
}: {
  mode: RateMode;
  feature: string;
  title: string;
  description: string;
}) {
  const { authorizedRequest, authorizedList, can } = useSession();

  const [options, setOptions] = useState<RateOptions>(EMPTY_OPTIONS);
  const [rows, setRows] = useState<FreightRateDto[]>([]);
  const [meta, setMeta] = useState<ApiMeta>({
    page: 1,
    limit: DEFAULT_PAGE_SIZE,
    total: 0,
    totalPages: 1,
  });
  const [page, setPage] = useState(1);
  /*
   * On by default (client decision, 2026-09-16). This is the buyer's own record
   * of what was bought, and a rate dropping off it the day after it lapsed read
   * as the rate having been deleted. Untick to see only live rates.
   */
  const [includeExpired, setIncludeExpired] = useState(true);
  /*
   * The same filters the price list carries. These screens are where rates are
   * bought, and a buyer works one lane at a time — without them, finding the
   * Chittagong–Hamburg rate to correct meant paging through every rate in the
   * mode.
   */
  // A link can open the list already searched (a notification's record).
  const linkedSearch = useLinkedSearch();
  const [searchInput, setSearchInput] = useState(linkedSearch);
  const [search, setSearch] = useState(linkedSearch);
  const [polIds, setPolIds] = useState<string[]>([]);
  const [podIds, setPodIds] = useState<string[]>([]);
  const [carrierId, setCarrierId] = useState('');
  const [goodsTypeId, setGoodsTypeId] = useState('');

  // Debounced, like every other search box in the product (§8).
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // A later link to this screen while it is open (another notification tapped).
  useEffect(() => {
    if (linkedSearch === '') return;
    setSearchInput(linkedSearch);
    setSearch(linkedSearch);
    setPage(1);
  }, [linkedSearch]);
  // A reminder about several rates opens on just those, from page 1.
  const linkedIds = useLinkedIds();
  useEffect(() => setPage(1), [linkedIds]);
  const [isPending, setPending] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draft, setDraft] = useState<DraftRow>(emptyDraft(''));
  /** The rate the add row is currently editing, if any (§5.1's Edit action). */
  const [editing, setEditing] = useState<FreightRateDto | null>(null);
  /** The rate the add row was copied from by Duplicate, if any. */
  const [copiedFrom, setCopiedFrom] = useState<FreightRateDto | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [isSaving, setSaving] = useState(false);
  const [isPanelOpen, setPanelOpen] = useState(false);
  const [toDelete, setToDelete] = useState<FreightRateDto | null>(null);
  const [isDeleting, setDeleting] = useState(false);

  const [isReading, setReading] = useState(false);
  /** The rates read from a message and not dealt with yet, if any. */
  const [offer, setOffer] = useState<OfferFlow | null>(null);
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null);
  /** A port the message names and the list lacks, and the rate it is for. */
  const [portToAdd, setPortToAdd] = useState<{ rate: number; port: InquiryReadNewPortDto } | null>(
    null,
  );
  const [isDiscarding, setDiscarding] = useState(false);

  const firstFieldRef = useRef<HTMLSelectElement>(null);

  // ------------------------------------------------------------ data loading

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await authorizedList<RateOptions>(
          `/api/tenant/purchase/rate-options?mode=${mode}`,
        );
        if (cancelled) return;
        setOptions(response.data);
        setDraft((current) =>
          current.currencyId === '' && response.data.currencies[0] !== undefined
            ? { ...current, currencyId: response.data.currencies[0].id }
            : current,
        );
      } catch (error) {
        if (!cancelled) {
          setLoadError(
            error instanceof ApiError ? error.message : 'Could not load the form options.',
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authorizedList, mode]);

  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setPending(true);
    const params = new URLSearchParams({
      mode,
      page: String(page),
      limit: String(DEFAULT_PAGE_SIZE),
      sortBy: 'validFrom',
      sortOrder: 'desc',
      includeExpired: String(includeExpired),
    });
    if (search !== '') params.set('search', search);
    if (linkedIds !== '') params.set('ids', linkedIds);
    if (polIds.length > 0) params.set('polIds', polIds.join(','));
    if (podIds.length > 0) params.set('podIds', podIds.join(','));
    if (carrierId !== '') params.set('carrierId', carrierId);
    if (goodsTypeId !== '') params.set('goodsTypeId', goodsTypeId);
    try {
      const response = await authorizedList<FreightRateDto[]>(
        `/api/tenant/purchase/rates?${params.toString()}`,
      );
      if (requestId !== requestIdRef.current) return;
      setRows(response.data);
      if (response.meta !== undefined) setMeta(response.meta);
      setLoadError(null);
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      setLoadError(error instanceof ApiError ? error.message : 'Could not load rates.');
    } finally {
      if (requestId === requestIdRef.current) setPending(false);
    }
  }, [
    authorizedList,
    carrierId,
    goodsTypeId,
    includeExpired,
    linkedIds,
    mode,
    page,
    podIds,
    polIds,
    search,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  // ------------------------------------------------------------------ saving

  const sourceOptions: LookupOption[] =
    draft.purchaseSourceType === 'CARRIER'
      ? options.carriers
      : draft.purchaseSourceType === 'VENDOR'
        ? options.vendors
        : options.agents;

  /** An existing rate, as the add row's inputs. */
  function draftFrom(rate: FreightRateDto): DraftRow {
    const prices: Record<string, string> = {};
    for (const line of rate.lines) {
      if (line.buyPrice !== undefined) prices[line.tierId] = line.buyPrice;
    }
    const first = rate.lines[0];

    return {
      polId: rate.polId,
      podId: rate.podId,
      carrierId: rate.carrierId,
      goodsTypeId: rate.goodsTypeId,
      purchaseSourceType: rate.purchaseSourceType,
      purchaseSourceId: rate.purchaseSourceId,
      currencyId: rate.currencyId,
      validFrom: rate.validFrom,
      validTo: rate.validTo,
      route: rate.route ?? '',
      transitDays: rate.transitDays === null ? '' : String(rate.transitDays),
      freeDays: rate.freeDays === null ? '' : String(rate.freeDays),
      // Without it, saving an edit wiped whatever the rate's remarks said.
      remarks: rate.remarks ?? '',
      // Expired is not a choice on the form. Saved as Published, the server
      // keeps it expired unless Valid to has moved to today or later.
      status: rate.status === 'EXPIRED' ? 'PUBLISHED' : rate.status,
      prices,
      profitType: first?.profitType ?? 'FLAT',
      profitValue: first?.profitValue ?? '',
      localCharges: rate.localCharges.map((charge) => ({
        costHeadId: charge.costHeadId,
        side: charge.side,
        /*
         * The container size, which this used to drop.
         *
         * It is what makes two charges different — THC on a 20ft and THC on a
         * 40ft are two lines, not a duplicate. Losing it meant a rate carrying
         * both came back into the form as the same charge twice, and saving it
         * was refused as a duplicate: "Each cost head can only appear once per
         * side." Editing a perfectly good rate failed, and the message pointed
         * at something the operator had not done.
         */
        containerSizeId: charge.containerSizeId ?? '',
        amount: charge.amount,
        currencyId: charge.currencyId,
        ...(charge.remarks === null ? {} : { remarks: charge.remarks }),
      })),
    };
  }

  /**
   * Loads an existing rate back into the add row.
   *
   * §5.1's list carries Edit | Delete, and this screen's shape is a row of
   * inputs — so Edit fills that row rather than opening a second form the user
   * would have to learn. The save edits the rate in place, expired or not.
   */
  function beginEdit(rate: FreightRateDto): void {
    setEditing(rate);
    setCopiedFrom(null);
    setAddError(null);
    setDraft(draftFrom(rate));
    firstFieldRef.current?.focus();
  }

  /**
   * Copies a rate into the add row as a new one (client request, 2026-10-17).
   *
   * Nothing is saved until Add. A buyer duplicates to change one thing — the
   * carrier, the POD, the validity — and a published copy of the same lane
   * over the same dates would be refused as an overlap anyway, so the copy
   * waits in the row for that change.
   */
  function beginDuplicate(rate: FreightRateDto): void {
    setEditing(null);
    setCopiedFrom(rate);
    setAddError(null);
    setDraft(draftFrom(rate));
    firstFieldRef.current?.focus();
  }

  /** Empties the add row. With an offer open, its form comes back. */
  function clearRow(): void {
    setEditing(null);
    setCopiedFrom(null);
    setAddError(null);
    if (offer !== null) setOffer({ ...offer, editing: null });
    setDraft(emptyDraft(draft.currencyId || (options.currencies[0]?.id ?? '')));
  }

  /** What the API takes for this row, or null when no tier has a price. */
  function bodyOf(row: DraftRow) {
    const lines = options.tiers
      .filter((tier) => (row.prices[tier.id] ?? '').trim() !== '')
      .map((tier) => ({
        tierId: tier.id,
        buyPrice: (row.prices[tier.id] ?? '').trim(),
        ...(options.canManageProfit
          ? { profitType: row.profitType, profitValue: row.profitValue.trim() }
          : {}),
      }));
    if (lines.length === 0) return null;

    return {
      mode,
      polId: row.polId,
      podId: row.podId,
      carrierId: row.carrierId,
      goodsTypeId: row.goodsTypeId,
      purchaseSourceType: row.purchaseSourceType,
      purchaseCarrierId: row.purchaseSourceType === 'CARRIER' ? row.purchaseSourceId : '',
      purchaseVendorId: row.purchaseSourceType === 'VENDOR' ? row.purchaseSourceId : '',
      purchaseAgentId: row.purchaseSourceType === 'AGENT' ? row.purchaseSourceId : '',
      currencyId: row.currencyId,
      validFrom: row.validFrom,
      validTo: row.validTo,
      route: row.route,
      transitDays: row.transitDays,
      freeDays: row.freeDays,
      remarks: row.remarks,
      status: row.status,
      lines,
      localCharges: row.localCharges,
    };
  }

  async function submitDraft(): Promise<void> {
    setAddError(null);

    const body = bodyOf(draft);
    if (body === null) {
      setAddError('Enter a price for at least one tier.');
      return;
    }
    // One of the offer's rates: back to its form, which adds them together.
    if (offer !== null && offer.editing !== null) {
      setOffer({
        ...offer,
        queue: carryRateEdits(offer.queue, offer.editing, draft),
        editing: null,
      });
      setDraft(emptyDraft(draft.currencyId));
      return;
    }

    setSaving(true);
    try {
      if (editing === null) {
        await authorizedRequest('/api/tenant/purchase/rates', { method: 'POST', body });
        toast.success('Rate added');
      } else {
        await authorizedRequest(`/api/tenant/purchase/rates/${editing.id}`, {
          method: 'PATCH',
          body,
        });
        toast.success('Rate saved');
      }
      clearRow();
      await load();
      firstFieldRef.current?.focus();
    } catch (error) {
      setAddError(
        error instanceof ApiError ? error.message : 'Could not save the rate. Please try again.',
      );
    } finally {
      setSaving(false);
    }
  }

  // ------------------------------------------------------- rates from a message

  /** Takes what was read. Returns why not, for the dialog to show, when it held no rates. */
  function receiveOffer(result: RateReadResultDto): string | null {
    if (result.drafts.length === 0) {
      return ['No rates for this screen were found in that message.', ...result.notes].join(' ');
    }
    const canAddCostHead = can('SETTING.COST_HEAD.CREATE');
    setReading(false);
    setEditing(null);
    setCopiedFrom(null);
    setAddError(null);
    setOffer({
      queue: withSellerFromCarrier(
        result.drafts.map(({ origin, destination, prefill, notes, newPorts }) => ({
          origin,
          destination,
          notes,
          newPorts,
          draft: { ...emptyDraft(''), ...prefill, ...(options.canManageProfit ? OFFER_PROFIT : {}) },
          state: 'waiting',
          error: null,
        })),
      ),
      charges: result.charges.map((charge) => ({
        charge,
        choice:
          canAddCostHead && charge.newUnitId !== null
            ? { kind: 'NEW', unitId: charge.newUnitId }
            : null,
        error: null,
      })),
      notes: result.notes,
      today: result.today,
      editing: null,
    });
    return null;
  }

  function closeOffer(): void {
    setOffer(null);
    setDraft(emptyDraft(options.currencies[0]?.id ?? ''));
  }

  /** Opens one of the offer's rates in the add row, for the fields its form leaves out. */
  function editOfferRate(index: number): void {
    const item = offer?.queue[index];
    if (offer === null || item === undefined) return;
    setAddError(null);
    setOffer({ ...offer, editing: index });
    setDraft(item.draft);
  }

  /** Where one of the offer's extra charges goes. Refused where it would be charged twice. */
  function chooseCharge(index: number, choice: RateChargeChoice | null): void {
    if (offer === null) return;
    const charges = offer.charges.map((entry, i) =>
      i === index ? { ...entry, choice, error: null } : entry,
    );
    const clashes = offer.queue.some(
      (item) => item.state !== 'added' && withCharges(item.draft, charges) === null,
    );
    setOffer({
      ...offer,
      charges: clashes
        ? offer.charges.map((entry, i) =>
            i === index
              ? { ...entry, error: 'These rates already have that cost head. Choose another place.' }
              : entry,
          )
        : charges,
    });
  }

  function portAdded(port: PortDto): void {
    // An airport added from a sea screen is saved, but is no use to this rate.
    if (portToAdd === null || port.type !== (mode === 'AIR' ? 'AIRPORT' : 'SEAPORT')) return;
    const { rate, port: asked } = portToAdd;
    setOptions((current) => ({
      ...current,
      ports: byName([...current.ports, { id: port.id, name: portLabel(port) }]),
    }));
    const item = offer?.queue[rate];
    if (offer === null || item === undefined) return;
    // Every other rate that names the same place takes it too.
    setOffer({
      ...offer,
      queue: carryRateEdits(offer.queue, rate, { ...item.draft, [asked.field]: port.id }),
    });
  }

  /**
   * The offer's one button. First the cost heads it needs, then every ticked
   * rate with nothing missing, one after another, each through the ordinary
   * create. What is refused stays in the form with the reason beside it.
   */
  async function addOffer(): Promise<void> {
    if (offer === null) return;
    const chosen = readyRates(offer.queue);
    setAdding({ done: 0, total: chosen.length });

    // A cost head made now is kept even if a rate is refused, so a second press
    // uses it instead of making it twice.
    const charges = [...offer.charges];
    const made = new Map<string, string>();
    for (const [index, entry] of offer.charges.entries()) {
      if (entry.choice?.kind !== 'NEW') continue;
      const name = entry.charge.name.trim();
      try {
        let costHeadId = made.get(name.toLowerCase());
        if (costHeadId === undefined) {
          const costHead = await authorizedRequest<CostHeadDto>('/api/tenant/setting/cost-heads', {
            method: 'POST',
            body: { name, category: 'SERVICE', unitId: entry.choice.unitId },
          });
          costHeadId = costHead.id;
          made.set(name.toLowerCase(), costHeadId);
          setOptions((current) => ({
            ...current,
            costHeads: byName([...current.costHeads, { id: costHead.id, name: costHead.name }]),
          }));
        }
        charges[index] = { ...entry, choice: { kind: 'COST_HEAD', costHeadId }, error: null };
      } catch (error) {
        charges[index] = {
          ...entry,
          error: error instanceof ApiError ? error.message : 'Could not add the cost head. Try again.',
        };
        toast.error('No rate was added yet. See the charge marked in step 3.');
        setOffer({ ...offer, charges });
        setAdding(null);
        return;
      }
    }

    const queue = [...offer.queue];
    let added = 0;
    for (const [done, index] of chosen.entries()) {
      setAdding({ done, total: chosen.length });
      const item = queue[index]!;
      const row = withCharges(item.draft, charges);
      if (row === null) {
        queue[index] = {
          ...item,
          error: 'Two of the extra charges are under one cost head. Change one of them in step 3.',
        };
        continue;
      }
      const body = bodyOf(row);
      try {
        await authorizedRequest('/api/tenant/purchase/rates', { method: 'POST', body });
        queue[index] = { ...item, state: 'added', error: null };
        added += 1;
      } catch (error) {
        queue[index] = {
          ...item,
          error: error instanceof ApiError ? error.message : 'Could not save this rate. Try again.',
        };
      }
    }

    if (added > 0) toast.success(`${added} rate${added === 1 ? '' : 's'} added`);
    if (added < chosen.length) toast.error('Some rates were not added. The reason is beside each one.');
    // Done when nothing ticked is left; what was unticked was left out on purpose.
    if (queue.some((item) => item.state === 'waiting')) setOffer({ ...offer, queue, charges });
    else closeOffer();
    setAdding(null);
    await load();
  }

  async function confirmDelete(): Promise<void> {
    if (toDelete === null) return;
    setDeleting(true);
    try {
      await authorizedRequest(`/api/tenant/purchase/rates/${toDelete.id}/delete`, {
        method: 'POST',
        body: { mode },
      });
      toast.success('Rate deleted');
      setToDelete(null);
      await load();
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'Could not delete the rate.');
    } finally {
      setDeleting(false);
    }
  }

  // -------------------------------------------------------------------- view

  const canCreate = can(`${feature}.CREATE`);
  const canEdit = can(`${feature}.EDIT`);
  const chargeCount = draft.localCharges.length;
  /** The offer's rate that is open in the add row. */
  const offerRate = offer === null || offer.editing === null ? undefined : offer.queue[offer.editing];
  const rowInUse = offerRate !== undefined || editing !== null || copiedFrom !== null;
  const isPhone = useIsPhone();
  const scroller = useHorizontalScroll([rows, options.tiers, isPhone]);

  /** A row's actions, the same in the table and on a phone card. */
  function actionsFor(rate: FreightRateDto) {
    return (
      <>
        {/* Editing rewrites every price, so it needs the buy prices to load.
            Without VIEW_BUY_PRICE they arrive absent (§4 rule 5) and saving
            would silently blank the costs. Expired rates are editable; a
            superseded version is not, because its successor carries the live
            figures. */}
        {canEdit && options.canSeeBuyPrice && !rate.isSuperseded && (
          <Button variant="text" size="inline" onClick={() => beginEdit(rate)}>
            Edit
          </Button>
        )}
        {/* A copy needs the buy prices to copy, for the same reason. */}
        {canCreate && options.canSeeBuyPrice && (
          <Button
            variant="text"
            size="inline"
            onClick={() => beginDuplicate(rate)}
            aria-label={`Duplicate ${rate.code}`}
          >
            Duplicate
          </Button>
        )}
        {canEdit && (
          <Button variant="destructive" size="inline" onClick={() => setToDelete(rate)}>
            Delete
          </Button>
        )}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={title}
        description={description}
        action={
          // One message at a time: the one on screen is finished or discarded first.
          canCreate && options.aiEnabled && offer === null ? (
            <Button variant="secondary" onClick={() => setReading(true)} data-tour="fill-from-message">
              Fill from message
            </Button>
          ) : null
        }
      />

      {loadError !== null && (
        <p
          role="alert"
          className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {loadError}
        </p>
      )}

      {/* One thing at a time: the offer's form, or the add row. */}
      {offer !== null && !rowInUse && (
        <RateAiPanel
          offer={offer}
          options={options}
          canAddPort={can('SETTING.SEA_AIR_PORT.CREATE')}
          canAddCostHead={can('SETTING.COST_HEAD.CREATE')}
          mode={mode}
          canManageProfit={options.canManageProfit}
          adding={adding}
          onQueue={(queue) => setOffer({ ...offer, queue })}
          onChoose={chooseCharge}
          onAddPort={(rate, port) => setPortToAdd({ rate, port })}
          onEdit={editOfferRate}
          onAdd={() => void addOffer()}
          onDiscard={() => {
            if (offer.queue.some((item) => item.state === 'waiting')) setDiscarding(true);
            else closeOffer();
          }}
        />
      )}

      {canCreate && (offer === null || rowInUse) && (
        <section
          aria-label={editing === null && offerRate === undefined ? 'Add a rate' : 'Edit a rate'}
          className="rounded-card border border-line bg-surface p-3 shadow-manifest"
          // §5.1: Enter submits from anywhere in the add row — unless it already
          // did something: picked a value in an open dropdown, or pressed the
          // button it is on (Local charges, Cancel).
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.defaultPrevented || isSaving) return;
            if (
              event.target instanceof Element &&
              event.target.closest('button:not([role="combobox"])') !== null
            ) {
              return;
            }
            event.preventDefault();
            void submitDraft();
          }}
        >
          {offer !== null && (
            <p className="mb-3 text-cell text-steel">
              {offerRate === undefined ? (
                'The rates from your message come back when you finish here.'
              ) : (
                <>
                  <span className="font-medium text-hull">{offerLane(offerRate)}</span>
                  {' — one of the rates from your message. It is added with the others, not here.'}
                </>
              )}
            </p>
          )}

          {/* Two columns on a phone; the row of §5.1 from sm up. */}
          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
            <LabelledControl label="POL" width="sm:w-44">
              <Select
                ref={firstFieldRef}
                aria-label="Port of loading"
                value={draft.polId}
                onChange={(e) => setDraft({ ...draft, polId: e.target.value })}
              >
                <option value="">Select</option>
                {options.ports.map((port) => (
                  <option key={port.id} value={port.id}>
                    {port.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            <LabelledControl label="POD" width="sm:w-44">
              <Select
                aria-label="Port of discharge"
                value={draft.podId}
                onChange={(e) => setDraft({ ...draft, podId: e.target.value })}
              >
                <option value="">Select</option>
                {options.ports.map((port) => (
                  <option key={port.id} value={port.id}>
                    {port.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            <LabelledControl label="Carrier" width="sm:w-40">
              <Select
                aria-label="Carrier"
                value={draft.carrierId}
                onChange={(e) => setDraft({ ...draft, carrierId: e.target.value })}
              >
                <option value="">Select</option>
                {options.carriers.map((carrier) => (
                  <option key={carrier.id} value={carrier.id}>
                    {carrier.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            <LabelledControl label="Goods type" width="sm:w-36">
              <Select
                aria-label="Goods type"
                value={draft.goodsTypeId}
                onChange={(e) => setDraft({ ...draft, goodsTypeId: e.target.value })}
              >
                <option value="">Select</option>
                {options.goodsTypes.map((goods) => (
                  <option key={goods.id} value={goods.id}>
                    {goods.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            {/* The tier inputs — driven by rate_tier, not by four fixed columns. */}
            {options.tiers.map((tier) => (
              <LabelledControl key={tier.id} label={tier.code} width="sm:w-24" title={tier.label}>
                <Input
                  numeric
                  inputMode="decimal"
                  aria-label={`Buy price for ${tier.label}`}
                  value={draft.prices[tier.id] ?? ''}
                  onChange={(e) =>
                    setDraft({ ...draft, prices: { ...draft.prices, [tier.id]: e.target.value } })
                  }
                />
              </LabelledControl>
            ))}

            <LabelledControl label="Currency" width="sm:w-24">
              <Select
                aria-label="Currency"
                value={draft.currencyId}
                onChange={(e) => setDraft({ ...draft, currencyId: e.target.value })}
              >
                {/* Only a message that does not say its currency leaves this open. */}
                {draft.currencyId === '' && <option value="">Select</option>}
                {options.currencies.map((currency) => (
                  <option key={currency.id} value={currency.id}>
                    {currency.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            {/* §4 rule 6: the margin fields exist only for the price team. */}
            {options.canManageProfit && (
              <>
                <LabelledControl label="Profit" width="sm:w-28">
                  <Select
                    aria-label="Profit type"
                    value={draft.profitType}
                    onChange={(e) => setDraft({ ...draft, profitType: e.target.value })}
                  >
                    {PROFIT_TYPES.map((value) => (
                      <option key={value} value={value}>
                        {PROFIT_TYPE_LABEL[value]}
                      </option>
                    ))}
                  </Select>
                </LabelledControl>
                <LabelledControl label="Value" width="sm:w-24">
                  <Input
                    numeric
                    inputMode="decimal"
                    aria-label="Profit value"
                    value={draft.profitValue}
                    onChange={(e) => setDraft({ ...draft, profitValue: e.target.value })}
                  />
                </LabelledControl>
              </>
            )}

            <LabelledControl label="Local charges" width="sm:w-32">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPanelOpen(true)}
                className="w-full justify-center"
              >
                {chargeCount === 0 ? 'Add' : `${chargeCount} line${chargeCount === 1 ? '' : 's'}`}
              </Button>
            </LabelledControl>

            {/* §5.1: the two dates always travel together. */}
            <LabelledControl label="Valid from" width="sm:w-36">
              <Input
                type="date"
                numeric
                aria-label="Valid from"
                value={draft.validFrom}
                onChange={(e) => {
                  const validFrom = e.target.value;
                  setDraft((d) => ({
                    ...d,
                    validFrom,
                    validTo: d.validTo !== '' && d.validTo < validFrom ? validFrom : d.validTo,
                  }));
                }}
              />
            </LabelledControl>
            <LabelledControl label="Valid to" width="sm:w-36">
              <Input
                type="date"
                numeric
                aria-label="Valid to"
                min={draft.validFrom === '' ? undefined : draft.validFrom}
                value={draft.validTo}
                onChange={(e) => setDraft({ ...draft, validTo: e.target.value })}
              />
            </LabelledControl>

            {/*
              Client request, 2026-09-06. Beside Transit deliberately: how the
              cargo travels and how long it takes are the same question to a
              buyer, and on one lane a direct sailing and a transhipment via
              Singapore are different products at different prices.
            */}
            <LabelledControl label="Route" width="sm:w-36">
              <Input
                aria-label="Route"
                placeholder="Direct, via Singapore"
                value={draft.route}
                onChange={(e) => setDraft({ ...draft, route: e.target.value })}
              />
            </LabelledControl>

            {/* §9 Q13: sales are asked both of these on every call. */}
            <LabelledControl label="Transit" width="sm:w-20">
              <Input
                numeric
                inputMode="numeric"
                aria-label="Transit days"
                value={draft.transitDays}
                onChange={(e) => setDraft({ ...draft, transitDays: e.target.value })}
              />
            </LabelledControl>
            <LabelledControl label="Free days" width="sm:w-20">
              <Input
                numeric
                inputMode="numeric"
                aria-label="Free days"
                value={draft.freeDays}
                onChange={(e) => setDraft({ ...draft, freeDays: e.target.value })}
              />
            </LabelledControl>

            {/* Published is what sales can quote (§4 rule 2). Draft stages a
                lane that is not agreed yet, and is exempt from the overlap
                constraint so alternatives can sit side by side. */}
            <LabelledControl label="Status" width="sm:w-28">
              <Select
                aria-label="Status"
                value={draft.status}
                onChange={(e) => setDraft({ ...draft, status: e.target.value })}
              >
                <option value="PUBLISHED">Published</option>
                <option value="DRAFT">Draft</option>
              </Select>
            </LabelledControl>

            <LabelledControl label="Purchase via" width="sm:w-32">
              <Select
                aria-label="Purchase source type"
                value={draft.purchaseSourceType}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    purchaseSourceType: e.target.value as PurchaseSourceType,
                    purchaseSourceId: '',
                  })
                }
              >
                {PURCHASE_SOURCE_TYPES.map((value) => (
                  <option key={value} value={value}>
                    {PURCHASE_SOURCE_LABEL[value]}
                  </option>
                ))}
              </Select>
            </LabelledControl>
            <LabelledControl label="Bought from" width="sm:w-40">
              <Select
                aria-label="Bought from"
                value={draft.purchaseSourceId}
                onChange={(e) => setDraft({ ...draft, purchaseSourceId: e.target.value })}
              >
                <option value="">Select</option>
                {sourceOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </Select>
            </LabelledControl>

            {/*
              A textarea, because remarks from a message run to several lines.
              Enter starts a new one here, so it is the one field that does not submit.
            */}
            <LabelledControl label="Remarks" width="max-sm:col-span-2 sm:w-80">
              <textarea
                aria-label="Remarks"
                rows={1}
                maxLength={2000}
                value={draft.remarks}
                onChange={(e) => setDraft({ ...draft, remarks: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.stopPropagation();
                }}
                className={cn(controlClasses, 'field-sizing-content h-auto max-h-40 min-h-10 resize-y py-2 sm:h-auto sm:min-h-9 sm:py-1.5')}
              />
            </LabelledControl>

            <Button
              type="button"
              onClick={() => void submitDraft()}
              disabled={isSaving}
              className="max-sm:col-span-2"
            >
              {isSaving ? 'Saving…' : offerRate !== undefined ? 'Done' : editing === null ? 'Add' : 'Save changes'}
            </Button>
            {(editing !== null || copiedFrom !== null || offerRate !== undefined) && (
              <Button
                type="button"
                variant="secondary"
                onClick={clearRow}
                disabled={isSaving}
                className="max-sm:col-span-2"
              >
                Cancel
              </Button>
            )}
          </div>

          {copiedFrom !== null && (
            <p className="mt-2 text-cell text-steel">
              Copied from <span className="font-mono tabular-nums text-hull">{copiedFrom.code}</span>
              {' — change what differs, then Add to save it as a new rate.'}
            </p>
          )}

          {editing !== null && (
            <p className="mt-2 text-cell text-steel">
              Editing <span className="font-mono tabular-nums text-hull">{editing.code}</span>
              {editing.isExpired
                ? ' — this rate has expired. Saving updates it in place; move Valid to to today or later to make it quotable again.'
                : ' — saving updates this rate in place.'}
            </p>
          )}

          {addError !== null && (
            <p role="alert" className="mt-2 text-cell text-alert">
              {addError}
            </p>
          )}
        </section>
      )}

      {/*
        The count sat immediately after the checkbox and read as "Include
        expired 1 rate" — as though one expired rate were waiting. It is the
        total on the list. Pushed to the other end and given a verb, so the two
        controls stop forming a sentence they never meant.
      */}
      <LinkedRecordsNote noun={['rate', 'rates']} shown={isPending ? null : meta.total} />

      <div className="flex flex-wrap items-end gap-3">
        <div className="flex w-full flex-col gap-1 sm:w-64">
          <span className="label-field">Search</span>
          <Input
            aria-label="Search rates"
            placeholder="Code, port or carrier"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>
        {/*
          Either end takes several ports, but not both — the price list's rule,
          for the price list's reason: a grid whose rows share neither end is a
          search result pretending to be a comparison.
        */}
        <div className="flex w-full flex-col gap-1 sm:w-56">
          <span className="label-field">POL</span>
          <MultiSelect
            id={`${mode}-entry-pol`}
            options={options.ports}
            value={polIds}
            onChange={(next) => {
              setPolIds(next);
              if (next.length > 1 && podIds.length > 1) setPodIds(podIds.slice(0, 1));
              setPage(1);
            }}
            placeholder="All origins"
            searchPlaceholder="Filter ports"
          />
        </div>
        <div className="flex w-full flex-col gap-1 sm:w-56">
          <span className="label-field">POD</span>
          <MultiSelect
            id={`${mode}-entry-pod`}
            options={options.ports}
            value={podIds}
            onChange={(next) => {
              setPodIds(next);
              if (next.length > 1 && polIds.length > 1) setPolIds(polIds.slice(0, 1));
              setPage(1);
            }}
            placeholder="All destinations"
            searchPlaceholder="Filter ports"
          />
        </div>
        <div className="flex min-w-0 grow basis-2/5 flex-col gap-1 sm:w-44 sm:flex-none">
          <span className="label-field">Carrier</span>
          <Select
            aria-label="Filter by carrier"
            value={carrierId}
            onChange={(e) => {
              setCarrierId(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All</option>
            {options.carriers.map((carrier) => (
              <option key={carrier.id} value={carrier.id}>
                {carrier.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex min-w-0 grow basis-2/5 flex-col gap-1 sm:w-44 sm:flex-none">
          <span className="label-field">Goods type</span>
          <Select
            aria-label="Filter by goods type"
            value={goodsTypeId}
            onChange={(e) => {
              setGoodsTypeId(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All</option>
            {options.goodsTypes.map((goods) => (
              <option key={goods.id} value={goods.id}>
                {goods.name}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-body text-steel">
          <input
            type="checkbox"
            checked={includeExpired}
            onChange={(e) => {
              setIncludeExpired(e.target.checked);
              setPage(1);
            }}
            className="size-4 accent-harbour"
          />
          Include expired
        </label>
        <span className="text-cell text-steel">
          Showing {meta.total} rate{meta.total === 1 ? '' : 's'}
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-card border border-line bg-surface shadow-manifest">
          {isPending ? (
            <p className="px-4 py-10 text-center text-body text-steel">Loading rates…</p>
          ) : (
            <EmptyState
              title="No rates yet"
              description={
                canCreate
                  ? 'Use the row above to add the first lane you have bought.'
                  : 'No rates have been bought for this mode yet.'
              }
            />
          )}
        </div>
      ) : isPhone ? (
        <ul className={cn('flex flex-col gap-3', isPending && 'opacity-60')}>
          {rows.map((rate) => (
            <li key={rate.id}>
              <RateCard
                rate={rate}
                tiers={options.tiers}
                showBuy
                badge={<RateStatus rate={rate} />}
                details={[
                  { label: 'Local charges', value: <LocalCount rate={rate} />, numeric: true },
                  { label: 'Route', value: rate.route ?? '—' },
                  { label: 'Validity', value: <Validity rate={rate} />, numeric: true },
                  { label: 'Purchase via', value: <PurchaseVia rate={rate} /> },
                ]}
                actions={actionsFor(rate)}
              />
            </li>
          ))}
        </ul>
      ) : (
        /*
          Wider than a laptop once the tiers are in, so it scrolls sideways
          under the Code column pinned left and the Action column pinned right
          — Edit used to be the last column, off the edge of the screen.
        */
        <div
          {...scroller.props}
          className={cn(
            'group/scroller relative overflow-x-auto rounded-card border border-line bg-surface shadow-manifest',
            isPending && 'opacity-60',
          )}
        >
          <table className="w-full min-w-max border-collapse text-cell">
            <thead>
              <tr className="bg-module-soft">
                <th
                  scope="col"
                  className={cn(
                    'label-manifest sticky left-0 z-20 whitespace-nowrap border-b border-r border-line bg-module-soft px-3 py-2.5 text-left',
                    PINNED_START_EDGE,
                  )}
                >
                  Code
                </th>
                <Th>POL</Th>
                <Th>POD</Th>
                <Th>Carrier</Th>
                <Th>Goods</Th>
                {options.tiers.map((tier) => (
                  <Th key={tier.id} numeric title={tier.label}>
                    {tier.code}
                  </Th>
                ))}
                <Th numeric>Local</Th>
                {/* The buyer typed it on the row above; they should see it back. */}
                <Th>Route</Th>
                <Th>Validity</Th>
                <Th>Purchase via</Th>
                <Th>Status</Th>
                {/* Right-aligned over the action pills, as DataTable does. */}
                <th
                  scope="col"
                  className={cn(
                    'label-manifest sticky right-0 z-20 whitespace-nowrap border-b border-l border-line bg-module-soft px-3 py-2.5 text-right',
                    PINNED_END_EDGE,
                  )}
                >
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((rate) => (
                <tr
                  key={rate.id}
                  className="group border-b border-line last:border-b-0 hover:bg-row-hover [&>td]:align-top"
                >
                  <td
                    className={cn(
                      'sticky left-0 z-10 whitespace-nowrap border-r border-line bg-module-soft px-3 py-2 font-mono font-medium tabular-nums text-harbour',
                      'transition-colors duration-[120ms] group-hover:bg-row-hover',
                      PINNED_START_EDGE,
                    )}
                  >
                    {rate.code}
                  </td>
                  <Td>{rate.polName ?? rate.polCode}</Td>
                  <Td>{rate.podName ?? rate.podCode}</Td>
                  <Td>{rate.carrierName}</Td>
                  <Td>{rate.goodsTypeName}</Td>
                  {options.tiers.map((tier) => {
                    const line = rate.lines.find((l) => l.tierId === tier.id);
                    return (
                      <td
                        key={tier.id}
                        className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums"
                      >
                        {line === undefined ? (
                          <span className="text-steel">—</span>
                        ) : (
                          <>
                            <div className="text-hull">
                              {purchasePrice(line.sellPrice, mode)}{' '}
                              <span className="text-steel">{rate.currencyCode}</span>
                            </div>
                            {/* Absent when the server withheld it (§4 rule 5). */}
                            {line.buyPrice !== undefined && (
                              <div className="text-steel">buy {purchasePrice(line.buyPrice, mode)}</div>
                            )}
                          </>
                        )}
                      </td>
                    );
                  })}
                  <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                    <LocalCount rate={rate} />
                  </td>
                  <td className="px-3 py-2 text-steel">
                    <div className="w-max max-w-[14rem]">{rate.route ?? '—'}</div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums">
                    <Validity rate={rate} />
                  </td>
                  <Td>
                    <PurchaseVia rate={rate} />
                  </Td>
                  <td className="px-3 py-1.5">
                    <RateStatus rate={rate} />
                  </td>
                  <td
                    className={cn(
                      'sticky right-0 z-10 border-l border-line bg-surface px-3 py-1 text-right',
                      'transition-colors duration-[120ms] group-hover:bg-row-hover',
                      PINNED_END_EDGE,
                    )}
                  >
                    <RowActions>{actionsFor(rate)}</RowActions>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-4">
          <ColumnScrollButtons scroller={scroller} />
          {meta.totalPages > 1 && (
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="compact"
                disabled={page <= 1 || isPending}
                onClick={() => setPage((p) => p - 1)}
              >
                Previous
              </Button>
              <span className="whitespace-nowrap text-cell text-steel">
                Page {meta.page} of {meta.totalPages}
              </span>
              <Button
                variant="secondary"
                size="compact"
                disabled={page >= meta.totalPages || isPending}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          )}
        </div>
      )}

      <LocalChargePanel
        open={isPanelOpen}
        onOpenChange={setPanelOpen}
        charges={draft.localCharges}
        costHeads={options.costHeads}
        containerSizes={options.containerSizes}
        currencies={options.currencies}
        defaultCurrencyId={draft.currencyId}
        onChange={(localCharges) => setDraft((d) => ({ ...d, localCharges }))}
      />

      <MessageReader<RateReadResultDto>
        open={isReading}
        onClose={() => setReading(false)}
        endpoint={`/api/tenant/purchase/rates/read-message?mode=${mode}`}
        description={`Paste ${OFFER_FROM[mode]}, add the files that came with it, or both. Each lane becomes a rate for you to check. Nothing is saved until you add it.`}
        label="Offer"
        maxCharacters={RATE_READ_TEXT_MAX}
        onRead={receiveOffer}
      />

      <PortQuickAdd
        open={portToAdd !== null}
        onOpenChange={(open) => {
          if (!open) setPortToAdd(null);
        }}
        initial={portToAdd?.port ?? null}
        onCreated={portAdded}
      />

      <ConfirmDialog
        open={isDiscarding}
        onOpenChange={setDiscarding}
        title="Discard the rates that are left?"
        message="The rates from this message that you have not added are dropped. Rates already added stay."
        confirmLabel="Discard"
        destructive
        onConfirm={() => {
          setDiscarding(false);
          closeOffer();
        }}
      />

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null);
        }}
        title="Delete this rate?"
        message={
          toDelete === null
            ? ''
            : `${toDelete.code} will stop appearing in price lists. Quotations that already reference it are unaffected.`
        }
        confirmLabel="Delete"
        destructive
        isPending={isDeleting}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

/** A column-header label sitting above an add-row control. */
function LabelledControl({
  label,
  width,
  title,
  children,
}: {
  label: string;
  width: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${width}`} title={title}>
      <span className="label-manifest">{label}</span>
      {children}
    </div>
  );
}

function Th({
  children,
  numeric,
  title,
}: {
  children: React.ReactNode;
  numeric?: boolean;
  title?: string;
}) {
  return (
    <th
      scope="col"
      title={title}
      className={cn(
        'label-manifest whitespace-nowrap border-b border-line px-3 py-2.5',
        numeric === true ? 'text-right' : 'text-left',
      )}
    >
      {children}
    </th>
  );
}

/** A text cell: its own width up to 18rem, wrapping only past it (§12). */
function Td({ children }: { children: React.ReactNode }) {
  return (
    <td className="px-3 py-2 text-hull">
      <div className="w-max max-w-[18rem]">{children}</div>
    </td>
  );
}

function RateStatus({ rate }: { rate: FreightRateDto }) {
  return (
    <Status tone={rate.status === 'PUBLISHED' ? 'active' : rate.status === 'DRAFT' ? 'pending' : 'inactive'}>
      {RATE_STATUS_LABEL[rate.status]}
    </Status>
  );
}

/*
 * Client decision, 2026-09-06: the charges, not their sum. A total across cost
 * heads in different currencies was never a figure anyone could bill from, and
 * it read as one.
 */
function LocalCount({ rate }: { rate: FreightRateDto }) {
  return (
    <span className="text-steel">
      {rate.localChargeCount === 0
        ? '—'
        : `${rate.localChargeCount} line${rate.localChargeCount === 1 ? '' : 's'}`}
    </span>
  );
}

function Validity({ rate }: { rate: FreightRateDto }) {
  return (
    <>
      <div className="text-hull">{rate.validFrom}</div>
      <div className={rate.expiringSoon ? 'text-signal' : 'text-steel'}>
        {rate.validTo}
        {rate.expiringSoon && ' • expiring'}
        {rate.isExpired && ' • expired'}
      </div>
    </>
  );
}

/*
 * The short name when the party has one (client, 2026-10-17), the full name on
 * hover. Dotted, so the hover is findable.
 */
function PurchaseVia({ rate }: { rate: FreightRateDto }) {
  return rate.purchaseSourceShortName === null ? (
    <>{rate.purchaseSourceName}</>
  ) : (
    <abbr
      title={rate.purchaseSourceName}
      className="cursor-help underline decoration-steel decoration-dotted underline-offset-2"
    >
      {rate.purchaseSourceShortName}
    </abbr>
  );
}
