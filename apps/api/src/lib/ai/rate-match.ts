import {
  companyTokens,
  type Match,
  matchTokens,
  type NamedRow,
  normalizeName,
} from './inquiry-match';

/**
 * Turning the names in a carrier's offer into rows of the workspace — the same
 * rule as inquiry-match.ts: the model reads words, this file decides, and what
 * matches nothing or two things is left for the person.
 */

export interface PartyRow extends NamedRow {
  shortName: string | null;
}

/** "ONE (Ocean Network Express)" → itself, "ONE" and "Ocean Network Express". */
function namesWithin(text: string): string[] {
  const inside = [...text.matchAll(/\(([^()]+)\)/g)].map((m) => m[1]!);
  const outside = text.replace(/\([^()]*\)/g, ' ');
  return [...new Set([text, outside, ...inside].map((t) => t.trim()).filter((t) => t !== ''))];
}

/**
 * A carrier, agent or vendor by its name, its short name, or either half of a
 * name written both ways. "ONE" matches because it is the whole of one of the
 * carrier's names, never because it begins a longer word.
 */
export function matchParty(query: string, parties: readonly PartyRow[]): Match {
  const rows = parties.flatMap((party) =>
    [...namesWithin(party.name), ...(party.shortName === null ? [] : [party.shortName])].map(
      (name) => ({ id: party.id, name }),
    ),
  );
  let tie: string[] | null = null;
  for (const name of namesWithin(query)) {
    const result = matchTokens(companyTokens(name), rows, companyTokens, { prefix: true });
    if (result.kind === 'none') continue;
    const ids = new Set((result.kind === 'match' ? [result.row] : result.rows).map((row) => row.id));
    if (ids.size === 1) return { kind: 'match', id: [...ids][0]! };
    tie ??= parties.filter((party) => ids.has(party.id)).slice(0, 3).map((party) => party.name);
  }
  return tie === null ? { kind: 'none' } : { kind: 'ambiguous', names: tie };
}

const DANGEROUS = new Set(['dg', 'dangerous goods', 'dangerous', 'hazardous', 'haz', 'hazmat', 'imo', 'imdg']);

/** The goods type an offer names, by its whole name; every way of writing DG is DG. */
export function matchGoodsType(query: string, goodsTypes: readonly NamedRow[]): Match {
  const word = (text: string) => {
    const name = normalizeName(text);
    return DANGEROUS.has(name) ? 'dg' : name;
  };
  const hits = goodsTypes.filter((type) => word(type.name) === word(query));
  if (hits.length === 1) return { kind: 'match', id: hits[0]!.id };
  if (hits.length > 1) return { kind: 'ambiguous', names: hits.slice(0, 3).map((type) => type.name) };
  return { kind: 'none' };
}

/**
 * The abbreviations that mean one charge everywhere, so "DOC" finds a cost head
 * called Documentation. A line's own codes (OBS, EES) are not here: they match
 * a cost head of that name once the person has added it.
 */
const CHARGE_WORDS: Readonly<Record<string, string>> = {
  thc: 'terminal handling',
  doc: 'documentation',
  docs: 'documentation',
  document: 'documentation',
  baf: 'bunker adjustment factor',
  caf: 'currency adjustment factor',
  pss: 'peak season',
  lss: 'low sulphur',
  cic: 'container imbalance',
  fsc: 'fuel',
  ssc: 'security',
};

/** Words that say it is a charge, not which one. */
const CHARGE_NOISE = new Set(['charge', 'charges', 'fee', 'fees', 'surcharge', 'surcharges', 'cost']);

function chargeKeys(text: string): string[] {
  return namesWithin(text).flatMap((name) => {
    const words = normalizeName(name).split(' ').filter((word) => word !== '');
    const kept = words.filter((word) => !CHARGE_NOISE.has(word));
    const key = (kept.length > 0 ? kept : words).join(' ');
    return key === '' ? [] : [CHARGE_WORDS[key] ?? key];
  });
}

/**
 * The cost head a charge is, only when one of its names is the whole of one of
 * the cost head's. Nothing partial: a charge on the wrong cost head is billed
 * under the wrong name on every quotation the rate reaches.
 */
export function matchCostHead(
  charge: { name: string; meaning: string | null },
  costHeads: readonly NamedRow[],
): Match {
  const wanted = new Set([...chargeKeys(charge.name), ...chargeKeys(charge.meaning ?? '')]);
  const hits = costHeads.filter((head) => chargeKeys(head.name).some((key) => wanted.has(key)));
  if (hits.length === 1) return { kind: 'match', id: hits[0]!.id };
  if (hits.length > 1) return { kind: 'ambiguous', names: hits.slice(0, 3).map((head) => head.name) };
  return { kind: 'none' };
}

/** A real calendar day written YYYY-MM-DD, or null. */
export function realDay(value: string | null): string | null {
  const text = value?.trim() ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text ? text : null;
}
