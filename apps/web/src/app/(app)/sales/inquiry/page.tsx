'use client';

import {
  type InquiryDto,
  carryToLaterRoutes,
  settleRouteField,
  type InquiryReadResultDto,
  inquiryReadRouteLabel,
  INQUIRY_STATUS_TONE,
  INQUIRY_TAB_LABEL,
  INQUIRY_TAB_STATUSES,
  INQUIRY_TABS,
  type InquirySortField,
  type InquiryTab,
  type InquiryTabCountsDto,
  type LookupOption,
  SHIPMENT_TYPES,
} from '@ff/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, Select } from '@/components/ui/field';
import { InquiryAiNotice, InquiryAiPaste } from '@/components/sales/inquiry-ai';
import { InquiryForm } from '@/components/sales/inquiry-form';
import { PageHeader } from '@/components/ui/form-layout';
import { Modal } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { Tabs } from '@/components/ui/tabs';
import { useSession } from '@/lib/session';
import { useOpenLinkedRow } from '@/lib/use-linked-search';
import { useMasterList } from '@/lib/use-master-list';

import { AgentQuoteDrawer } from './agent-quote-drawer';
import { CarrierPositionDrawer } from './carrier-position-drawer';
import { FollowupDrawer } from './followup-drawer';
import { PriceDrawer } from './price-drawer';
import { QuoteBreakdownHover } from './quote-breakdown-hover';
import { ViewDrawer } from './view-drawer';

/**
 * Sales → Inquiry List (docs/MODULE_PURCHASE_SALES.md §5.5).
 *
 * The screen sales works the pipeline from. Its five row actions are five
 * separate permissions — seeing the list implies none of them.
 *
 * The OWN/ALL toggle only renders for someone the server would honour it for.
 * That is presentation, not enforcement: §4 rule 10 is decided in the API, and
 * asking for ALL without VIEW_ALL simply returns your own rows.
 */
interface InquiryOptions {
  seaPorts: LookupOption[];
  airPorts: LookupOption[];
  salesmen: LookupOption[];
  canViewAll: boolean;
  canSetOutcome: boolean;
  /** Whether "Fill from message" is set up on the server. */
  aiEnabled: boolean;
}

const SHIPMENT_LABEL: Record<string, string> = { SEA: 'Sea', AIR: 'Air' };

const isInquiryTab = (value: string | null): value is InquiryTab =>
  (INQUIRY_TABS as readonly (string | null)[]).includes(value);
const inquiryCode = (inquiry: InquiryDto): string => inquiry.code;

/** §5.5's "Required Container" column, from the §5.4 volume grid. */
function requiredVolume(inquiry: InquiryDto): string {
  if (inquiry.volumes.length === 0) return '—';
  return inquiry.volumes
    .map((v) => {
      if (v.volumeKind === 'FCL') {
        return `${v.quantity ?? 0} × ${v.containerSizeCode ?? '?'}`;
      }
      if (v.volumeKind === 'LCL') return `${v.cbm ?? '0'} CBM`;
      return `${v.weightKg ?? '0'} KG`;
    })
    .join(', ');
}

