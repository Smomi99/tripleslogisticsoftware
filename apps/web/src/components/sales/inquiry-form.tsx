'use client';

import {
  type CustomerDto,
  type InquiryDto,
  type InquiryReadNewCustomerDto,
  type InquiryReadNewPortDto,
  type InquiryReadVolumeDto,
  type InquiryPartyOption,
  type LaneCheckDto,
  type InquiryVolumeInput,
  LOADING_TYPES,
  LOADING_TYPE_LABEL,
  type LoadingType,
  type LookupOption,
  MOVEMENT_TYPES,
  MOVEMENT_TYPE_LABEL,
  type MovementType,
  airportLabel,
  portLabel,
  type PortDto,
  type PortType,
  pricedByAgents,
  SHIPMENT_TYPES,
  SHIPMENT_TYPE_LABEL,
  type ShipmentType,
} from '@ff/shared';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { CustomerQuickAdd } from '@/components/sales/customer-quick-add';
import { PortQuickAdd } from '@/components/sales/port-quick-add';
import { Button } from '@/components/ui/button';
import { Field, Input, Select } from '@/components/ui/field';
import { MultiSelect } from '@/components/ui/multi-select';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * The §5.4 inquiry form, for raising one or editing one.
 *
 * Extracted from the New Inquiry page so that Edit is the same form rather than
 * a second implementation of it — the row action previously linked at the
 * capture page, which only ever POSTed, so editing silently raised a duplicate.
 *
 * Two behaviours the spec calls out are the reason this is not a generic form:
 *   - Volume is a grid whose rows depend on Shipment Type — container sizes for
 *     Sea, a single CBM row for LCL, a single KG row for Air.
 *   - The customer quick-add creates a customer without leaving the form, and
 *     returns with it selected.
 */

interface InquiryOptions {
  sources: LookupOption[];
  customers: LookupOption[];
  seaPorts: LookupOption[];
  airPorts: LookupOption[];
  commodities: { id: string; name: string; hsCode: string | null }[];
  goodsTypes: LookupOption[];
  containerTypes: LookupOption[];
  termsOfShipment: LookupOption[];
  modes: LookupOption[];
  currencies: LookupOption[];
  salesmen: LookupOption[];
  containerSizes: LookupOption[];
  agents: LookupOption[];
  defaultSalesmanId: string | null;
  canSetOutcome: boolean;
  canViewAll: boolean;
}

const EMPTY: InquiryOptions = {
  sources: [],
  customers: [],
  seaPorts: [],
  airPorts: [],
  commodities: [],
  goodsTypes: [],
  containerTypes: [],
  termsOfShipment: [],
  modes: [],
  currencies: [],
  salesmen: [],
  containerSizes: [],
  agents: [],
  defaultSalesmanId: null,
  canSetOutcome: false,
  canViewAll: false,
};

const today = (): string => new Date().toISOString().slice(0, 10);

/**
 * One column of the client's Required-container grid.
 *
 * Their wireframe puts four rows under each container size: the quantity, a
 * free-text container size, a weight and a target price. `amount` is whichever
 * the column measures — containers for FCL, CBM for LCL, KG for Air.
 */
interface VolumeCell {
  amount: string;
  note: string;
  /** Dry, Reefer, Flat Rack, Open Top — §6.1's Container Type column. */
  containerTypeId: string;
  weightKg: string;
  targetPrice: string;
}

const EMPTY_CELL: VolumeCell = {
  amount: '',
  note: '',
  containerTypeId: '',
  weightKg: '',
  targetPrice: '',
};

/** Turns saved volume rows back into the grid's keyed cells. */
function volumesOf(inquiry: InquiryDto | null): Record<string, VolumeCell> {
  if (inquiry === null) return {};
  const values: Record<string, VolumeCell> = {};
  for (const volume of inquiry.volumes) {
    const key =
      volume.volumeKind === 'AIR'
        ? 'air'
        : volume.volumeKind === 'LCL'
          ? 'lcl'
          : volume.containerSizeId === null
            ? null
            : `fcl:${volume.containerSizeId}`;
    if (key === null) continue;
    values[key] = {
      amount:
        volume.volumeKind === 'AIR'
          ? (volume.weightKg ?? '')
          : volume.volumeKind === 'LCL'
            ? (volume.cbm ?? '')
            : String(volume.quantity ?? ''),
      note: volume.containerSizeNote ?? '',
      containerTypeId: volume.containerTypeId ?? '',
      weightKg: volume.weightKg ?? '',
      targetPrice: volume.targetPrice ?? '',
    };
  }
  return values;
}

/**
 * The grid's cells from values read out of a pasted message ("Fill from
 * message"), keyed like `volumesOf` keys a saved inquiry's.
 */
function cellsFromPrefill(rows: InquiryReadVolumeDto[] | undefined): Record<string, VolumeCell> {
  const values: Record<string, VolumeCell> = {};
  for (const row of rows ?? []) {
    const key =
      row.volumeKind === 'AIR'
        ? 'air'
        : row.volumeKind === 'LCL'
          ? 'lcl'
          : row.containerSizeId === undefined
            ? null
            : `fcl:${row.containerSizeId}`;
    if (key === null) continue;
    values[key] = {
      // The column's own measure: KG for air, CBM for LCL, a count for FCL.
      amount:
        row.volumeKind === 'AIR'
          ? (row.weightKg ?? '')
          : row.volumeKind === 'LCL'
            ? (row.cbm ?? '')
            : (row.quantity ?? ''),
      note: '',
      containerTypeId: row.containerTypeId ?? '',
      weightKg: row.volumeKind === 'AIR' ? '' : (row.weightKg ?? ''),
      targetPrice: row.targetPrice ?? '',
    };
  }
  return values;
}

