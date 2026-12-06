import {
  INQUIRY_READ_MAX_ROUTES,
  type InquiryReadDraftDto,
  type InquiryReadNewCustomerDto,
  type InquiryReadNewPortDto,
  type InquiryReadNoteDto,
  type InquiryReadPrefillDto,
  type InquiryReadResultDto,
  type InquiryReadVolumeDto,
  isoCurrency,
  type MovementType,
  type PortType,
  type ShipmentType,
} from '@ff/shared';
import { z } from 'zod';

import type { AiConfig } from '../../config/env';
import type { ReadAttachments } from './attachments';
import { excludeInactive, inactiveMasters } from '../master-visibility';
import type { TenantDb } from '../tenant-client';
import { tenantDayOf } from '../tenant-day';
import {
  checkShipmentDate,
  type ContainerSizeRow,
  countryNameOf,
  type Match,
  matchBoxSize,
  matchCommodity,
  matchContainerType,
  matchCustomer,
  matchPort,
  movementFromPorts,
  type NamedRow,
  normalizeName,
  type PortRow,
  specialKind,
} from './inquiry-match';
import { chatJson, type ChatJsonRequest } from './openrouter';
import {
  amountText,
  buildUserMessage,
  clip,
  DATA_RULES,
  grouped,
  jsonSchemaOf,
  parseJsonLoose,
  said,
} from './prompt';

/**
 * Sales → Live Inquiry, "Fill from message": reading a pasted customer message.
 *
 * Three steps, and only the middle one is AI:
 *
 *   1. `loadReaderCandidates` reads the workspace's customers, ports and
 *      commodities inside a short tenant-scoped transaction, then lets go of it.
 *   2. The model reads the message and returns the words it found.
 *   3. `buildInquiryDrafts` decides — in code, against step 1's rows only —
 *      which row each word means (inquiry-match.ts).
 *
 * The model therefore never sees an id, a customer list or another company's
 * data, and nothing it says can name a row. Its output is a set of suggestions
 * for the form; the form is not saved from here, and saving emails rate
 * requests, so the screen makes a person look first.
 *
 * One inquiry is one route. A message asking for several — one origin to two
 * destinations is the usual shape — comes back as one draft per route, and the
 * screen opens them one after another.
 *
 * A message may come with files, or be nothing but one. They are opened by
 * attachments.ts before this; here they are more of the same message, and the
 * same rules hold for a sentence inside a photograph as for a pasted one.
 *
 * The database is not held open while the model thinks: the AI call can take
 * most of a minute, and a transaction that long would sit on a pooled
 * connection for nothing.
 */

// ----------------------------------------------------------- what is asked for

/** Whether a figure is for one container or for all of that size; null when the message does not say. */
const isForSchema = z.enum(['ONE_CONTAINER', 'ALL_CONTAINERS']).nullable();

const routeSchema = z.object({
  origin: z.string().nullable(),
  /** For a new-port suggestion only; never used to match anything. */
  originCountry: z.string().nullable(),
  destination: z.string().nullable(),
  destinationCountry: z.string().nullable(),
  loadingType: z.enum(['FCL', 'LCL']).nullable(),
  /**
   * FCL: one entry per container size. Plain numbers, not integers in the
   * schema: some providers' strict mode refuses integer bounds, and a count is
   * checked in code anyway.
   */
  containers: z.array(
    z.object({
      size: z.string(),
      quantity: z.number().nullable(),
      containerType: z.string().nullable(),
      weightKg: z.number().nullable(),
      weightIsFor: isForSchema,
      targetPriceUsd: z.number().nullable(),
      targetPriceIsFor: isForSchema,
    }),
  ),
  /** LCL: total cubic metres. */
  cbm: z.number().nullable(),
  /** LCL or air: total weight in kg. */
  weightKg: z.number().nullable(),
  expectedShipmentDate: z.string().nullable(),
  /** Only what belongs to this route: containers, weight, free time, carrier wishes. */
  remarks: z.string().nullable(),
});

export const extractionSchema = z.object({
  customerName: z.string().nullable(),
  /** For the new-customer suggestion only; never used to match anything. */
  customerCountry: z.string().nullable(),
  shipmentType: z.enum(['SEA', 'AIR']).nullable(),
  /** Only what the message says about export or import; the ports decide first. */
  movementHint: z.enum(['INBOUND', 'OUTBOUND']).nullable(),
  commodities: z.array(z.string()),
  /** What applies to every route: the quote deadline, the contact, general needs. */
  commonRemarks: z.string().nullable(),
  routes: z.array(routeSchema),
});
export type Extraction = z.infer<typeof extractionSchema>;
export type ExtractedRoute = z.infer<typeof routeSchema>;

