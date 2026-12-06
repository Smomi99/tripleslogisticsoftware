import {
  BL_READ_LABEL,
  type BlReadField,
  type BlReadResultDto,
  type BlReadValuesDto,
  blReadFieldsFor,
  type FreightTerms,
  type ShipmentType,
} from '@ff/shared';
import { z } from 'zod';

import type { AiConfig } from '../../config/env';
import type { ReadAttachments } from './attachments';
import { matchPort, normalizeName, type PortRow } from './inquiry-match';
import { chatJson, type ChatJsonRequest } from './openrouter';
import { amountText, buildUserMessage, clip, DATA_RULES, grouped, jsonSchemaOf, parseJsonLoose, said } from './prompt';

/**
 * Documentation → BL Draft, "Fill from shipping instruction" (owner request,
 * 2026-12-06): reading the shipper's instruction for how the bill should read.
 *
 * The model copies the words; code does the rest. It turns the service term
 * into one of the workspace's modes, keeps each block inside the length its
 * box holds, and compares what the form does not hold — the ports, the
 * containers and seals, the package count, the freight terms — with the
 * booking, naming every difference. The model never sees the booking, the
 * load plans or any list: nothing about the workspace goes out with the
 * instruction (CLAUDE.md §14).
 *
 * How the reading goes into the form, replacing the bill's wording and only
 * filling the booking's figures where they are blank, is `applyBlReading` in
 * @ff/shared: the form's values are in the browser, not here.
 */

// ----------------------------------------------------------- what is asked for

const containerSchema = z.object({
  containerNo: z.string().nullable(),
  sealNo: z.string().nullable(),
  size: z.string().nullable(),
  packages: z.number().nullable(),
  grossWeightKg: z.number().nullable(),
  cbm: z.number().nullable(),
});

export const blExtractionSchema = z.object({
  shipper: z.string().nullable(),
  consignee: z.string().nullable(),
  notifyParty: z.string().nullable(),
  alsoNotifyParty: z.string().nullable(),
  exportReferences: z.string().nullable(),
  pointCountryOfOrigin: z.string().nullable(),
  placeOfReceipt: z.string().nullable(),
  portOfLoading: z.string().nullable(),
  portOfDischarge: z.string().nullable(),
  placeOfDelivery: z.string().nullable(),
  serviceMode: z.string().nullable(),
  vesselVoyage: z.string().nullable(),
  marksAndNumbers: z.string().nullable(),
  goodsDescription: z.string().nullable(),
  totalPackages: z.number().nullable(),
  grossWeightKg: z.number().nullable(),
  measurementCbm: z.number().nullable(),
  chargeableWeightKg: z.number().nullable(),
  containerCount: z.number().nullable(),
  containers: z.array(containerSchema),
  freightTerms: z.enum(['PREPAID', 'COLLECT']).nullable(),
  freightPayableAt: z.string().nullable(),
  originalBlCount: z.number().nullable(),
  billCount: z.number().nullable(),
  otherInstructions: z.array(z.string()),
});
export type BlExtraction = z.infer<typeof blExtractionSchema>;

export const BL_EXTRACTION_JSON_SCHEMA = jsonSchemaOf(blExtractionSchema);