/**
 * Starting values for a NEW inquiry raised from somewhere else — a sales lead
 * (docs/SALES_LEAD_FOB.md §5 step 03). Ignored when editing: an existing
 * inquiry is opened as it was saved.
 */
export interface InquiryPrefill {
  sourceId?: string;
  customerId?: string;
  shipmentType?: ShipmentType;
  loadingType?: '' | LoadingType;
  movementType?: MovementType;
  polId?: string;
  podId?: string;
  commodityItemIds?: string[];
  expectedShipmentDate?: string;
  remarks?: string;
  salesmanId?: string;
  leadId?: string;
  /** The Required container grid, from "Fill from message". */
  volumes?: InquiryReadVolumeDto[];
  /** US dollars, when that grid came with a target price. */
  currencyId?: string;
}

export function InquiryForm({
  inquiry,
  prefill,
  suggestedCustomer,
  onCustomerCreated,
  suggestedPorts,
  onPortCreated,
  onSaved,
  onCancel,
}: {
  /** null raises a new inquiry; an inquiry edits that one. */
  inquiry: InquiryDto | null;
  prefill?: InquiryPrefill;
  /**
   * "Fill from message" read a customer the list does not have. Shown under
   * Customer with an "Add as new customer" that opens the quick-add filled in.
   */
  suggestedCustomer?: InquiryReadNewCustomerDto | null;
  /** Told when the quick-add creates a customer, so later routes can use it. */
  onCustomerCreated?: (customer: CustomerDto) => void;
  /**
   * "Fill from message" read a POL or POD the port list does not have. Shown
   * under that field with an "Add as new port" that opens the port quick-add.
   */
  suggestedPorts?: InquiryReadNewPortDto[];
  /** Told when a port is added from here, so later routes can use it. */
  onPortCreated?: (field: 'polId' | 'podId', port: PortDto) => void;
  onSaved: (inquiry: InquiryDto) => void;
  onCancel: () => void;
}) {
  const { authorizedRequest, authorizedList, can } = useSession();
  const isEdit = inquiry !== null;
  const seed = isEdit ? undefined : prefill;

  const [options, setOptions] = useState<InquiryOptions>(EMPTY);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [isSaving, setSaving] = useState(false);
  const [isQuickAddOpen, setQuickAddOpen] = useState(false);
  /** What the quick-add opens with: the read suggestion, or nothing from the plain "+". */
  const [quickAddInitial, setQuickAddInitial] = useState<InquiryReadNewCustomerDto | null>(null);
  /** The port being added from a suggestion; the dialog is open while it is set. */
  const [portToAdd, setPortToAdd] = useState<InquiryReadNewPortDto | null>(null);
  /** Ports added from this form, shown before the loaded list until it reloads. */
  const [extraPorts, setExtraPorts] = useState<(LookupOption & { type: PortType })[]>([]);

  // §5.4's field order, kept as the order of this state block.
  const [inquiryDate, setInquiryDate] = useState(inquiry?.inquiryDate ?? today());
  const [sourceId, setSourceId] = useState(inquiry?.sourceId ?? seed?.sourceId ?? '');
  const [shipmentType, setShipmentType] = useState<ShipmentType>(
    inquiry?.shipmentType ?? seed?.shipmentType ?? 'SEA',
  );
  const [customerId, setCustomerId] = useState(inquiry?.customerId ?? seed?.customerId ?? '');
  const [movementType, setMovementType] = useState<MovementType>(
    inquiry?.movementType ?? seed?.movementType ?? 'OUTBOUND',
  );
  const [polId, setPolId] = useState(inquiry?.polId ?? seed?.polId ?? '');
  const [podId, setPodId] = useState(inquiry?.podId ?? seed?.podId ?? '');
  /**
   * §3 made commodity a multi-select, each line carrying its own HS code.
   *
   * Held as an array rather than two parallel ones so a row can never lose
   * track of which code belongs to it.
   */
  const [commodities, setCommodities] = useState<{ commodityItemId: string; hsCode: string }[]>(
    inquiry?.commodities.map((c) => ({
      commodityItemId: c.commodityItemId,
      hsCode: c.hsCode ?? '',
    })) ??
      seed?.commodityItemIds?.map((commodityItemId) => ({ commodityItemId, hsCode: '' })) ??
      [],
  );
  const [goodsTypeId, setGoodsTypeId] = useState(inquiry?.goodsTypeId ?? '');
  const [weightKg, setWeightKg] = useState(inquiry?.weightKg ?? '');
  const [targetPrice, setTargetPrice] = useState(inquiry?.targetPrice ?? '');
  const [placeOfReceipt, setPlaceOfReceipt] = useState(inquiry?.placeOfReceipt ?? '');
  const [tosId, setTosId] = useState(inquiry?.tosId ?? '');
  const [modeId, setModeId] = useState(inquiry?.modeId ?? '');
  const [loadingType, setLoadingType] = useState<'' | LoadingType>(
    inquiry?.loadingType ?? seed?.loadingType ?? '',
  );
  const [volumes, setVolumes] = useState<Record<string, VolumeCell>>(
    inquiry !== null ? volumesOf(inquiry) : cellsFromPrefill(seed?.volumes),
  );
  // Who the inquiry goes to. Inbound offers agents, Outbound customers.
  const [partyOptions, setPartyOptions] = useState<InquiryPartyOption[]>([]);
  const [partyIds, setPartyIds] = useState<string[]>(
    inquiry?.parties.map((p) => p.partyId) ?? [],
  );
  const [partyContactIds, setPartyContactIds] = useState<string[]>(
    inquiry?.partyContacts.map((c) => c.contactId) ?? [],
  );
  const [notifyEmails, setNotifyEmails] = useState(inquiry?.notifyEmails ?? '');
  /**
   * Whether this lane already has a live buying rate. Null until both ports are
   * chosen — there is no lane to ask about before that.
   */
  const [laneStatus, setLaneStatus] = useState<LaneCheckDto | null>(null);
  /** Once the operator edits the box by hand, stop overwriting what they typed. */
  const [emailsTouched, setEmailsTouched] = useState(inquiry?.notifyEmails != null);
  const [currencyId, setCurrencyId] = useState(inquiry?.currencyId ?? seed?.currencyId ?? '');
  const [expectedShipmentDate, setExpectedShipmentDate] = useState(
    inquiry?.expectedShipmentDate ?? seed?.expectedShipmentDate ?? '',
  );
  const [validTo, setValidTo] = useState(inquiry?.validTo ?? '');
  const [remarks, setRemarks] = useState(inquiry?.remarks ?? seed?.remarks ?? '');
  const [salesmanId, setSalesmanId] = useState(inquiry?.salesmanId ?? seed?.salesmanId ?? '');

  const [extraCustomers, setExtraCustomers] = useState<LookupOption[]>([]);
  const [leads, setLeads] = useState<LookupOption[]>([]);
  const [leadId, setLeadId] = useState(inquiry?.leadId ?? seed?.leadId ?? '');
  /**
   * Owner, 2026-12-23: an overseas agent nominated this business. Ticked, the
   * agent is required, and their own login shows the bookings made from it.
   * Unticking keeps the choice in the box, so ticking again restores it.
   */
  const [nominated, setNominated] = useState(inquiry?.nomineeAgentId != null);
  const [nomineeAgentId, setNomineeAgentId] = useState(inquiry?.nomineeAgentId ?? '');

  const hasSeededSalesman = seed?.salesmanId !== undefined && seed.salesmanId !== '';
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await authorizedList<InquiryOptions>(
          '/api/tenant/sales/inquiry-options',
        );
        if (cancelled) return;
        setOptions(response.data);
        // §5.4: "Salesman defaults to the logged-in user's employee record."
        // Only when raising — an existing inquiry keeps whoever owns it, and
        // one raised from a lead keeps the lead's owner.
        if (!isEdit && !hasSeededSalesman && response.data.defaultSalesmanId !== null) {
          setSalesmanId(response.data.defaultSalesmanId);
        }
        // A prefilled commodity takes its HS code the way a picked one does.
        setCommodities((current) =>
          current.map((row) =>
            row.hsCode !== ''
              ? row
              : {
                  ...row,
                  hsCode:
                    response.data.commodities.find((c) => c.id === row.commodityItemId)?.hsCode ?? '',
                },
          ),
        );
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof ApiError ? error.message : 'Could not load the form.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authorizedList, isEdit, hasSeededSalesman]);

  // §9 Q12: an inquiry records the lead it came from, when it came from one.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await authorizedList<LookupOption[]>('/api/tenant/sales/lead-options');
        if (!cancelled) setLeads(response.data);
      } catch {
        // Leads are optional; the field simply stays empty.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authorizedList]);

  // §4 rule 9's reasoning again: an air inquiry runs between airports.
  const portType: PortType = shipmentType === 'AIR' ? 'AIRPORT' : 'SEAPORT';
  const ports = [
    ...extraPorts.filter((p) => p.type === portType).map(({ id, name }) => ({ id, name })),
    ...(shipmentType === 'AIR' ? options.airPorts : options.seaPorts),
  ];

  /** "Not in your ports" under POL or POD, when the message named one the list lacks. */
  function portOffer(field: 'polId' | 'podId', value: string) {
    const offer = isEdit ? undefined : suggestedPorts?.find((p) => p.field === field);
    if (offer === undefined || value !== '') return null;
    const canAddPort = can('SETTING.SEA_AIR_PORT.CREATE');
    return (
      <div className="flex flex-col gap-2 rounded-manifest border border-signal/30 bg-signal/5 p-2 text-cell text-signal-ink sm:flex-row sm:items-center sm:justify-between">
        <span>
          Not in your ports: &ldquo;{offer.name}&rdquo;.
          {!canAddPort && ' Choose one, or ask someone who can add ports.'}
        </span>
        {canAddPort && (
          <Button
            type="button"
            variant="secondary"
            onClick={() => setPortToAdd(offer)}
            className="shrink-0 max-sm:w-full"
          >
            Add as new port
          </Button>
        )}
      </div>
    );
  }

  /**
   * Switching mode invalidates any port chosen from the other set, and the
   * volume grid changes shape with it.
   *
   * This is deliberately NOT an effect on shipmentType. As an effect it also
   * fires on mount, and React double-invokes effects in development, so a
   * first-render guard held by a ref survives the first pass and clears on the
   * second — which wiped the lane off every inquiry opened for edit. Clearing
   * is a consequence of the user changing the field, so it lives on the change.
   */
  function changeShipmentType(next: ShipmentType): void {
    if (next === shipmentType) return;
    setShipmentType(next);
    setPolId('');
    setPodId('');
    setVolumes({});
    // Air is neither FCL nor LCL, and a Sea inquiry has to be asked afresh.
    setLoadingType('');
  }

  /**
   * Switching FCL to LCL changes which columns exist, so what was typed into
   * the old ones has nowhere to go. Clearing is honest; carrying four container
   * counts silently into a single CBM column would not be.
   */
  function changeLoadingType(next: '' | LoadingType): void {
    if (next === loadingType) return;
    setLoadingType(next);
    setVolumes({});
  }

  useEffect(() => {
    let cancelled = false;
    // polId narrows the Inbound list to agents in the ORIGIN country, so the
    // fetch has to re-run when the port changes, not only the movement.
    // Cross Border lists the Cross Border agents of any country instead.
    const query = new URLSearchParams({ movement: movementType });
    if (polId !== '') query.set('polId', polId);
    void authorizedRequest<InquiryPartyOption[]>(
      `/api/tenant/sales/inquiry-parties?${query.toString()}`,
    )
      .then((rows) => {
        if (!cancelled) setPartyOptions(rows);
      })
      .catch(() => {
        if (!cancelled) setPartyOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [authorizedRequest, movementType, polId]);

  /**
   * Ask the price list whether this lane is already rated.
   *
   * Same rule the Price action uses, so the two screens cannot disagree, and
   * re-run whenever the lane or the shipment type changes — an air rate on the
   * same two ports is a different question from a sea one.
   */
  useEffect(() => {
    if (polId === '' || podId === '') {
      setLaneStatus(null);
      return;
    }
    let cancelled = false;
    void authorizedRequest<LaneCheckDto>(
      `/api/tenant/sales/lane-check?polId=${polId}&podId=${podId}&shipmentType=${shipmentType}`,
    )
      .then((result) => {
        if (!cancelled) setLaneStatus(result);
      })
      .catch(() => {
        if (!cancelled) setLaneStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authorizedRequest, polId, podId, shipmentType]);

  /** Contacts belonging to the parties currently ticked. */
  const contactOptions = useMemo(() => {
    const chosen = new Set(partyIds);
    return partyOptions
      .filter((party) => chosen.has(party.id))
      .flatMap((party) =>
        party.contacts.map((contact) => ({
          id: contact.id,
          name: `${contact.name} — ${party.name}`,
          email: contact.email,
        })),
      );
  }, [partyOptions, partyIds]);

  /**
   * Seed the email box from the ticked contacts, until someone edits it.
   *
   * The client asked for it to be editable, which means it can legitimately
   * disagree with the contacts beside it — so once they have typed, their text
   * wins and this stops interfering.
   */
  useEffect(() => {
    if (emailsTouched) return;
    const chosen = new Set(partyContactIds);
    setNotifyEmails(
      contactOptions
        .filter((c) => chosen.has(c.id) && c.email !== null && c.email !== '')
        .map((c) => c.email)
        .join(', '),
    );
  }, [contactOptions, partyContactIds, emailsTouched]);

  /**
   * Changing the movement changes who is offered — agents for carriers, or
   * Inbound's POL-country agents for the Cross Border ones — so the picks go
   * with it.
   */
  function changeMovementType(next: MovementType): void {
    if (next === movementType) return;
    setMovementType(next);
    setPartyIds([]);
    setPartyContactIds([]);
    if (!emailsTouched) setNotifyEmails('');
  }

  const customers = useMemo(
    () => [...extraCustomers, ...options.customers],
    [extraCustomers, options.customers],
  );

  /**
   * The grid's columns, exactly as the client's wireframe draws them: the four
   * container sizes for Sea FCL, a single LCL(CBM) column for Sea LCL, and
   * Air(kG) for air. Loading Type is what chooses between the first two — the
   * arrows on their sketch run from "( FCL , LCL )" to those two groups.
   */
  const volumeColumns = useMemo(() => {
    if (shipmentType === 'AIR') {
      return [{ key: 'air', label: 'Air (kG)', containerSizeId: null }];
    }
    if (loadingType === 'LCL' || loadingType === 'CONSOL_BOX') {
      /*
       * A consol box is measured in CBM, like LCL. The box is the forwarder's;
       * the customer's cargo is still cubic metres, so the column and the
       * stored volume_kind are LCL's. Loading type carries the commercial
       * difference on its own.
       */
      return [
        {
          key: 'lcl',
          label: loadingType === 'CONSOL_BOX' ? 'Consol Box (CBM)' : 'LCL (CBM)',
          containerSizeId: null,
        },
      ];
    }
    if (loadingType === 'FCL') {
      return options.containerSizes.map((type) => ({
        key: `fcl:${type.id}`,
        label: type.name,
        containerSizeId: type.id,
      }));
    }
    // Sea with no loading type chosen yet: nothing to fill in.
    return [];
  }, [options.containerSizes, shipmentType, loadingType]);

  function cell(key: string): VolumeCell {
    return volumes[key] ?? EMPTY_CELL;
  }

  function setCell(key: string, patch: Partial<VolumeCell>): void {
    setVolumes({ ...volumes, [key]: { ...cell(key), ...patch } });
  }

  const perContainer = shipmentType === 'SEA' && loadingType === 'FCL' ? ', per container' : '';

  function buildVolumes(): InquiryVolumeInput[] {
    const rows: InquiryVolumeInput[] = [];
    for (const column of volumeColumns) {
      const value = cell(column.key);
      const amount = value.amount.trim();
      const note = value.note.trim();
      const weight = value.weightKg.trim();
      const price = value.targetPrice.trim();
      const boxType = value.containerTypeId.trim();
      // A column with nothing in any of its boxes is not a row.
      if (amount === '' && note === '' && weight === '' && price === '' && boxType === '') continue;

      const shared = {
        containerSizeNote: note,
        targetPrice: price,
        containerTypeId: boxType,
      };
      if (column.key === 'air') {
        // Air measures the column in KG, so the amount IS the weight.
        rows.push({ volumeKind: 'AIR', weightKg: amount === '' ? weight : amount, ...shared });
      } else if (column.key === 'lcl') {
        rows.push({ volumeKind: 'LCL', cbm: amount, weightKg: weight, ...shared });
      } else {
        rows.push({
          volumeKind: 'FCL',
          containerSizeId: column.containerSizeId ?? '',
          quantity: amount,
          weightKg: weight,
          ...shared,
        });
      }
    }
    return rows;
  }

  function errorFor(field: string): string | undefined {
    return fieldErrors[field]?.[0];
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setFormError(null);
    setFieldErrors({});
    setSaving(true);

    try {
      const saved = await authorizedRequest<InquiryDto>(
        isEdit ? `/api/tenant/sales/inquiries/${inquiry.id}` : '/api/tenant/sales/inquiries',
        {
          method: isEdit ? 'PATCH' : 'POST',
          body: {
            inquiryDate,
            sourceId,
            shipmentType,
            customerId,
            movementType,
            partyIds,
            partyContactIds,
            notifyEmails,
            polId,
            podId,
            placeOfReceipt,
            // Blank rows are the operator part-way through choosing; they are
            // not an intention and are not sent.
            commodities: commodities.filter((c) => c.commodityItemId !== ''),
            goodsTypeId,
            weightKg,
            targetPrice,
            tosId,
            modeId,
            loadingType: loadingType === '' ? undefined : loadingType,
            currencyId,
            expectedShipmentDate,
            validTo,
            remarks,
            salesmanId,
            leadId,
            nominated,
            nomineeAgentId: nominated ? nomineeAgentId : '',
            volumes: buildVolumes(),
          },
        },
      );
      toast.success(isEdit ? `Inquiry ${saved.code} saved` : `Inquiry ${saved.code} raised`);
      onSaved(saved);
    } catch (error) {
      if (error instanceof ApiError) {
        setFormError(error.message);
        setFieldErrors(error.fields ?? {});
      } else {
        setFormError('Could not save the inquiry. Check your connection and try again.');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {loadError !== null && (
        <p
          role="alert"
          className="mb-3 rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {loadError}
        </p>
      )}

      <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-5">
        {formError !== null && (
          <p
            role="alert"
            className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
          >
            {formError}
          </p>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field id="inquiryDate" label="Inquiry date" required error={errorFor('inquiryDate')}>
            <Input
              id="inquiryDate"
              type="date"
              numeric
              value={inquiryDate}
              onChange={(e) => setInquiryDate(e.target.value)}
            />
          </Field>

          <Field id="sourceId" label="Source" required error={errorFor('sourceId')}>
            <Select id="sourceId" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              <option value="">Select a source</option>
              {options.sources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field id="shipmentType" label="Shipment type" required error={errorFor('shipmentType')}>
            <Select
              id="shipmentType"
              value={shipmentType}
              onChange={(e) => changeShipmentType(e.target.value as ShipmentType)}
            >
              {SHIPMENT_TYPES.map((value) => (
                <option key={value} value={value}>
                  {SHIPMENT_TYPE_LABEL[value]}
                </option>
              ))}
            </Select>
          </Field>

          <Field id="customerId" label="Customer" required error={errorFor('customerId')}>
            <div className="flex items-center gap-1">
              <Select
                id="customerId"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                <option value="">Select a customer</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.name}
                  </option>
                ))}
              </Select>
              {/* §5.4's "+ +" — gated by CRM.CUSTOMER.CREATE. */}
              {can('CRM.CUSTOMER.CREATE') && (
                <Button
                  type="button"
                  variant="secondary"
                  aria-label="Add a customer"
                  title="Add a customer without leaving this form"
                  onClick={() => {
                    setQuickAddInitial(null);
                    setQuickAddOpen(true);
                  }}
                  className="shrink-0 px-3"
                >
                  +
                </Button>
              )}
            </div>
            {!isEdit && suggestedCustomer != null && customerId === '' && (
              <div className="flex flex-col gap-2 rounded-manifest border border-signal/30 bg-signal/5 p-2 text-cell text-signal-ink sm:flex-row sm:items-center sm:justify-between">
                <span>
                  Not in your customers: &ldquo;{suggestedCustomer.name}&rdquo;.
                  {!can('CRM.CUSTOMER.CREATE') &&
                    ' Choose one, or ask someone who can add customers.'}
                </span>
                {can('CRM.CUSTOMER.CREATE') && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setQuickAddInitial(suggestedCustomer);
                      setQuickAddOpen(true);
                    }}
                    className="shrink-0 max-sm:w-full"
                  >
                    Add as new customer
                  </Button>
                )}
              </div>
            )}
          </Field>

          <Field
            id="movementType"
            label="Type of movement"
            required
            error={errorFor('movementType')}
          >
            <Select
              id="movementType"
              value={movementType}
              onChange={(e) => changeMovementType(e.target.value as MovementType)}
            >
              {MOVEMENT_TYPES.map((value) => (
                <option key={value} value={value}>
                  {MOVEMENT_TYPE_LABEL[value]}
                </option>
              ))}
            </Select>
          </Field>

          <Field id="salesmanId" label="Salesman" error={errorFor('salesmanId')}>
            <Select
              id="salesmanId"
              value={salesmanId}
              onChange={(e) => setSalesmanId(e.target.value)}
            >
              <option value="">Unassigned</option>
              {options.salesmen.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employee.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            id="leadId"
            label="Raised from lead"
            hint="Optional — links this inquiry to the conversation it came from."
            error={errorFor('leadId')}
          >
            <Select id="leadId" value={leadId} onChange={(e) => setLeadId(e.target.value)}>
              <option value="">Not from a lead</option>
              {leads.map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field id="polId" label="POL" required error={errorFor('polId')}>
            <Select id="polId" value={polId} onChange={(e) => setPolId(e.target.value)}>
              <option value="">Select a port</option>
              {ports.map((port) => (
                <option key={port.id} value={port.id}>
                  {port.name}
                </option>
              ))}
            </Select>
            {portOffer('polId', polId)}
          </Field>

          <Field id="podId" label="POD" required error={errorFor('podId')}>
            <Select id="podId" value={podId} onChange={(e) => setPodId(e.target.value)}>
              <option value="">Select a port</option>
              {ports.map((port) => (
                <option key={port.id} value={port.id}>
                  {port.name}
                </option>
              ))}
            </Select>
            {portOffer('podId', podId)}
          </Field>

          {/* The lane check drives everything below. */}
          {laneStatus !== null && (
            <div className="md:col-span-2">
              {laneStatus.status === 'MATCHED' ? (
                <p className="flex items-center gap-2 rounded-manifest border border-line bg-paper px-3 py-2 text-body text-verified">
                  <span aria-hidden className="size-1.5 rounded-full bg-verified" />
                  Matched — this lane already has a live buying rate.
                </p>
              ) : (
                <p className="rounded-manifest border border-line bg-paper px-3 py-2 text-body text-steel">
                  {laneStatus.status === 'EXPIRED'
                    ? `No live rate on this lane — the last one expired on ${laneStatus.latestValidTo}. Ask ${pricedByAgents(movementType) ? 'an agent' : 'a carrier'} to quote it.`
                    : `No rate on this lane yet. Ask ${pricedByAgents(movementType) ? 'an agent' : 'a carrier'} to quote it.`}
                </p>
              )}
            </div>
          )}

          {laneStatus !== null && laneStatus.status !== 'MATCHED' && (
            <>
          {/*
            Who to chase a rate from. Inbound and Cross Border offer agents,
            Outbound offers carriers — a customer is who the inquiry is FOR,
            never who you buy from. Shown only when the lane has no live rate:
            if one exists there is nothing to chase, and an expired one is no
            use for quoting.
          */}
          <Field
            id="partyIds"
            label={pricedByAgents(movementType) ? 'Agents' : 'Carriers'}
            error={errorFor('partyIds')}
            wide
          >
            <MultiSelect
              id="partyIds"
              options={partyOptions.map((p) => ({ id: p.id, name: p.name }))}
              value={partyIds}
              onChange={(next) => {
                setPartyIds(next);
                // A contact whose party has just been unticked cannot stay.
                const stillOffered = new Set(
                  partyOptions
                    .filter((p) => next.includes(p.id))
                    .flatMap((p) => p.contacts.map((c) => c.id)),
                );
                setPartyContactIds((ids) => ids.filter((id) => stillOffered.has(id)));
              }}
              placeholder={pricedByAgents(movementType) ? 'Choose agents' : 'Choose carriers'}
            />
          </Field>

          {partyIds.length > 0 && (
            <Field id="partyContactIds" label="Contacts" error={errorFor('partyContactIds')} wide>
              <MultiSelect
                id="partyContactIds"
                options={contactOptions.map((c) => ({ id: c.id, name: c.name }))}
                value={partyContactIds}
                onChange={setPartyContactIds}
                placeholder="Choose contacts"
              />
            </Field>
          )}

          {partyIds.length > 0 && (
            <Field
              id="notifyEmails"
              label="Emails"
              hint="Filled from the contacts above. Edit it if you need a one-off address."
              error={errorFor('notifyEmails')}
              wide
            >
              <Input
                id="notifyEmails"
                value={notifyEmails}
                onChange={(e) => {
                  setEmailsTouched(true);
                  setNotifyEmails(e.target.value);
                }}
              />
            </Field>
          )}
            </>
          )}

          <Field id="placeOfReceipt" label="Place of receipt" error={errorFor('placeOfReceipt')}>
            <Input
              id="placeOfReceipt"
              value={placeOfReceipt}
              onChange={(e) => setPlaceOfReceipt(e.target.value)}
            />
          </Field>

          <Field id="goodsTypeId" label="Goods type" error={errorFor('goodsTypeId')}>
            <Select
              id="goodsTypeId"
              value={goodsTypeId}
              onChange={(e) => setGoodsTypeId(e.target.value)}
            >
              <option value="">Select a goods type</option>
              {options.goodsTypes.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </Select>
          </Field>

          {/*
            Nominee agent (owner, 2026-12-23). A tick, then the agent, in the
            slot beside Goods type so nothing else on the form moves. Not a
            Field: its label is the tick box itself.
          */}
          <div className="flex flex-col gap-1.5">
            <label className="label-field flex cursor-pointer items-center gap-2 max-sm:min-h-9">
              <input
                type="checkbox"
                className="h-4 w-4 accent-harbour"
                checked={nominated}
                onChange={(e) => setNominated(e.target.checked)}
              />
              Nominee agent
            </label>
            {nominated ? (
              <Select
                id="nomineeAgentId"
                aria-label="Nominee agent"
                aria-describedby={errorFor('nomineeAgentId') === undefined ? undefined : 'nomineeAgentId-error'}
                value={nomineeAgentId}
                onChange={(e) => setNomineeAgentId(e.target.value)}
              >
                <option value="">Select an agent</option>
                {options.agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </Select>
            ) : (
              <p className="text-cell text-steel">Tick if an agent nominated this business.</p>
            )}
            {errorFor('nomineeAgentId') !== undefined ? (
              <p id="nomineeAgentId-error" role="alert" className="text-cell text-alert">
                {errorFor('nomineeAgentId')}
              </p>
            ) : (
              nominated && (
                <p className="text-cell text-steel">
                  This agent will see the shipment on their own login.
                </p>
              )
            )}
          </div>

          {/*
            Commodity and HS code, one pair per row.

            The client's form shows them side by side, and §3 made the commodity
            a multi-select — so the code has to travel with its own commodity
            rather than sitting alone on the header, where a second commodity
            would have nowhere to put one.
          */}
          <div className="md:col-span-3">
            <span className="label-field">Commodity</span>
            <div className="mt-1 flex flex-col gap-2">
              {(commodities.length === 0
                ? [{ commodityItemId: '', hsCode: '' }]
                : commodities
              ).map((row, index) => (
                <div key={index} className="flex flex-wrap items-start gap-2">
                  <Select
                    aria-label={`Commodity ${index + 1}`}
                    id={index === 0 ? 'commodityItemId' : undefined}
                    className="w-full sm:w-64"
                    value={row.commodityItemId}
                    onChange={(e) => {
                      const next = e.target.value;
                      const match = options.commodities.find((c) => c.id === next);
                      setCommodities((current) => {
                        const list = current.length === 0 ? [{ commodityItemId: '', hsCode: '' }] : [...current];
                        list[index] = {
                          commodityItemId: next,
                          // §5.4: the HS code prefills from the commodity and
                          // stays editable — a customer's own code can differ.
                          hsCode: match?.hsCode ?? list[index]?.hsCode ?? '',
                        };
                        return list;
                      });
                    }}
                  >
                    <option value="">Select a commodity</option>
                    {options.commodities.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                  <Input
                    aria-label={`HS code ${index + 1}`}
                    id={index === 0 ? 'hsCode' : undefined}
                    numeric
                    className="min-w-0 flex-1 sm:w-40 sm:flex-none"
                    placeholder="HS code"
                    value={row.hsCode}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCommodities((current) => {
                        const list = current.length === 0 ? [{ commodityItemId: '', hsCode: '' }] : [...current];
                        list[index] = { ...list[index]!, hsCode: next };
                        return list;
                      });
                    }}
                  />
                  {commodities.length > 1 && (
                    <Button
                      type="button"
                      variant="destructive"
                      size="inline"
                      aria-label={`Remove commodity ${index + 1}`}
                      className="max-sm:min-h-10 max-sm:min-w-10"
                      onClick={() =>
                        setCommodities((current) => current.filter((_, i) => i !== index))
                      }
                    >
                      ×
                    </Button>
                  )}
                </div>
              ))}
              <div>
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  onClick={() =>
                    setCommodities((current) => [...current, { commodityItemId: '', hsCode: '' }])
                  }
                >
                  Add commodity
                </Button>
              </div>
            </div>
          </div>

          {/* TOS is the Incoterm — which party carries cost and risk. */}
          <Field id="tosId" label="TOS" error={errorFor('tosId')}>
            <Select id="tosId" value={tosId} onChange={(e) => setTosId(e.target.value)}>
              <option value="">Select an Incoterm</option>
              {options.termsOfShipment.map((tos) => (
                <option key={tos.id} value={tos.id}>
                  {tos.name}
                </option>
              ))}
            </Select>
          </Field>

          {/* Mode is where the carrier takes the cargo and hands it back —
              CY/CY and its family. §6.5 wants both fields on the header, and
              until now the form offered only one. */}
          <Field id="modeId" label="Mode" error={errorFor('modeId')}>
            <Select id="modeId" value={modeId} onChange={(e) => setModeId(e.target.value)}>
              <option value="">Select a mode</option>
              {options.modes.map((mode) => (
                <option key={mode.id} value={mode.id}>
                  {mode.name}
                </option>
              ))}
            </Select>
          </Field>


          {/* Sea only: an air shipment is neither FCL nor LCL. */}
          {shipmentType === 'SEA' && (
            <Field id="loadingType" label="Loading type" error={errorFor('loadingType')}>
              <Select
                id="loadingType"
                value={loadingType}
                onChange={(e) => changeLoadingType(e.target.value as '' | LoadingType)}
              >
                <option value="">Select a loading type</option>
                {LOADING_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {LOADING_TYPE_LABEL[type]}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>

        {/* The client's Required-container grid. */}
        <div className="border-t border-line pt-4">
          <h3 className="text-section text-hull">Required container</h3>
          <p className="mt-0.5 text-cell text-steel">
            {shipmentType === 'AIR'
              ? 'Chargeable weight, and what you are aiming to quote.'
              : loadingType === ''
                ? 'Choose a loading type above and the sizes will appear here.'
                : loadingType === 'FCL'
                  ? 'Fill in only the sizes this inquiry needs. Weight and target price are for one container.'
                  : 'One consolidated column, measured in CBM.'}
          </p>

          {volumeColumns.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[32rem] border-collapse text-cell">
                <thead>
                  <tr>
                    <th className="w-40 whitespace-nowrap border border-line bg-module-soft px-2 py-1.5 text-left text-label text-steel">
                      Required container
                    </th>
                    {volumeColumns.map((column) => (
                      <th
                        key={column.key}
                        className="whitespace-nowrap border border-line bg-module-soft px-2 py-1.5 text-center font-mono text-label text-hull"
                      >
                        {column.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      { field: 'amount', label: shipmentType === 'AIR' ? 'Weight (kG)' : loadingType === 'LCL' ? 'Volume (CBM)' : 'Quantity', numeric: true },
                      /*
                        No "Container size" row — removed at the client's
                        request, 2026-09-06.
                        
                        It never earned its place. On FCL the column heading is
                        already the size, so the row asked the same question
                        twice and let the two disagree. On LCL and Consol Box
                        the cargo is measured in CBM and the box is the
                        forwarder's, not the customer's. Container type below
                        still records the equipment where that applies.
                      */
                      { field: 'containerTypeId', label: 'Container type', numeric: false },
                      // FCL: for ONE container, not for all of the size (owner, 2026-12-03).
                      { field: 'weightKg', label: `Weight in Kg${perContainer}`, numeric: true },
                      { field: 'targetPrice', label: `Target price ($)${perContainer}`, numeric: true },
                    ] as const
                  )
                    // Air measures its single column in KG already, so a second
                    // weight row would be the same number asked for twice.
                    .filter((row) => !(shipmentType === 'AIR' && row.field === 'weightKg'))
                    // Only a container has a container type. An LCL consignment
                    // and an air shipment do not travel in one.
                    .filter(
                      (row) =>
                        row.field !== 'containerTypeId' ||
                        (shipmentType === 'SEA' && loadingType === 'FCL'),
                    )
                    .map((row) => (
                      <tr key={row.field}>
                        <th className="border border-line px-2 py-1 text-left text-cell font-normal text-steel">
                          {row.label}
                        </th>
                        {volumeColumns.map((column) => (
                          <td key={column.key} className="border border-line p-0">
                            {row.field === 'containerTypeId' ? (
                              <Select
                                id={`vol-${column.key}-${row.field}`}
                                aria-label={`${column.label} ${row.label}`}
                                className="border-0 text-center"
                                value={cell(column.key).containerTypeId}
                                onChange={(e) =>
                                  setCell(column.key, { containerTypeId: e.target.value })
                                }
                              >
                                <option value="">—</option>
                                {options.containerTypes.map((type) => (
                                  <option key={type.id} value={type.id}>
                                    {type.name}
                                  </option>
                                ))}
                              </Select>
                            ) : (
                              <Input
                                id={`vol-${column.key}-${row.field}`}
                                aria-label={`${column.label} ${row.label}`}
                                numeric={row.numeric}
                                inputMode={row.numeric ? 'decimal' : 'text'}
                                className="border-0 text-center"
                                value={cell(column.key)[row.field]}
                                onChange={(e) =>
                                  setCell(column.key, { [row.field]: e.target.value })
                                }
                              />
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 border-t border-line pt-4 md:grid-cols-3">
          {/*
            §6.1 places these between the container grid and the dates, and the
            grid carries its own per-row pair. Both are real: the grid says what
            each size weighs and should fetch, these say what the shipment
            weighs and what the customer wants to pay for the whole thing.
          */}
          <Field
            id="weightKg"
            label="Weight in Kg"
            hint="The whole shipment. Per-size weights go in the grid above."
            error={errorFor('weightKg')}
          >
            <Input
              id="weightKg"
              numeric
              inputMode="decimal"
              value={weightKg}
              onChange={(e) => setWeightKg(e.target.value)}
            />
          </Field>

          <Field id="targetPrice" label="Target price ($)" error={errorFor('targetPrice')}>
            <Input
              id="targetPrice"
              numeric
              inputMode="decimal"
              value={targetPrice}
              onChange={(e) => setTargetPrice(e.target.value)}
            />
          </Field>

          <Field id="currencyId" label="Currency" error={errorFor('currencyId')}>
            <Select
              id="currencyId"
              value={currencyId}
              onChange={(e) => setCurrencyId(e.target.value)}
            >
              <option value="">Select a currency</option>
              {options.currencies.map((currency) => (
                <option key={currency.id} value={currency.id}>
                  {currency.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            id="expectedShipmentDate"
            label="Expected shipment date"
            error={errorFor('expectedShipmentDate')}
          >
            <Input
              id="expectedShipmentDate"
              type="date"
              numeric
              value={expectedShipmentDate}
              onChange={(e) => setExpectedShipmentDate(e.target.value)}
            />
          </Field>

          <Field id="validTo" label="Inquiry valid upto" error={errorFor('validTo')}>
            <Input
              id="validTo"
              type="date"
              numeric
              min={inquiryDate}
              value={validTo}
              onChange={(e) => setValidTo(e.target.value)}
            />
          </Field>

          <Field id="remarks" label="Remarks" error={errorFor('remarks')} wide>
            <Input id="remarks" value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </Field>
        </div>

        <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-end">
          <Button type="button" variant="secondary" onClick={onCancel} className="max-sm:w-full">
            Cancel
          </Button>
          <Button type="submit" disabled={isSaving} className="max-sm:w-full">
            {isSaving
              ? isEdit
                ? 'Saving…'
                : 'Raising…'
              : isEdit
                ? 'Save changes'
                : 'Raise inquiry'}
          </Button>
        </div>
      </form>

      <CustomerQuickAdd
        open={isQuickAddOpen}
        onOpenChange={setQuickAddOpen}
        initial={quickAddInitial}
        onCreated={(customer: CustomerDto) => {
          setExtraCustomers((prev) => [{ id: customer.id, name: customer.name }, ...prev]);
          setCustomerId(customer.id);
          onCustomerCreated?.(customer);
        }}
      />

      <PortQuickAdd
        open={portToAdd !== null}
        onOpenChange={(next) => {
          if (!next) setPortToAdd(null);
        }}
        initial={portToAdd}
        onCreated={(port: PortDto) => {
          const field = portToAdd?.field;
          if (field === undefined) return;
          const label = port.type === 'AIRPORT' ? airportLabel(port) : portLabel(port);
          setExtraPorts((prev) => [{ id: port.id, name: label, type: port.type }, ...prev]);
          // Chosen straight away when it fits this inquiry's mode; an airport
          // added to a sea inquiry is kept for when the mode is switched.
          if (port.type === portType) {
            if (field === 'polId') setPolId(port.id);
            else setPodId(port.id);
          }
          onPortCreated?.(field, port);
        }}
      />
    </>
  );
}