export const EXTRACTION_JSON_SCHEMA = jsonSchemaOf(extractionSchema);

export function buildSystemPrompt(today: string): string {
  return [
    "You read a customer's message to a freight forwarder and copy its facts into a form. You never reply to the customer.",
    '',
    'Rules:',
    DATA_RULES,
    '- Below, "the message" means the message and its attachments together. They are ONE request: list each route once, however many times it appears. Where they disagree on a value, use the one in <message> and say so in remarks.',
    '- Use only what the message states. When a value is not stated, use null (or an empty list). Never guess.',
    "- customerName: the company that wants the goods moved, usually found in the signature, letterhead or email domain, written exactly as it appears. Not a person's name, and not the forwarder being asked. When a document such as an invoice or packing list names a seller and a buyer and nothing shows which of them is asking, use null and name both in commonRemarks.",
    '- customerCountry: the country of that company\'s own address, as an English country name (for example "Bangladesh"). null if no address is given.',
    '- shipmentType: SEA for containers, FCL, LCL, vessels, sea freight or cargo given in CBM. AIR for air freight, airway bills, flights or chargeable weight. null if unclear.',
    '- movementHint: OUTBOUND if the message says the goods are being exported, INBOUND if imported, otherwise null.',
    '- commodities: only goods the message itself names as the cargo, each short (for example "ready-made garments"). Never work them out from the company\'s name, its trade or the handling asked for (fumigation, reefer). An empty list if the cargo is not named.',
    '- routes: one entry for every route the customer wants priced. A route is ONE origin to ONE destination. When one origin goes to several destinations, or several origins go to one destination, list every pair as its own route and repeat the shared place in each. For each route:',
    '  - origin and destination: the city, port or airport exactly as written (for example "Chittagong", "Santos", "DAC"), without the country unless it is part of the name. null if absent.',
    '  - originCountry and destinationCountry: the country the message names with that place, as an English country name (for example "Costa Rica"). null if the message names none; never work it out yourself.',
    '  - loadingType: FCL for whole containers (20GP, 40HC and so on), LCL for part loads (CBM, cartons, no container). null for air or when unclear.',
    '  - containers: for FCL, one entry per container size asked for, otherwise an empty list; a size named again for its weight or price ("12,500 kg per 20ft") is that same entry, not another. size: as the message writes it, with its unit and kind but without the count or the word container ("20ft", "40HC", "40ft HC", "20GP", "45 high cube"). quantity: how many of that size, or null. containerType: only if the message names it ("reefer", "open top", "flat rack", "dry"), otherwise null. weightKg: the gross weight in kg exactly as stated for that size; never divide or multiply it. weightIsFor: ONE_CONTAINER when the message says it is for one ("each", "per container", "/40HC"), ALL_CONTAINERS when it says it is the total ("total", "in all", "for both"), null when it does not say. targetPriceUsd and targetPriceIsFor: the same for a target price in US dollars; null for any other currency. A weight or price given once for several different sizes together is null here and belongs in remarks.',
    '  - cbm and weightKg: for LCL, the total volume in CBM and total gross weight in kg; for air, cbm null and weightKg the chargeable weight if stated, otherwise the gross weight. null when not stated, and null for FCL.',
    `  - expectedShipmentDate: YYYY-MM-DD, for when the goods are ready, handed over or should ship. Today is ${today}. Dates written in numbers are usually day first (04-12-2026 is 4 December 2026). A date with no year means its next occurrence. A vague time such as "next month" or "ASAP" is null, and belongs in remarks.`,
    '  - remarks: only what belongs to this route, as short plain sentences: container sizes and counts, CBM, gross weight, number of cartons, free time, depot, carrier wishes, special handling (dangerous goods, reefer, fumigation), target price and currency. null if there is nothing.',
    '- commonRemarks: what applies to every route, as short plain sentences with no greeting: the deadline for the quotation, the contact person and phone number, incoterm, anything general. null if there is nothing.',
    '',
    'Answer with the JSON object only.',
  ].join('\n');
}

function parseExtraction(content: string): Extraction {
  return extractionSchema.parse(parseJsonLoose(content));
}

// ------------------------------------------------ what this workspace can match

export interface ReaderPort extends PortRow {
  type: 'SEAPORT' | 'AIRPORT';
}

export interface ReaderCandidates {
  /** The workspace's own country, to tell export from import. */
  homeCountry: string | null;
  /** Today in the workspace's zone, YYYY-MM-DD. */
  today: string;
  customers: NamedRow[];
  ports: ReaderPort[];
  commodities: NamedRow[];
  /** The Required container grid's columns. */
  containerSizes: ContainerSizeRow[];
  /** Dry, Reefer, Flat Rack, Open Top. */
  containerTypes: NamedRow[];
  /** The currency a target price is read in, as the form's Currency holds it. */
  usdCurrencyId: string | null;
}