export function buildBlSystemPrompt(): string {
  return [
    "You read a shipper's shipping instruction to a freight forwarder and copy how the bill of lading (or air waybill) should read into a form. You never reply to the shipper.",
    '',
    'Rules:',
    DATA_RULES,
    '- Below, "the instruction" means the message and its attachments together. Where they disagree on a value, use the one in <message>.',
    '- Copy only what the instruction states. When it does not state a value, use null (or an empty list). Never guess, and never work one value out from another.',
    '- Copy wording exactly as the instruction writes it: its capitals, spelling, numbers and line breaks. Do not tidy, translate or shorten it.',
    '- shipper, consignee, notifyParty, alsoNotifyParty: the whole block for that party as it should print, one line each as written: the name first, then the address, then any phone, email, tax or registration number the block gives. "TO ORDER", "TO THE ORDER OF ..." and "SAME AS CONSIGNEE" are copied as written. null when the instruction does not give that party.',
    "- exportReferences: what the instruction gives as export references, one per line as written. When it has no such heading: the shipper's invoice, EXP, LC, contract or purchase order numbers with their dates, but only those not already written in the description of goods. null if there are none.",
    '- pointCountryOfOrigin: where the goods originate, as written. null if not stated.',
    '- placeOfReceipt, portOfLoading, portOfDischarge, placeOfDelivery: the place as written, without adding a country. placeOfDelivery is the final destination when the instruction names one. null when not stated.',
    '- serviceMode: the service term only when it is written as CY, CFS or door at each end, such as "CY/CY", "CFS/CY" or "Door to Door". Otherwise null; "FCL/FCL" and "LCL/LCL" are null.',
    '- vesselVoyage: the vessel name and voyage number as written, such as "MSC ANNA / 123E". null if not stated.',
    '- marksAndNumbers: the shipping marks as written, line by line. null if not stated.',
    '- goodsDescription: everything the instruction gives as the description of goods, line by line as written: the number and kind of packages, what the goods are, and every other line written there, such as the HS code, order, style, invoice, EXP or LC numbers. Without the marks, weights or measurement. null if not stated.',
    '- totalPackages: the total number of packages (cartons, pieces, pallets), as a number. null if not stated.',
    '- grossWeightKg, measurementCbm, chargeableWeightKg: the totals, in kilograms and cubic metres, as numbers. Net weight is not gross weight. A weight in any other unit (lbs, tonnes) is null. null if not stated.',
    '- containerCount: how many containers the instruction says the cargo is in, as a number (2 for "2 x 40HC"). null if it does not say.',
    '- containers: one entry per container the instruction lists by its number: containerNo and sealNo as written (sealNo null if none is given), size as written (such as "40HC"), and packages, grossWeightKg and cbm for that container as numbers, null when not given. An empty list when no container number is given.',
    '- freightTerms: PREPAID or COLLECT when the instruction says freight prepaid or freight collect. null otherwise.',
    '- freightPayableAt: the place freight is payable at, as written. null if not stated.',
    '- originalBlCount: how many original bills are asked for, as a number ("3/3" and "three originals" are 3). null if not stated.',
    '- billCount: when the instruction is for several separate bills, how many; then read only the first bill. null when it is for one.',
    '- otherInstructions: what the instruction asks the forwarder that none of the fields above holds, as short plain sentences, such as "Telex release at destination." or "Show the LC number on the bill.". At most 8. Never a greeting, a signature, or a field above said again. An empty list when there is nothing.',
    '',
    'Answer with the JSON object only.',
  ].join('\n');
}

function parseBlExtraction(content: string): BlExtraction {
  return blExtractionSchema.parse(parseJsonLoose(content));
}

// ------------------------------------------------- what the booking already says

export interface BlReaderMode {
  id: string;
  code: string;
  name: string;
}

export interface BlReaderContainer {
  containerNo: string | null;
  sealNo: string | null;
  ctnQty: number | null;
}

/** The bill being filled, as the form and the booking hold it. */
export interface BlReaderContext {
  shipmentType: ShipmentType;
  /** The bill's own ports, from the shipment advise. */
  pol: PortRow;
  pod: PortRow;
  /** The workspace's ports, to tell "Chittagong" from "Mongla" in the instruction. */
  ports: PortRow[];
  /** The service modes the Pre-carriage box offers. */
  modes: BlReaderMode[];
  /** The load plans' containers on this bill. Empty on air, or before a plan is final. */
  containers: BlReaderContainer[];
  /** The booking's terms of shipment, as the bill prints them; null when it has none. */
  tosCode: string | null;
  freightTerms: FreightTerms | null;
}

// ---------------------------------------------------- from words to form values

/** As blDraftInputSchema allows them. */
const TEXT_MAX: Partial<Record<BlReadField, number>> = {
  shipperText: 2000,
  consigneeText: 2000,
  notifyText: 2000,
  alsoNotifyText: 2000,
  exportReferences: 2000,
  pointCountryOfOrigin: 500,
  placeOfReceipt: 500,
  oceanVesselVoyage: 500,
  placeOfDelivery: 500,
  marksAndNumbers: 8000,
  packagesDescription: 8000,
  freightPayableAt: 500,
};

const MAX_INSTRUCTIONS = 8;
const MAX_CONTAINERS = 200;