export default function InquiryListPage() {
  const { authorizedRequest, can } = useSession();
  const router = useRouter();
  /*
   * Owner, 2026-11-01: three tabs over the statuses — Active (open to
   * quoted), Won, and Lost & closed (lost, expired, cancelled) — and the
   * most recent inquiry first.
   */
  // A link to one inquiry (the Assistant's) names the tab it is listed under,
  // and asks for the whole team's: it may be a colleague's. The server still
  // decides whose a person may see.
  const linkParams = useSearchParams();
  const linkedTab = linkParams.get('tab');
  const linkedAll = linkParams.get('scope') === 'ALL';
  const [tab, setTab] = useState<InquiryTab>(isInquiryTab(linkedTab) ? linkedTab : 'ACTIVE');
  const list = useMasterList<InquiryDto, InquirySortField>(
    `/api/tenant/sales/inquiries?tab=${tab}`,
    'inquiryDate',
    undefined,
    'desc',
    linkedAll ? { scope: 'ALL' } : {},
  );
  // Each tab's count under the other filters, refreshed whenever the list is.
  const [tabCounts, setTabCounts] = useState<InquiryTabCountsDto | null>(null);
  useEffect(() => {
    const params = new URLSearchParams();
    const term = list.searchInput.trim();
    if (term !== '') params.set('search', term);
    for (const [key, value] of Object.entries(list.filters)) {
      if (value !== '' && key !== 'status') params.set(key, value);
    }
    let current = true;
    authorizedRequest<InquiryTabCountsDto>(`/api/tenant/sales/inquiries/tab-counts?${params.toString()}`)
      .then((counts) => {
        if (current) setTabCounts(counts);
      })
      .catch(() => {
        if (current) setTabCounts(null);
      });
    return () => {
      current = false;
    };
    // Keyed on list.rows, not the filters: a reload is when the filters it
    // was made with — the search after its debounce — have settled.
  }, [authorizedRequest, list.rows]);

  function changeTab(next: InquiryTab): void {
    setTab(next);
    // A status belongs to one tab, so it does not travel; the page starts again.
    list.setFilter('status', '');
  }
  // A later link while the list is open (another answer's inquiry tapped).
  const { setFilter } = list;
  const linkKey = linkParams.toString();
  const linkShown = useRef(linkKey);
  useEffect(() => {
    if (linkKey === linkShown.current) return;
    linkShown.current = linkKey;
    if (!isInquiryTab(linkedTab)) return;
    setTab(linkedTab);
    setFilter('status', '');
    if (linkedAll) setFilter('scope', 'ALL');
  }, [linkKey, linkedTab, linkedAll, setFilter]);
  const [options, setOptions] = useState<InquiryOptions | null>(null);
  const [viewing, setViewing] = useState<InquiryDto | null>(null);
  // A link to one inquiry opens it in its View, as the row's View button does.
  useOpenLinkedRow(list.rows, inquiryCode, can('SALES.INQUIRY.VIEW') ? setViewing : null);
  const [followingUp, setFollowingUp] = useState<InquiryDto | null>(null);
  const [carrierPosition, setCarrierPosition] = useState<InquiryDto | null>(null);
  const [agentQuotes, setAgentQuotes] = useState<InquiryDto | null>(null);
  const [pricing, setPricing] = useState<InquiryDto | null>(null);
  /** null closed · 'new' raising · an inquiry editing that one. */
  const [formFor, setFormFor] = useState<InquiryDto | 'new' | null>(null);
  /** The paste dialog. */
  const [pasting, setPasting] = useState(false);
  /**
   * What a pasted message was read into, and which of its routes the form
   * holds. One route is one inquiry, so a message with three routes is three
   * forms, opened one after another.
   */
  const [aiFlow, setAiFlow] = useState<{ result: InquiryReadResultDto; index: number } | null>(
    null,
  );
  /** Bumped per opening, so the form remounts and seeds itself from the new values. */
  const [formSeed, setFormSeed] = useState(0);

  /** Opens the New inquiry form, empty or filled from a read message. */
  function openNewForm(read: InquiryReadResultDto | null): void {
    setAiFlow(read === null ? null : { result: read, index: 0 });
    setFormSeed((seed) => seed + 1);
    setFormFor('new');
  }

  /** Moves the form on to the route after `index`, or closes it after the last. */
  function openRouteAfter(result: InquiryReadResultDto, index: number): void {
    const next = result.drafts[index + 1];
    if (next === undefined) {
      setFormFor(null);
      setAiFlow(null);
      return;
    }
    setAiFlow({ result, index: index + 1 });
    setFormSeed((seed) => seed + 1);
    toast.info(`Route ${index + 2} of ${result.drafts.length}: ${inquiryReadRouteLabel(next)}`);
  }

  /** The route the open form was filled from, when it was. */
  const aiDraft =
    formFor === 'new' && aiFlow !== null ? (aiFlow.result.drafts[aiFlow.index] ?? null) : null;

  useEffect(() => {
    void authorizedRequest<InquiryOptions>('/api/tenant/sales/inquiry-options')
      .then(setOptions)
      .catch(() => setOptions(null));
  }, [authorizedRequest]);

  const ports = [...(options?.seaPorts ?? []), ...(options?.airPorts ?? [])];

  /*
   * Quote opens the quotation this inquiry becomes.
   *
   * It used to POST /quote, which set the inquiry to QUOTED on its own. That
   * was right when there was nowhere for a quotation to live and is wrong now:
   * §5.3 rule 9 makes an inquiry QUOTED when its quotation is *sent*, and an
   * inquiry marked quoted with no document behind it is a lie the list tells
   * about itself. So this navigates, and the status follows the document.
   *
   * An inquiry that already has one goes to it rather than starting a second.
   */
  function quote(inquiry: InquiryDto): void {
    router.push(
      inquiry.quotation === null
        ? `/cs/quotation/new?inquiryId=${inquiry.id}`
        : `/cs/quotation/${inquiry.quotation.id}`,
    );
  }

  const columns: DataTableColumn<InquiryDto>[] = [
    { id: 'inquiryDate', header: 'Date', numeric: true, sortable: true, cell: (r) => r.inquiryDate },
    { id: 'customer', header: 'Customer', cell: (r) => r.customerName },
    {
      id: 'shipmentType',
      header: 'Shipment Type',
      cell: (r) => SHIPMENT_LABEL[r.shipmentType] ?? r.shipmentType,
    },
    // The name, not the code: an operator scanning a board knows Chittagong
    // and has to translate CGP. numeric is off because a place is not a figure.
    { id: 'pol', header: 'POL', cell: (r) => r.polName ?? r.polCode },
    { id: 'pod', header: 'POD', cell: (r) => r.podName ?? r.podCode },
    {
      id: 'commodity',
      header: 'Commodity',
      // Several per inquiry since §3; the column stays one line.
      cell: (r) => (r.commodities.length === 0 ? '—' : r.commodities.map((c) => c.name).join(', ')),
    },
    { id: 'volume', header: 'Required Container', numeric: true, cell: requiredVolume },
    {
      id: 'quotedPrice',
      header: 'Quoted Price',
      align: 'right',
      numeric: true,
      cell: (r) =>
        r.quotedPrice === null ? (
          <span className="text-steel">—</span>
        ) : (
          // Keyed on the figure: once the price moves, the breakdown is fetched again.
          <QuoteBreakdownHover key={`${r.id}-${r.quotedPrice}`} inquiryId={r.id}>
            {`${r.currencyCode ?? ''} ${r.quotedPrice}`.trim()}
          </QuoteBreakdownHover>
        ),
    },
    {
      /*
       * §6.2's Quotation column: View when this inquiry has one, a dash when it
       * does not. The pair of columns reads the way the desk works — Quoted
       * Price is the figure attached to the inquiry, this is the document that
       * went out carrying it.
       */
      id: 'quotation',
      header: 'Quotation',
      cell: (r) =>
        r.quotation === null ? (
          <span className="text-steel">—</span>
        ) : (
          <Link
            href={{ pathname: `/cs/quotation/${r.quotation.id}` }}
            className="text-harbour hover:underline"
            title={`${r.quotation.code}${r.quotation.revisionNo > 1 ? ` revision ${r.quotation.revisionNo}` : ''}`}
          >
            View
          </Link>
        ),
    },
    {
      id: 'validTo',
      header: 'Valid to Date',
      numeric: true,
      sortable: true,
      cell: (r) =>
        r.validTo === null ? (
          <span className="text-steel">—</span>
        ) : (
          // §4 rule 11: past its window but the job has not run yet.
          <span className={r.isLapsed ? 'text-alert' : undefined}>{r.validTo}</span>
        ),
    },
    {
      id: 'status',
      header: 'Status',
      sortable: true,
      cell: (r) => (
        <Status tone={r.isLapsed ? 'overdue' : INQUIRY_STATUS_TONE[r.status]}>
          {r.isLapsed ? 'Lapsed' : r.status}
        </Status>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Live Inquiry"
        description="Every customer request on the board. Price it, follow it up, and turn it into a quotation."
        action={
          can('SALES.INQUIRY.CREATE') ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              {options?.aiEnabled === true && (
                <Button variant="secondary" onClick={() => setPasting(true)} data-tour="fill-from-message">
                  Fill from message
                </Button>
              )}
              <Button onClick={() => openNewForm(null)}>+ New inquiry</Button>
            </div>
          ) : null
        }
      />

      <Tabs
        label="Inquiry stage"
        value={tab}
        onChange={changeTab}
        tabs={INQUIRY_TABS.map((t) => ({ id: t, label: INQUIRY_TAB_LABEL[t], count: tabCounts?.[t] }))}
      />

      {/* §5.5 filters, in the client's order. Two to a row on a phone. */}
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <Input
          type="search"
          placeholder="Search inquiry no or customer"
          aria-label="Search inquiries"
          value={list.searchInput}
          onChange={(event) => list.setSearchInput(event.target.value)}
          className="col-span-2 sm:w-64"
        />
        <Input
          type="date"
          aria-label="From date"
          numeric
          value={list.filters['fromDate'] ?? ''}
          onChange={(event) => list.setFilter('fromDate', event.target.value)}
          className="sm:w-40"
        />
        <Input
          type="date"
          aria-label="To date"
          numeric
          value={list.filters['toDate'] ?? ''}
          onChange={(event) => list.setFilter('toDate', event.target.value)}
          className="sm:w-40"
        />
        <Select
          aria-label="Shipment type"
          value={list.filters['shipmentType'] ?? ''}
          onChange={(event) => list.setFilter('shipmentType', event.target.value)}
          className="sm:w-32"
        >
          <option value="">All modes</option>
          {SHIPMENT_TYPES.map((t) => (
            <option key={t} value={t}>
              {SHIPMENT_LABEL[t] ?? t}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Port of loading"
          value={list.filters['polId'] ?? ''}
          onChange={(event) => list.setFilter('polId', event.target.value)}
          className="sm:w-44"
        >
          <option value="">All POL</option>
          {ports.map((p) => (
            <option key={`pol-${p.id}`} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Port of discharge"
          value={list.filters['podId'] ?? ''}
          onChange={(event) => list.setFilter('podId', event.target.value)}
          className="sm:w-44"
        >
          <option value="">All POD</option>
          {ports.map((p) => (
            <option key={`pod-${p.id}`} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Salesman"
          value={list.filters['salesmanId'] ?? ''}
          onChange={(event) => list.setFilter('salesmanId', event.target.value)}
          className="sm:w-40"
        >
          <option value="">All salesmen</option>
          {(options?.salesmen ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        {/* The open tab's statuses; Won is one status, so it has nothing to choose. */}
        {INQUIRY_TAB_STATUSES[tab].length > 1 && (
          <Select
            aria-label="Status"
            value={list.filters['status'] ?? ''}
            onChange={(event) => list.setFilter('status', event.target.value)}
            className="sm:w-36"
          >
            <option value="">All statuses</option>
            {INQUIRY_TAB_STATUSES[tab].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        )}

        {/* §4 rule 10's scope, shown only to someone it would change anything for. */}
        {options?.canViewAll === true && (
          <Select
            aria-label="Whose inquiries"
            value={list.filters['scope'] ?? 'OWN'}
            onChange={(event) => list.setFilter('scope', event.target.value)}
            className="sm:w-36"
          >
            <option value="OWN">Mine</option>
            <option value="ALL">Whole team</option>
          </Select>
        )}

        {list.hasFilters && (
          <Button variant="secondary" onClick={list.clearFilters} className="col-span-2">
            Clear filters
          </Button>
        )}
      </div>

      {list.error !== null && (
        <p
          role="alert"
          className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {list.error}
        </p>
      )}

      <DataTable
        columns={columns}
        rows={list.rows}
        getRowId={(r) => r.id}
        getCode={(r) => r.code}
        codeHeader="Inquiry No"
        total={list.meta.total}
        page={list.page}
        limit={list.meta.limit}
        sortBy={list.sortBy}
        sortOrder={list.sortOrder}
        onSortChange={(by, order) => list.setSort(by as InquirySortField, order)}
        onPageChange={list.setPage}
        isPending={list.isPending}
        actions={(row) => (
          <>
            {can('SALES.INQUIRY.VIEW') && (
              <Button variant="text" size="inline" onClick={() => setViewing(row)}>
                View
              </Button>
            )}
            {/* §5.5: Edit is blocked once WON. Hidden rather than disabled (§7). */}
            {can('SALES.INQUIRY.EDIT') && row.status !== 'WON' && (
              <Button variant="text" size="inline" onClick={() => setFormFor(row)}>
                Edit
              </Button>
            )}
            {/* §7 gives Price Check its own action: a salesman who may read
                an inquiry does not automatically get to read what the company
                paid for the lane. */}
            {can('SALES.INQUIRY.PRICE_CHECK') && (
              <Button variant="text" size="inline" onClick={() => setPricing(row)}>
                Price
              </Button>
            )}
            {/* §6.2's sixth action, and what CR-001's rankings were built for. */}
            {can('SALES.INQUIRY.CARRIER_POSITION') && (
              <Button variant="text" size="inline" onClick={() => setCarrierPosition(row)}>
                Carrier Position
              </Button>
            )}
            {/* What the agents came back with. Same permission as viewing the
                inquiry: whoever may read the lane may read what was quoted
                against it. */}
            {can('SALES.INQUIRY.VIEW') && (
              <Button variant="text" size="inline" onClick={() => setAgentQuotes(row)}>
                Agent quotes({row.agentQuoteCount})
              </Button>
            )}
            {can('SALES.INQUIRY.FOLLOWUP') && (
              <Button variant="text" size="inline" onClick={() => setFollowingUp(row)}>
                Follow Up({row.followupCount})
              </Button>
            )}
            {/* Both permissions, because the destination needs the second: a
                salesman who may convert an inquiry but not raise a quotation
                would otherwise land on a form that refuses them. */}
            {can('SALES.INQUIRY.CONVERT_QUOTE') &&
              (row.quotation !== null || can('CUSTOMER_SERVICE.QUOTATION.CREATE')) &&
              row.status !== 'WON' &&
              row.status !== 'LOST' && (
                <Button variant="text" size="inline" onClick={() => quote(row)}>
                  {row.quotation === null ? 'Quote' : 'Open quotation'}
                </Button>
              )}
          </>
        )}
        empty={
          list.hasFilters ? (
            <EmptyState
              title="No inquiries match those filters"
              description="Try a wider date range or clear the filters to see them all."
              action={
                <Button variant="secondary" onClick={list.clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : tab === 'ACTIVE' ? (
            <EmptyState
              title="No active inquiries"
              description="Raise an inquiry to start working the pipeline. Won ones, and lost, expired or cancelled ones, are in their own tabs."
              action={
                can('SALES.INQUIRY.CREATE') ? (
                  <Button onClick={() => openNewForm(null)}>+ New inquiry</Button>
                ) : null
              }
            />
          ) : (
            <EmptyState
              title={tab === 'WON' ? 'No won inquiries yet' : 'No lost or closed inquiries'}
              description={
                tab === 'WON'
                  ? 'An inquiry moves here when its quotation is won.'
                  : 'Inquiries that were lost, expired or cancelled are listed here.'
              }
            />
          )
        }
      />

      {/* The client asked for the form as a modal. §8 would send seventeen
          fields to a full page, so the modal is the wide variant rather than
          the 32rem default — a single scrolling column would be worse than the
          page it replaces. */}
      <Modal
        open={formFor !== null}
        onOpenChange={(open) => !open && setFormFor(null)}
        size="wide"
        title={
          formFor === 'new' || formFor === null
            ? aiFlow !== null && aiDraft !== null && aiFlow.result.drafts.length > 1
              ? `New inquiry (${aiFlow.index + 1} of ${aiFlow.result.drafts.length})`
              : 'New inquiry'
            : `Edit ${formFor.code}`
        }
        description={
          formFor === 'new' || formFor === null
            ? 'Capture what the customer asked for. The number is assigned on save.'
            : undefined
        }
      >
        {formFor !== null && (
          <>
            {aiFlow !== null && aiDraft !== null && (
              <InquiryAiNotice
                result={aiFlow.result}
                index={aiFlow.index}
                canAddCustomer={can('CRM.CUSTOMER.CREATE')}
                onSkip={() => openRouteAfter(aiFlow.result, aiFlow.index)}
              />
            )}
            <InquiryForm
              // Remounts between rows, so an edit never opens on the last one's
              // values — the form seeds its state from props on mount. The seed
              // does the same between a blank form, one filled from a message,
              // and each next route of that message.
              key={formFor === 'new' ? `new-${formSeed}` : formFor.id}
              inquiry={formFor === 'new' ? null : formFor}
              {...(aiFlow !== null && aiDraft !== null
                ? {
                    prefill: aiDraft.prefill,
                    suggestedCustomer: aiFlow.result.newCustomer,
                    // A customer added on this route is the customer of the rest.
                    onCustomerCreated: (customer: { id: string }) =>
                      setAiFlow((flow) =>
                        flow === null
                          ? null
                          : {
                              ...flow,
                              result: carryToLaterRoutes(flow.result, flow.index, {
                                customerId: customer.id,
                              }),
                            },
                      ),
                    suggestedPorts: aiDraft.newPorts,
                    // A port added here is settled on this route, and handed to
                    // any later route that names the same place.
                    onPortCreated: (field: 'polId' | 'podId', port: { id: string }) =>
                      setAiFlow((flow) =>
                        flow === null
                          ? null
                          : {
                              ...flow,
                              result: settleRouteField(
                                carryToLaterRoutes(
                                  flow.result,
                                  flow.index,
                                  field === 'polId' ? { polId: port.id } : { podId: port.id },
                                ),
                                flow.index,
                                field,
                              ),
                            },
                      ),
                  }
                : {})}
              onSaved={(saved) => {
                void list.reload();
                if (aiFlow !== null && aiDraft !== null) {
                  // The next route takes the customer and the ports the person
                  // settled on here, where it shares them.
                  openRouteAfter(
                    carryToLaterRoutes(aiFlow.result, aiFlow.index, {
                      customerId: saved.customerId,
                      polId: saved.polId,
                      podId: saved.podId,
                    }),
                    aiFlow.index,
                  );
                  return;
                }
                setFormFor(null);
              }}
              onCancel={() => setFormFor(null)}
            />
          </>
        )}
      </Modal>

      <InquiryAiPaste
        open={pasting}
        onClose={() => setPasting(false)}
        onRead={(result) => {
          setPasting(false);
          openNewForm(result);
        }}
      />

      <ViewDrawer
        inquiry={viewing}
        canSetOutcome={options?.canSetOutcome === true}
        onClose={() => setViewing(null)}
        onChanged={() => void list.reload()}
      />
      <CarrierPositionDrawer
        inquiry={carrierPosition}
        onClose={() => setCarrierPosition(null)}
      />

      <FollowupDrawer
        inquiry={followingUp}
        onClose={() => setFollowingUp(null)}
        onChanged={() => void list.reload()}
      />
      <PriceDrawer
        inquiry={pricing}
        onClose={() => setPricing(null)}
        onChanged={() => void list.reload()}
      />
      <AgentQuoteDrawer inquiry={agentQuotes} onClose={() => setAgentQuotes(null)} />
    </div>
  );
}