/**
 * Reads the rows a name can be matched against, from the workspace in `db`.
 *
 * Inactive customers are left out like the form's own lists leave them out, and
 * so are ports the workspace has switched off (§7A rule 7): the reader must not
 * suggest a row the person could not pick by hand.
 */
export async function loadReaderCandidates(
  db: TenantDb,
  tenantId: bigint,
): Promise<ReaderCandidates> {
  const inactive = await inactiveMasters(db);
  const [customers, ports, commodities, containerSizes, containerTypes, currencies, tenant, dayOf] = await Promise.all([
    db.customer.findMany({
      where: { deletedAt: null, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    db.port.findMany({
      where: { ...excludeInactive(inactive, 'port'), deletedAt: null, isActive: true },
      select: { id: true, name: true, portCode: true, country: true, type: true },
      orderBy: { name: 'asc' },
    }),
    db.commodityItem.findMany({
      where: { deletedAt: null, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    db.containerSize.findMany({
      where: { ...excludeInactive(inactive, 'container_size'), deletedAt: null, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { sortOrder: 'asc' },
    }),
    db.containerType.findMany({
      where: { ...excludeInactive(inactive, 'container_type'), deletedAt: null, isActive: true },
      select: { id: true, name: true },
      orderBy: { sortOrder: 'asc' },
    }),
    db.currency.findMany({
      where: { ...excludeInactive(inactive, 'currency'), deletedAt: null, isActive: true },
      select: { id: true, currency: true },
      orderBy: { currency: 'asc' },
    }),
    db.tenant.findFirst({ where: { id: tenantId }, select: { country: true } }),
    tenantDayOf(db, tenantId),
  ]);

  return {
    homeCountry: tenant?.country ?? null,
    today: dayOf(new Date()),
    customers: customers.map((c) => ({ id: c.id.toString(), name: c.name })),
    ports: ports.map((p) => ({
      id: p.id.toString(),
      name: p.name,
      portCode: p.portCode,
      country: p.country,
      type: p.type,
    })),
    commodities: commodities.map((c) => ({ id: c.id.toString(), name: c.name })),
    containerSizes: containerSizes.map((c) => ({ id: c.id.toString(), code: c.code, name: c.name })),
    containerTypes: containerTypes.map((c) => ({ id: c.id.toString(), name: c.name })),
    usdCurrencyId:
      currencies.find((c) => isoCurrency(c.currency).toUpperCase() === 'USD')?.id.toString() ?? null,
  };
}

// ---------------------------------------------------- from words to form values

/** The most commodities one message can add; more is a catalogue, not an inquiry. */
const MAX_COMMODITIES = 10;

const REMARKS_MAX = 2000;

/** The customer table's own limit on a name. */
const CUSTOMER_NAME_MAX = 200;

/** The sentence for a name that did not resolve, or null when it resolved. */
function problemWith(match: Match, label: string, text: string, none: string): string | null {
  if (match.kind === 'match') return null;
  if (match.kind === 'ambiguous') {
    return `Several ${label} match "${clip(text)}" (${match.names.join(', ')}). Choose the right one.`;
  }
  return none;
}

/** More sizes than a grid has columns is not a request to fill one. */
const MAX_CONTAINER_ROWS = 10;

/** A container count the grid accepts: a whole number from 1 to 999,999. */
function countText(value: number | null): string | null {
  if (value === null || !Number.isInteger(value) || value < 1 || value > 999_999) return null;
  return String(value);
}

type ExtractedBox = ExtractedRoute['containers'][number];
type IsFor = ExtractedBox['weightIsFor'];

/**
 * The container type a box is asked in: as the message names it, or as its
 * size does ("20RF" is a reefer, "40' open top" an open top) — so a reefer
 * written only into the size is not set to Dry in the grid.
 */
function typeSaid(box: ExtractedBox): string | null {
  return said(box.containerType) ?? specialKind(box.size);
}

/** "2 x 20STD, reefer, 18,000 kg each, target USD 2,400 each" — what was asked for, in words. */
function boxInWords(box: ExtractedBox, size: string): string {
  const scope = (isFor: IsFor) =>
    isFor === 'ONE_CONTAINER' ? ' each' : isFor === 'ALL_CONTAINERS' ? ' in total' : '';
  return [
    `${box.quantity === null ? '' : `${box.quantity} x `}${size}`,
    said(box.containerType),
    box.weightKg === null ? null : `${grouped(box.weightKg)} kg${scope(box.weightIsFor)}`,
    box.targetPriceUsd === null
      ? null
      : `target USD ${grouped(box.targetPriceUsd)}${scope(box.targetPriceIsFor)}`,
  ]
    .filter((part) => part !== null)
    .join(', ');
}

/** Whether `remarks` already gives `box`: its size, type and every figure, however it punctuates them. */
function alreadyIn(remarks: string, box: ExtractedBox): boolean {
  const flat = remarks.replace(/(\d)[,\s](?=\d{3}\b)/g, '$1');
  const figures = [box.weightKg, box.targetPriceUsd].filter((n) => n !== null);
  const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    squash(remarks).includes(squash(box.size)) &&
    squash(remarks).includes(squash(box.containerType ?? '')) &&
    figures.every((n) => new RegExp(`(?<![\\d.])${String(n).replace('.', '\\.')}(?:\\.0+)?(?![\\d]|\\.\\d)`).test(flat))
  );
}

/**
 * The heaviest a loaded container may be (ISO 668), so more than this cannot be
 * the weight of one.
 */
const HEAVIEST_CONTAINER_KG = 36_000;

/** One of the two figures a column holds, and how to read it off a box. */
interface ColumnFigure {
  label: 'weight' | 'target price';
  places: number;
  words: (value: number) => string;
  of: (box: ExtractedBox) => { value: number | null; isFor: IsFor };
}

const WEIGHT: ColumnFigure = {
  label: 'weight',
  places: 3,
  words: (value) => `${grouped(value)} kg`,
  of: (box) => ({
    value: box.weightKg,
    isFor:
      box.weightIsFor ??
      (box.weightKg !== null && box.weightKg > HEAVIEST_CONTAINER_KG ? 'ALL_CONTAINERS' : null),
  }),
};

const TARGET_PRICE: ColumnFigure = {
  label: 'target price',
  places: 4,
  words: (value) => `USD ${grouped(value)}`,
  of: (box) => ({ value: box.targetPriceUsd, isFor: box.targetPriceIsFor }),
};

/**
 * What a column's weight or target price should say, PER CONTAINER (owner,
 * 2026-12-03), from the boxes that make up the column.
 *
 *   for one container → as it is;
 *   for all of them   → divided by their count, and the note says so;
 *   not said          → taken as per container, and the note asks to check.
 *
 * The grid has one figure per size, so boxes of one size that do not agree
 * leave it blank. `keep` says the sender's own wording belongs in Remarks.
 */
function perContainer(
  figure: ColumnFigure,
  boxes: ExtractedBox[],
  size: string,
): { text: string | null; note: string | null; keep: boolean } {
  let divided: { total: number; count: number } | null = null;
  let unsaid: number | null = null;
  let uncounted = false;

  const texts = boxes.map((box) => {
    const { value, isFor } = figure.of(box);
    if (value === null || amountText(value, figure.places) === null) return null;
    const count = countText(box.quantity) === null ? null : box.quantity;
    if (isFor === 'ALL_CONTAINERS' && count !== 1) {
      if (count === null) {
        uncounted = true;
        return null;
      }
      divided = { total: value, count };
      return amountText(value / count, figure.places);
    }
    if (isFor === null && count !== 1) unsaid = value;
    return amountText(value, figure.places);
  });

  if (uncounted) {
    return {
      text: null,
      note: `The ${size} ${figure.label} is for all the containers and the message does not say how many, so it is only in Remarks.`,
      keep: true,
    };
  }
  const text = texts[0] ?? null;
  if (texts.some((other) => other !== text)) {
    return {
      text: null,
      note: `The message does not give every ${size} the same ${figure.label}. The grid takes one per size, so it is only in Remarks.`,
      keep: true,
    };
  }
  if (text === null) return { text: null, note: null, keep: false };
  return { text, ...noteFor(figure, size, Number(text), divided, unsaid) };
}

function noteFor(
  figure: ColumnFigure,
  size: string,
  each: number,
  divided: { total: number; count: number } | null,
  unsaid: number | null,
): { note: string | null; keep: boolean } {
  if (divided !== null) {
    return {
      note: `The message gives ${figure.words(divided.total)} for ${divided.count} × ${size}, so the grid has ${figure.words(each)} per container. Change it if they are not all the same.`,
      keep: true,
    };
  }
  if (unsaid !== null) {
    return {
      note: `The message does not say if ${figure.words(unsaid)} is for one ${size} or for all of them. The grid has it per container: check it.`,
      keep: true,
    };
  }
  return { note: null, keep: false };
}

/**
 * "01x20ft Container … 12,500 KGS per 20ft Cont." can come back as two entries
 * of one size: one with the count, one with only the weight. An entry with no
 * count beside exactly one that has a count is that box said again, so its
 * figures go onto it — unless the two disagree, which is two boxes after all.
 */
function sameBoxSaidTwice(boxes: ExtractedBox[]): ExtractedBox[] {
  const counted = boxes.filter((box) => box.quantity !== null);
  if (counted.length !== 1 || boxes.length === 1) return boxes;
  const one = { ...counted[0]! };
  for (const again of boxes.filter((box) => box.quantity === null)) {
    const type = said(again.containerType);
    if (type !== null) {
      const mine = said(one.containerType);
      if (mine !== null && normalizeName(mine) !== normalizeName(type)) return boxes;
      one.containerType = type;
    }
    if (again.weightKg !== null) {
      if (one.weightKg !== null && one.weightKg !== again.weightKg) return boxes;
      one.weightIsFor = one.weightKg === null ? again.weightIsFor : (one.weightIsFor ?? again.weightIsFor);
      one.weightKg = again.weightKg;
    }
    if (again.targetPriceUsd !== null) {
      if (one.targetPriceUsd !== null && one.targetPriceUsd !== again.targetPriceUsd) return boxes;
      one.targetPriceIsFor =
        one.targetPriceUsd === null ? again.targetPriceIsFor : (one.targetPriceIsFor ?? again.targetPriceIsFor);
      one.targetPriceUsd = again.targetPriceUsd;
    }
  }
  return [one];
}

/**
 * The Required container grid for one route: FCL sizes with their counts, or
 * the LCL CBM and weight, or the air weight — as the form's grid takes them.
 * An FCL column's weight and target price are for one container (§14).
 *
 * Whatever does not reach the grid as the sender put it is added to `leftOver`,
 * which the caller writes into Remarks. The model is asked to put these things
 * there as well, but it does not always, and the note on screen says they are.
 */
function volumesFor(
  route: ExtractedRoute,
  shipmentType: ShipmentType | null,
  loadingType: 'FCL' | 'LCL' | null,
  candidates: ReaderCandidates,
  notes: InquiryReadNoteDto[],
  leftOver: Set<ExtractedBox>,
): InquiryReadVolumeDto[] {
  if (shipmentType === 'AIR') {
    const weight = amountText(route.weightKg, 3);
    return weight === null ? [] : [{ volumeKind: 'AIR', weightKg: weight }];
  }
  if (shipmentType !== 'SEA') return [];
  if (loadingType === 'LCL') {
    const cbm = amountText(route.cbm, 3);
    const weight = amountText(route.weightKg, 3);
    if (cbm === null && weight === null) return [];
    return [
      {
        volumeKind: 'LCL',
        ...(cbm === null ? {} : { cbm }),
        ...(weight === null ? {} : { weightKg: weight }),
      },
    ];
  }
  if (loadingType !== 'FCL') return [];

  // One note for one thing: a size the model lists twice is not two problems.
  const note = (text: string) => {
    if (!notes.some((n) => n.field === 'volumes' && n.text === text)) notes.push({ field: 'volumes', text });
  };

  // The same size listed twice is one column of the grid.
  const columns = new Map<string, ExtractedBox[]>();
  for (const box of route.containers.slice(0, MAX_CONTAINER_ROWS)) {
    const sizeText = said(box.size);
    if (sizeText === null) continue;
    const size = matchBoxSize(sizeText, typeSaid(box), candidates.containerSizes);
    if (size.kind !== 'match') {
      leftOver.add(box);
      note(
        size.kind === 'ambiguous'
          ? `Container size "${clip(sizeText, 40)}" could be ${size.names.join(' or ')}. Choose it in the Required container grid.`
          : `Container size "${clip(sizeText, 40)}" is not one of your container sizes, so it is only in Remarks.`,
      );
      continue;
    }
    columns.set(size.id, [...(columns.get(size.id) ?? []), box]);
  }

  /*
   * A container whose type the message does not name is a Dry one (owner,
   * 2026-12-02): "1x40HC" with nothing else said is how a dry box is asked
   * for. Said in a note all the same, so a reefer cargo the customer forgot to
   * mention is caught by the person rather than priced as dry. A workspace with
   * no Dry type falls back to asking.
   */
  const dry = matchContainerType('dry', candidates.containerTypes);
  const dryId = dry.kind === 'match' ? dry.id : null;
  const codeOf = new Map(candidates.containerSizes.map((s) => [s.id, s.code]));
  let typeUnsaid = false;

  const rows = [...columns].map(([sizeId, listed]): InquiryReadVolumeDto => {
    const boxes = sameBoxSaidTwice(listed);
    const size = codeOf.get(sizeId) ?? 'container';
    const row: InquiryReadVolumeDto = { volumeKind: 'FCL', containerSizeId: sizeId };

    const quantity = boxes.reduce((sum, box) => sum + Number(countText(box.quantity) ?? 0), 0);
    if (quantity > 0) row.quantity = String(quantity);

    const types = boxes.map((box) => {
      const text = typeSaid(box);
      if (text === null) return { id: dryId, unknown: null, unsaid: true };
      const type = matchContainerType(text, candidates.containerTypes);
      return type.kind === 'match'
        ? { id: type.id, unknown: null, unsaid: false }
        : { id: null, unknown: text, unsaid: false };
    });
    const first = types[0]!;
    if (types.some((type) => type.id !== first.id)) {
      // "1 reefer and 1 dry" must not come out as two reefers.
      for (const box of boxes) leftOver.add(box);
      note(
        `The message asks for ${size} in more than one container type. The grid takes one per size, so choose it there; what was asked for is in Remarks.`,
      );
    } else {
      if (first.id !== null) row.containerTypeId = first.id;
      if (types.some((type) => type.unsaid)) typeUnsaid = true;
      for (const text of new Set(types.flatMap((type) => type.unknown ?? []))) {
        note(`Container type "${clip(text, 40)}" is not in your list. Choose it in the Required container grid.`);
      }
    }

    for (const figure of [WEIGHT, TARGET_PRICE]) {
      const settled = perContainer(figure, boxes, size);
      if (settled.text !== null) row[figure === WEIGHT ? 'weightKg' : 'targetPrice'] = settled.text;
      if (settled.note !== null) note(settled.note);
      if (settled.keep) for (const box of boxes) leftOver.add(box);
    }
    return row;
  });

  if (typeUnsaid) {
    note(
      dryId !== null
        ? 'Container type set to Dry: the message does not name one. Change it if the cargo needs another box.'
        : 'The message does not say the container type (Dry, Reefer…). Choose it in the Required container grid.',
    );
  }
  return rows;
}

/** The port table's own limit on a name. */
const PORT_NAME_MAX = 200;

/**
 * A place as a port list would hold it: "CHATTOGRAM (CHITTAGONG), Bangladesh"
 * → "Chattogram". The part before a bracket or comma is the place; a name the
 * sender typed in capitals is given ordinary capitals. The person still sees
 * and can change it before the port is added.
 */
export function tidyPlaceName(text: string): string {
  const before = (text.split(/[,(]/)[0] ?? '').replace(/\s+/g, ' ').trim();
  // "(Moin)" has nothing before its bracket; keep the whole of it then.
  const place = before !== '' ? before : text.replace(/\s+/g, ' ').trim();
  const shouted = /\p{Lu}/u.test(place) && place === place.toUpperCase();
  const tidy = shouted
    ? place.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_m, gap: string, letter: string) => gap + letter.toUpperCase())
    : place;
  return tidy.slice(0, PORT_NAME_MAX);
}

const NO_ROUTE: ExtractedRoute = {
  origin: null,
  originCountry: null,
  destination: null,
  destinationCountry: null,
  loadingType: null,
  containers: [],
  cbm: null,
  weightKg: null,
  expectedShipmentDate: null,
  remarks: null,
};

/** What every route of one message shares. */
interface Shared {
  candidates: ReaderCandidates;
  shipmentType: ShipmentType | null;
  movementHint: 'INBOUND' | 'OUTBOUND' | null;
  customerId: string | null;
  commodityIds: string[];
  commonRemarks: string | null;
  /** Goods that matched no commodity, carried in every route's Remarks. */
  keptInRemarks: string[];
}

function buildDraft(route: ExtractedRoute, shared: Shared): InquiryReadDraftDto {
  const { candidates } = shared;
  const prefill: InquiryReadPrefillDto = {};
  const notMatched: InquiryReadNoteDto[] = [];
  const newPorts: InquiryReadNewPortDto[] = [];

  const portsFor = (type: ShipmentType | null): ReaderPort[] =>
    type === 'SEA'
      ? candidates.ports.filter((p) => p.type === 'SEAPORT')
      : type === 'AIR'
        ? candidates.ports.filter((p) => p.type === 'AIRPORT')
        : candidates.ports;
  const portById = new Map(candidates.ports.map((p) => [p.id, p]));

  // ---- ports first: they also say sea or air, and inbound or outbound
  const origin = said(route.origin);
  const destination = said(route.destination);
  const searchable = portsFor(shared.shipmentType);
  const pol = origin === null ? null : matchPort(origin, searchable);
  const pod = destination === null ? null : matchPort(destination, searchable);
  const polRow = pol?.kind === 'match' ? (portById.get(pol.id) ?? null) : null;
  const podRow = pod?.kind === 'match' ? (portById.get(pod.id) ?? null) : null;

  // ---- sea or air: as stated, otherwise as this route's ports say when they agree
  let shipmentType = shared.shipmentType;
  if (shipmentType === null) {
    const types = new Set([polRow, podRow].filter((p) => p !== null).map((p) => p.type));
    if (types.size === 1) shipmentType = types.has('AIRPORT') ? 'AIR' : 'SEA';
  }
  if (shipmentType !== null) prefill.shipmentType = shipmentType;

  if (shared.customerId !== null) prefill.customerId = shared.customerId;

  // ---- movement: the ports decide; the message's own words only break a tie
  const movement = movementFromPorts(candidates.homeCountry, polRow, podRow) ?? shared.movementHint;
  if (movement !== null) prefill.movementType = movement;

  // ---- POL and POD. A place the list does not have is offered for adding —
  // with no port code, which the message does not carry and nobody may guess.
  const portType: PortType | null =
    shipmentType === 'SEA' ? 'SEAPORT' : shipmentType === 'AIR' ? 'AIRPORT' : null;
  if (pol !== null && origin !== null) {
    if (pol.kind === 'match') prefill.polId = pol.id;
    const note = problemWith(
      pol,
      'ports',
      origin,
      `POL "${clip(origin)}" is not in your port list. Choose it, or add it as a new port.`,
    );
    if (note !== null) notMatched.push({ field: 'polId', text: note });
    if (pol.kind === 'none') {
      newPorts.push({
        field: 'polId',
        name: tidyPlaceName(origin),
        country: countryNameOf(route.originCountry),
        type: portType,
      });
    }
  }
  if (pod !== null && destination !== null) {
    if (pod.kind === 'match') prefill.podId = pod.id;
    const note = problemWith(
      pod,
      'ports',
      destination,
      `POD "${clip(destination)}" is not in your port list. Choose it, or add it as a new port.`,
    );
    if (note !== null) notMatched.push({ field: 'podId', text: note });
    if (pod.kind === 'none') {
      newPorts.push({
        field: 'podId',
        name: tidyPlaceName(destination),
        country: countryNameOf(route.destinationCountry),
        type: portType,
      });
    }
  }
  // Half a route is worth saying out loud: a blank POD with no note was how a
  // two-destination message used to look.
  if (origin !== null && destination === null) {
    notMatched.push({
      field: 'podId',
      text: 'The message names no destination for this route, so POD is blank. Choose it by hand.',
    });
  }
  if (destination !== null && origin === null) {
    notMatched.push({
      field: 'polId',
      text: 'The message names no origin for this route, so POL is blank. Choose it by hand.',
    });
  }

  if (shared.commodityIds.length > 0) prefill.commodityItemIds = [...shared.commodityIds];

  // ---- loading type: sea only. Containers asked for by size mean FCL even when
  // the message never writes the letters.
  const loadingType =
    shipmentType === 'SEA'
      ? (route.loadingType ?? (route.containers.length > 0 ? 'FCL' : null))
      : null;
  if (loadingType !== null) prefill.loadingType = loadingType;

  // ---- the Required container grid
  const leftOver = new Set<ExtractedBox>();
  const volumes = volumesFor(route, shipmentType, loadingType, candidates, notMatched, leftOver);
  if (volumes.length > 0) prefill.volumes = volumes;
  // The form will not save a target price without its currency, and only US
  // dollar prices are read.
  if (volumes.some((row) => row.targetPrice !== undefined)) {
    if (candidates.usdCurrencyId !== null) prefill.currencyId = candidates.usdCurrencyId;
    else {
      notMatched.push({
        field: 'volumes',
        text: 'The target price is in US dollars, and USD is not in your currency list. Add it, or convert the price.',
      });
    }
  }

  // ---- date
  const date = checkShipmentDate(route.expectedShipmentDate, candidates.today);
  if (date.date !== undefined) prefill.expectedShipmentDate = date.date;
  if (date.note !== undefined) notMatched.push({ field: 'expectedShipmentDate', text: date.note });

  // ---- remarks: this route's own, then what every route shares
  const remarks = [
    said(route.remarks),
    // Only what the model did not already write there itself.
    ...[...leftOver]
      .filter((box) => !alreadyIn(route.remarks ?? '', box))
      .map((box) => boxInWords(box, box.size.trim())),
    said(shared.commonRemarks),
    shared.keptInRemarks.length > 0 ? `Commodity: ${shared.keptInRemarks.join(', ')}` : null,
  ]
    .filter((part) => part !== null)
    .join('\n')
    .slice(0, REMARKS_MAX);
  if (remarks !== '') prefill.remarks = remarks;

  return {
    origin: origin === null ? null : clip(origin, 60),
    destination: destination === null ? null : clip(destination, 60),
    prefill,
    notMatched,
    newPorts,
  };
}

/** One movement for the new customer, when every route that has one agrees. */
function soleMovement(drafts: InquiryReadDraftDto[]): 'INBOUND' | 'OUTBOUND' | null {
  const seen = new Set<MovementType>();
  for (const draft of drafts) if (draft.prefill.movementType !== undefined) seen.add(draft.prefill.movementType);
  if (seen.size !== 1) return null;
  const only = [...seen][0];
  return only === 'INBOUND' || only === 'OUTBOUND' ? only : null;
}

/**
 * Pure: the drafts the form should open with, given what the model found.
 *
 * Every field is added only when it was both stated and matched. What is left
 * out is named in a note, so the person is told what to do by hand and nothing
 * is silently dropped. A customer the list does not have comes back as a
 * suggestion for "Add a customer", never as a new row.
 */
export function buildInquiryDrafts(
  found: Extraction,
  candidates: ReaderCandidates,
): InquiryReadResultDto {
  const notMatched: string[] = [];

  // ---- the customer, once for every route
  let customerId: string | null = null;
  let unknownCustomer: string | null = null;
  const customerName = said(found.customerName);
  if (customerName !== null) {
    const customer = matchCustomer(customerName, candidates.customers);
    if (customer.kind === 'match') customerId = customer.id;
    else if (customer.kind === 'ambiguous') {
      notMatched.push(
        `Several customers match "${clip(customerName)}" (${customer.names.join(', ')}). Choose the right one.`,
      );
    } else unknownCustomer = customerName;
  }

  // ---- goods, once: unmatched ones are kept in Remarks, not thrown away
  const commodityIds: string[] = [];
  const keptInRemarks: string[] = [];
  for (const goods of found.commodities.map(said).filter((g) => g !== null).slice(0, MAX_COMMODITIES)) {
    const match = matchCommodity(goods, candidates.commodities);
    if (match.kind === 'match') {
      if (!commodityIds.includes(match.id)) commodityIds.push(match.id);
      continue;
    }
    keptInRemarks.push(goods);
    notMatched.push(
      match.kind === 'ambiguous'
        ? `Several commodities match "${clip(goods)}" (${match.names.join(', ')}), so it was added to Remarks.`
        : `Commodity "${clip(goods)}" is not in your commodity list, so it was added to Remarks.`,
    );
  }

  // ---- routes: one draft each, at least one
  if (found.routes.length > INQUIRY_READ_MAX_ROUTES) {
    notMatched.push(
      `The message asks for ${found.routes.length} routes. Only the first ${INQUIRY_READ_MAX_ROUTES} were read; raise the rest by hand.`,
    );
  }
  const routes = found.routes.slice(0, INQUIRY_READ_MAX_ROUTES);
  const shared: Shared = {
    candidates,
    shipmentType: found.shipmentType,
    movementHint: found.movementHint,
    customerId,
    commodityIds,
    commonRemarks: found.commonRemarks,
    keptInRemarks,
  };
  const drafts = (routes.length > 0 ? routes : [NO_ROUTE]).map((route) => buildDraft(route, shared));

  // ---- a customer to add, prepared for the person rather than created
  let newCustomer: InquiryReadNewCustomerDto | null = null;
  if (unknownCustomer !== null) {
    const movement = soleMovement(drafts);
    newCustomer = {
      name: unknownCustomer.replace(/\s+/g, ' ').slice(0, CUSTOMER_NAME_MAX),
      country: countryNameOf(found.customerCountry),
      customerType: movement === 'OUTBOUND' ? 'EXPORTER' : movement === 'INBOUND' ? 'IMPORTER' : null,
      businessArea: movement,
    };
  }

  return { drafts, notMatched, newCustomer };
}

// ---------------------------------------------------------------- the one call

export type ChatJson = typeof chatJson;

/**
 * Asks the model to read `text`, then maps what it found onto `candidates`.
 *
 * `chat` is injectable so the suites can feed it an answer; production passes
 * nothing and gets the real client.
 */
export async function readInquiryMessage(
  input: {
    text: string;
    attachments?: ReadAttachments;
    candidates: ReaderCandidates;
    config: AiConfig;
  },
  chat: ChatJson = chatJson,
): Promise<InquiryReadResultDto> {
  const request: ChatJsonRequest = {
    system: buildSystemPrompt(input.candidates.today),
    user: buildUserMessage(input.text, input.attachments),
    images: input.attachments?.images ?? [],
    schemaName: 'inquiry_message',
    schema: EXTRACTION_JSON_SCHEMA,
  };
  const answer = await chat(input.config, request, parseExtraction);
  return buildInquiryDrafts(answer.value, input.candidates);
}