/** Line breaks kept, as a bill prints them; stray spaces and runs of blank lines gone. */
function blockText(text: string | null): string | null {
  const value = said(text);
  if (value === null) return null;
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * An instruction that writes its invoice, EXP and LC numbers in the goods
 * description has them printed there; the model tends to copy them into the
 * references as well, and the bill would print them twice. Code drops the
 * repeats rather than trusting the prompt to.
 */
function withoutRepeats(references: string | null, description: string | null): string | null {
  if (references === null || description === null) return references;
  const loose = (line: string) => line.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const described = new Set(description.split('\n').map(loose));
  const kept = references.split('\n').filter((line) => !described.has(loose(line)));
  return kept.length === 0 ? null : kept.join('\n');
}

/** A count a form takes: a whole number from 1 up to `max`. */
function countText(value: number | null, max: number): string | null {
  if (value === null || !Number.isInteger(value) || value < 1 || value > max) return null;
  return String(value);
}

/** "CY/CY", "cy-cy", "CY to CY" and the mode named "CY / CY" are one. */
const modeKey = (text: string): string =>
  text
    .toUpperCase()
    .replace(/\bTO\b/g, ' ')
    .replace(/[^A-Z]/g, '');

function matchMode(words: string, modes: readonly BlReaderMode[]): BlReaderMode | null {
  const key = modeKey(words);
  if (key === '') return null;
  const found = modes.filter((m) => modeKey(m.code) === key || modeKey(m.name) === key);
  return found.length === 1 ? found[0]! : null;
}

const containerKey = (text: string): string => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * The instruction's place and the bill's are one port written two ways
 * ("CHITTAGONG, BANGLADESH" and Chattogram) when the matcher says so, or when
 * the instruction names the bill's port or its code outright.
 */
function portNote(label: string, words: string | null, bill: PortRow, ports: readonly PortRow[]): string | null {
  const place = said(words);
  if (place === null) return null;
  const match = matchPort(place, ports);
  if (match.kind === 'match') {
    if (match.id === bill.id) return null;
    const named = ports.find((p) => p.id === match.id)?.name ?? clip(place, 60);
    return `${label}: the instruction says ${named}, but this bill's is ${bill.name}, from the shipment advise.`;
  }
  const written = ` ${normalizeName(place)} `;
  const code = bill.portCode.toLowerCase();
  if (written.includes(` ${normalizeName(bill.name)} `) || written.includes(` ${code} `)) return null;
  return `${label}: the instruction says "${clip(place, 60)}", which is not ${bill.name}, this bill's. Check it.`;
}

/** Up to five, then a count: a note is read on a phone too. */
function listed(items: readonly string[]): string {
  return items.length <= 5 ? items.join(', ') : `${items.slice(0, 5).join(', ')} and ${items.length - 5} more`;
}

function containerNotes(found: BlExtraction, context: BlReaderContext): string[] {
  const notes: string[] = [];
  const numbered = found.containers.filter((c) => said(c.containerNo) !== null).slice(0, MAX_CONTAINERS);
  const stated = countText(found.containerCount, MAX_CONTAINERS);
  const count = stated !== null ? Number(stated) : numbered.length;

  if (context.containers.length === 0) {
    if (count > 0) {
      notes.push(
        `The instruction lists ${count === 1 ? 'one container' : `${count} containers`}. This booking has no final load plan yet, so the containers and seals could not be checked.`,
      );
    }
    return notes;
  }

  if (numbered.length > 0) {
    const onPlan = new Map(
      context.containers
        .filter((c) => said(c.containerNo) !== null)
        .map((c) => [containerKey(c.containerNo!), c] as const),
    );
    const seen = new Set<string>();
    const notOnPlan: string[] = [];
    for (const box of numbered) {
      const key = containerKey(box.containerNo!);
      if (seen.has(key)) continue;
      seen.add(key);
      const planned = onPlan.get(key);
      if (planned === undefined) {
        notOnPlan.push(key);
        continue;
      }
      const seal = said(box.sealNo);
      const plannedSeal = said(planned.sealNo);
      if (seal !== null && plannedSeal !== null && containerKey(seal) !== containerKey(plannedSeal)) {
        notes.push(`${key}: the instruction's seal is ${clip(seal, 30)}, the load plan's is ${plannedSeal}.`);
      } else if (seal !== null && plannedSeal === null) {
        notes.push(`${key}: the instruction's seal is ${clip(seal, 30)}; the load plan has none yet.`);
      }
    }
    const notInInstruction = [...onPlan.keys()].filter((key) => !seen.has(key));
    if (notOnPlan.length > 0) {
      notes.push(`In the instruction but on no load plan of this booking: ${listed(notOnPlan)}.`);
    }
    if (notInInstruction.length > 0) {
      notes.push(`On the load plan but not in the instruction: ${listed(notInInstruction)}.`);
    }
  } else if (stated !== null && count !== context.containers.length) {
    notes.push(
      `The instruction says ${count === 1 ? 'one container' : `${count} containers`}; the load plans hold ${context.containers.length}.`,
    );
  }

  const total = countText(found.totalPackages, 99_999_999);
  if (total !== null && context.containers.every((c) => c.ctnQty !== null)) {
    const planned = context.containers.reduce((sum, c) => sum + (c.ctnQty ?? 0), 0);
    if (planned > 0 && planned !== Number(total)) {
      notes.push(`Packages: the instruction says ${grouped(Number(total))}; the load plans hold ${grouped(planned)}.`);
    }
  }
  return notes;
}

const TERMS_WORD: Record<FreightTerms, string> = { PREPAID: 'prepaid', COLLECT: 'collect' };

function freightNote(found: BlExtraction, context: BlReaderContext): string | null {
  if (found.freightTerms === null || found.freightTerms === context.freightTerms) return null;
  if (context.freightTerms === null) {
    return `Freight: the instruction says ${TERMS_WORD[found.freightTerms]}, but the booking has no terms of shipment, so the bill prints neither.`;
  }
  return `Freight: the instruction says ${TERMS_WORD[found.freightTerms]}, but the booking's terms of shipment (${context.tosCode}) print it as ${TERMS_WORD[context.freightTerms]}. Change the terms on the booking if the instruction is right.`;
}

/**
 * What the model found, as the form takes it, and what the person has to look
 * at. Every sentence the person reads is written here.
 */
export function buildBlReading(found: BlExtraction, context: BlReaderContext): BlReadResultDto {
  const isAir = context.shipmentType === 'AIR';
  const allowed = new Set<BlReadField>(blReadFieldsFor(context.shipmentType));
  const values: BlReadValuesDto = {};
  const notes: string[] = [];

  const put = (field: BlReadField, value: string | null): void => {
    if (value === null || !allowed.has(field)) return;
    const max = TEXT_MAX[field];
    if (max !== undefined && value.length > max) {
      values[field] = value.slice(0, max).trimEnd();
      notes.push(
        `${BL_READ_LABEL[field]}: longer than the box holds (${grouped(max)} characters), so the end was cut. Check it.`,
      );
      return;
    }
    values[field] = value;
  };

  if (found.billCount !== null && found.billCount > 1) {
    notes.push(
      `The instruction is for ${grouped(found.billCount)} bills. Only the first was read; check it is this one.`,
    );
  }

  put('shipperText', blockText(found.shipper));
  put('consigneeText', blockText(found.consignee));
  put('notifyText', blockText(found.notifyParty));
  put('alsoNotifyText', blockText(found.alsoNotifyParty));
  const description = blockText(found.goodsDescription);
  put('exportReferences', withoutRepeats(blockText(found.exportReferences), description));
  put('pointCountryOfOrigin', blockText(found.pointCountryOfOrigin));
  put('placeOfReceipt', blockText(found.placeOfReceipt));
  put('oceanVesselVoyage', blockText(found.vesselVoyage));
  put('placeOfDelivery', blockText(found.placeOfDelivery));
  put('marksAndNumbers', blockText(found.marksAndNumbers));
  put('packagesDescription', description);
  put('freightPayableAt', blockText(found.freightPayableAt));

  put('grossWeightKg', amountText(found.grossWeightKg, 3));
  put('measurementCbm', amountText(found.measurementCbm, 3));
  put('chargeableWeightKg', amountText(found.chargeableWeightKg, 3));
  put('packageCount', countText(found.totalPackages, 9_999_999));
  put('originalBlCount', countText(found.originalBlCount, 99));

  const service = said(found.serviceMode);
  if (service !== null && allowed.has('preCarriageByModeId')) {
    const mode = matchMode(service, context.modes);
    if (mode !== null) values.preCarriageByModeId = mode.id;
    else
      notes.push(
        `${BL_READ_LABEL.preCarriageByModeId}: the instruction says "${clip(service, 30)}", which is not one of your modes. Choose one.`,
      );
  }

  const pol = portNote(
    isAir ? 'Airport of departure' : 'Port of loading',
    found.portOfLoading,
    context.pol,
    context.ports,
  );
  const pod = portNote(
    isAir ? 'Airport of destination' : 'Port of discharge',
    found.portOfDischarge,
    context.pod,
    context.ports,
  );
  for (const note of [pol, pod]) if (note !== null) notes.push(note);

  if (!isAir) notes.push(...containerNotes(found, context));

  const freight = freightNote(found, context);
  if (freight !== null) notes.push(freight);

  const instructions = found.otherInstructions
    .map((line) => clip(line, 200))
    .filter((line) => line !== '')
    .slice(0, MAX_INSTRUCTIONS);

  return { values, notes, instructions };
}

// ---------------------------------------------------------------- the one call

export type ChatJson = typeof chatJson;

/** `chat` is injectable so the suites can feed it an answer. */
export async function readShippingInstruction(
  input: { text: string; attachments?: ReadAttachments; context: BlReaderContext; config: AiConfig },
  chat: ChatJson = chatJson,
): Promise<BlReadResultDto> {
  const request: ChatJsonRequest = {
    system: buildBlSystemPrompt(),
    user: buildUserMessage(input.text, input.attachments),
    images: input.attachments?.images ?? [],
    schemaName: 'shipping_instruction',
    schema: BL_EXTRACTION_JSON_SCHEMA,
  };
  const answer = await chat(input.config, request, parseBlExtraction);
  return buildBlReading(answer.value, input.context);
}
