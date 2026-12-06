import { COUNTRIES, type MovementType } from '@ff/shared';

/**
 * Turning the names an AI read out of a message into rows in the workspace.
 *
 * The model is never shown the customer list, the port list or any id. It
 * returns the words a person wrote ("ABC Apparels Ltd", "Chittagong"), and this
 * file decides — with plain, testable rules — which row of THIS workspace those
 * words mean, if any. That split is the safety property of the whole feature:
 * a model cannot name a row it was not given, so it cannot point the form at
 * another company's customer, and a message that tries to talk the model into
 * choosing one gets nowhere. A name that matches nothing, or matches two
 * things, stays blank for the person to pick.
 */

/** Matched, matched nothing, or matched more than one thing and cannot choose. */
export type Match =
  | { kind: 'match'; id: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; names: string[] };

export interface NamedRow {
  id: string;
  name: string;
}

export interface PortRow extends NamedRow {
  portCode: string;
  country: string;
}

/** Lower case, no accents, letters and digits only, single spaces. */
export function normalizeName(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * How a company ends its name. "ABC Apparels Ltd" in a signature and "ABC
 * Apparels Limited" in the customer list are one company. Only trailing words
 * are dropped, so a company that begins with one of them keeps it.
 */
const LEGAL_ENDINGS = new Set([
  'ltd',
  'limited',
  'inc',
  'incorporated',
  'co',
  'company',
  'corp',
  'corporation',
  'llc',
  'llp',
  'pvt',
  'private',
  'plc',
  'gmbh',
  'pte',
  'bv',
]);

export function companyTokens(text: string): string[] {
  const tokens = normalizeName(text).split(' ').filter((t) => t !== '');
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1]!;
    if (!LEGAL_ENDINGS.has(last) && last !== 'and') break;
    tokens.pop();
  }
  return tokens;
}

/**
 * Spellings of the same place. The workspace's own list may use either, and a
 * message uses whichever the sender prefers: Chittagong and Chattogram are the
 * same port. Both the message and the port list go through this, so it does
 * not matter which side holds which spelling.
 */
const PLACE_ALIASES: Readonly<Record<string, string>> = {
  chittagong: 'chattogram',
  ctg: 'chattogram',
  dacca: 'dhaka',
  bombay: 'mumbai',
  calcutta: 'kolkata',
  madras: 'chennai',
};

/** Words that say what kind of place it is, not which one. */
const PLACE_NOISE = new Set(['port', 'seaport', 'airport', 'international', 'intl']);

function placeTokens(text: string): string[] {
  return normalizeName(text)
    .split(' ')
    .filter((t) => t !== '' && !PLACE_NOISE.has(t))
    .map((t) => PLACE_ALIASES[t] ?? t);
}

/** "garments" and "garment" are the same goods. */
function goodsTokens(text: string): string[] {
  return normalizeName(text)
    .split(' ')
    .filter((t) => t !== '')
    .map((t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t));
}

/** Whether `needle` appears in `hay` as consecutive whole words. */
function containsRun(hay: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > hay.length) return false;
  for (let start = 0; start + needle.length <= hay.length; start += 1) {
    if (needle.every((word, offset) => hay[start + offset] === word)) return true;
  }
  return false;
}

/** Whether `needle` is the beginning of `hay`, word for word. */
function startsWithRun(hay: readonly string[], needle: readonly string[]): boolean {
  return needle.length > 0 && needle.length <= hay.length && needle.every((word, i) => hay[i] === word);
}

/**
 * A partial match must be at least this long. "ABC" against "ABC Apparels" is a
 * guess, not a match; a guess here puts the wrong customer on an inquiry that
 * emails agents.
 */
const MIN_PARTIAL_CHARS = 4;

/**
 * Exact first. Failing that, a row matches when its WHOLE name appears in what
 * was written ("ABC Apparels" in "ABC Apparels Bangladesh"), or — where
 * `prefix` allows it — when what was written is the START of its name
 * ("Delta Knitwear" for "Delta Knitwear Mills"). Never a word from the middle
 * or the end: "Mills" is not a customer, and a stray word is how the wrong
 * company ends up on an inquiry.
 */
export function matchTokens<T extends NamedRow>(
  query: readonly string[],
  rows: readonly T[],
  tokensOf: (text: string) => string[],
  options: { prefix: boolean },
): { kind: 'match'; row: T } | { kind: 'none' } | { kind: 'ambiguous'; rows: T[] } {
  if (query.length === 0) return { kind: 'none' };
  const queryText = query.join(' ');

  const prepared = rows.map((row) => ({ row, tokens: tokensOf(row.name) }));

  const exact = prepared.filter((p) => p.tokens.join(' ') === queryText);
  if (exact.length === 1) return { kind: 'match', row: exact[0]!.row };
  if (exact.length > 1) return { kind: 'ambiguous', rows: exact.map((p) => p.row) };

  const partial = prepared.filter((p) => {
    if (p.tokens.length === 0) return false;
    if (p.tokens.join(' ').length >= MIN_PARTIAL_CHARS && containsRun(query, p.tokens)) return true;
    return options.prefix && queryText.length >= MIN_PARTIAL_CHARS && startsWithRun(p.tokens, query);
  });
  if (partial.length === 1) return { kind: 'match', row: partial[0]!.row };
  if (partial.length > 1) return { kind: 'ambiguous', rows: partial.map((p) => p.row) };
  return { kind: 'none' };
}

function namesOf(rows: readonly NamedRow[]): string[] {
  return rows.slice(0, 3).map((r) => r.name);
}

export function matchCustomer(query: string, customers: readonly NamedRow[]): Match {
  const result = matchTokens(companyTokens(query), customers, companyTokens, { prefix: true });
  if (result.kind === 'match') return { kind: 'match', id: result.row.id };
  if (result.kind === 'ambiguous') return { kind: 'ambiguous', names: namesOf(result.rows) };
  return { kind: 'none' };
}

export function matchCommodity(query: string, items: readonly NamedRow[]): Match {
  const result = matchTokens(goodsTokens(query), items, goodsTokens, { prefix: false });
  if (result.kind === 'match') return { kind: 'match', id: result.row.id };
  if (result.kind === 'ambiguous') return { kind: 'ambiguous', names: namesOf(result.rows) };
  return { kind: 'none' };
}

/**
 * A port from "Chittagong", "Chittagong, Bangladesh", "CTG" or "Hamburg Germany".
 *
 * The part before the first comma or bracket is the place; a trailing country
 * is tolerated by the partial match. An exact port code (BDCGP, DAC) wins
 * outright, since a code names one port.
 */
export function matchPort(query: string, ports: readonly PortRow[]): Match {
  const place = query.split(/[,(]/)[0] ?? query;

  const code = place.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length >= 3) {
    const byCode = ports.filter((p) => p.portCode.toUpperCase().replace(/[^A-Z0-9]/g, '') === code);
    if (byCode.length === 1) return { kind: 'match', id: byCode[0]!.id };
    if (byCode.length > 1) return { kind: 'ambiguous', names: namesOf(byCode) };
    // "CGP" is how the trade writes BDCGP: the UN/LOCODE without its country.
    if (code.length === 3) {
      const byPlace = ports.filter((p) => /^[A-Z]{2}[A-Z0-9]{3}$/.test(p.portCode.toUpperCase()) && p.portCode.toUpperCase().slice(2) === code);
      if (byPlace.length === 1) return { kind: 'match', id: byPlace[0]!.id };
    }
  }

  // No prefix rule for places: "Chittagong" must never settle for "Chittagong
  // ICD", a different facility, just because the plain port is not in the list.
  const result = matchTokens(placeTokens(place), ports, placeTokens, { prefix: false });
  if (result.kind === 'match') return { kind: 'match', id: result.row.id };
  if (result.kind === 'ambiguous') return { kind: 'ambiguous', names: namesOf(result.rows) };
  return { kind: 'none' };
}

/**
 * Inbound or outbound, decided by where the ports are rather than by what the
 * model thought: cargo leaving the workspace's own country is outbound, cargo
 * coming into it is inbound. Null when either cannot be told — a lane between
 * two other countries is the person's call.
 */
export function movementFromPorts(
  homeCountry: string | null,
  pol: { country: string } | null,
  pod: { country: string } | null,
): Extract<MovementType, 'INBOUND' | 'OUTBOUND'> | null {
  if (homeCountry === null || (pol === null && pod === null)) return null;
  const home = normalizeName(homeCountry);
  const polHome = pol !== null && normalizeName(pol.country) === home;
  const podHome = pod !== null && normalizeName(pod.country) === home;
  if (polHome && !podHome) return 'OUTBOUND';
  if (podHome && !polHome) return 'INBOUND';
  return null;
}

/**
 * A country as the CRM stores it — a name from COUNTRIES — or null.
 *
 * The customer form only accepts names from that list (it is what makes
 * country-wise reports group correctly), so a country the list does not know
 * is not offered at all rather than offered misspelt.
 */
export function countryNameOf(text: string | null): string | null {
  if (text === null) return null;
  const wanted = normalizeName(text);
  if (wanted === '') return null;
  const byName = COUNTRIES.find((c) => normalizeName(c.name) === wanted);
  if (byName !== undefined) return byName.name;
  const code = text.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return COUNTRIES.find((c) => c.code === code)?.name ?? null;
  return null;
}

export interface DateCheck {
  date?: string;
  note?: string;
}

/** A real calendar day, YYYY-MM-DD, that is not already behind us. */
export function checkShipmentDate(value: string | null, today: string): DateCheck {
  if (value === null || value.trim() === '') return {};
  const text = value.trim();
  const shown = text.slice(0, 40);
  const shape = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (shape === null) {
    return { note: `The shipment date "${shown}" could not be read, so it was left blank.` };
  }
  const parsed = new Date(`${text}T00:00:00Z`);
  const real =
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === Number(shape[1]) &&
    parsed.getUTCMonth() + 1 === Number(shape[2]) &&
    parsed.getUTCDate() === Number(shape[3]);
  if (!real) {
    return { note: `The shipment date "${shown}" is not a real date, so it was left blank.` };
  }
  if (text < today) {
    return { note: `The shipment date in the message (${text}) is already past, so it was left blank.` };
  }
  return { date: text };
}

// ------------------------------------------------------------------ containers

export interface ContainerSizeRow extends NamedRow {
  /** The grid's column label: 20STD, 40STD, 40HC, 45FT. */
  code: string;
}

type Height = 'hc' | 'std';

/**
 * Codes that stand for a dry box without spelling its size: the shipping lines'
 * own (D2, D4, D5 and D7 head the columns of a rate sheet) and the ISO 6346
 * type on the container itself (22G1, 42G1, 45G1, L5G1). 45G1 is a FORTY-foot
 * high cube, so these are looked at before any digits are read as a length.
 */
const LINE_SIZE_CODES: Readonly<Record<string, { length: number; height: Height }>> = {
  D2: { length: 20, height: 'std' },
  D4: { length: 40, height: 'std' },
  D5: { length: 40, height: 'hc' },
  D7: { length: 45, height: 'hc' },
};
const ISO_LENGTHS: Readonly<Record<string, number>> = { '2': 20, '4': 40, L: 45 };

function sizeFromCode(flat: string): { length: number; height: Height } | null {
  const line = LINE_SIZE_CODES[flat];
  if (line !== undefined) return line;
  const iso = /^([24L])([0-9])G\d$/.exec(flat);
  if (iso === null) return null;
  return { length: ISO_LENGTHS[iso[1]!]!, height: iso[2] === '5' ? 'hc' : 'std' };
}

/**
 * "40HC", "40ft high cube", "20' GP" → its length and, when said, its height.
 *
 * Only the lengths containers come in are read as one, so a count written
 * against the size ("2x40HC") is not taken for a length.
 */
function sizeShape(text: string): { length: number | null; height: Height | null } {
  const flat = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const coded = sizeFromCode(flat);
  if (coded !== null) return coded;
  const found = /(10|20|40|45|53)/.exec(flat);
  if (found === null) return { length: null, height: null };
  const rest = flat.slice(found.index + 2);
  const height: Height | null = /HC|HQ|HIGHCUBE|HICUBE|RH|HR/.test(rest)
    ? 'hc'
    : /GP|DV|DC|STD|SD|ST|GENERAL|^D$/.test(rest)
      ? 'std'
      : null;
  return { length: Number(found[1]), height };
}

/** The words that make a box something other than a dry one, and the kind each names. */
const SPECIAL_KIND = new Map<string, string>([
  ...['rf', 'rh', 're', 'rq', 'hr', 'reefer', 'refrigerated', 'nor', 'r2', 'r4', 'r5'].map(
    (word): [string, string] => [word, 'reefer'],
  ),
  ...['ot', 'opentop', 'open'].map((word): [string, string] => [word, 'open top']),
  ...['fr', 'flatrack', 'flat'].map((word): [string, string] => [word, 'flat rack']),
  ...['tk', 'tank'].map((word): [string, string] => [word, 'tank']),
]);

/**
 * The kind of box a size or a container type names — "20FR" and "Flat Rack" a
 * flat rack, "40' reefer HC" and the lines' R5 a reefer — or null for a dry one.
 */
export function specialKind(text: string): string | null {
  const words = normalizeName(text).split(' ');
  const rest = /^(?:\d+)([a-z]+)$/.exec(words.join(''))?.[1] ?? '';
  for (const word of [rest, ...words]) {
    const kind = SPECIAL_KIND.get(word);
    if (kind !== undefined) return kind;
  }
  return null;
}

/** A size that is not a dry box: "40RF", "20 OT", "40' reefer HC", and the lines' R2, R5. */
export function isSpecialSize(text: string): boolean {
  return specialKind(text) !== null;
}

/** What kind of box a workspace size is, by its code or else its name. */
function kindOfSize(row: ContainerSizeRow): string | null {
  return specialKind(row.code) ?? specialKind(row.name);
}

/** "20ft" and the size coded 20FT; "40' HC" and 40HC. */
function sameWords(a: string, b: string): boolean {
  return normalizeName(a).replace(/ /g, '') === normalizeName(b).replace(/ /g, '');
}

/**
 * Length must agree. Height decides between sizes of one length (40STD or
 * 40HC); when the message does not say it and the length has two sizes, the
 * person chooses — "40ft" is not a 40HC just because 40HCs are common. A size
 * whose own code says no height ("40FT", "45FT") is taken when it is the only
 * one of its length that does not say the other height: a "40GP" beside 40FT
 * and 40HC is the 40FT.
 */
function matchByShape(text: string, sizes: readonly ContainerSizeRow[]): Match {
  const want = sizeShape(text);
  if (want.length === null) return { kind: 'none' };
  const sameLength = sizes
    .map((row) => {
      const byCode = sizeShape(row.code);
      return { row, shape: byCode.length !== null ? byCode : sizeShape(row.name) };
    })
    .filter((s) => s.shape.length === want.length);
  if (sameLength.length === 0) return { kind: 'none' };

  const codes = (list: typeof sameLength) => list.slice(0, 3).map((s) => s.row.code);
  if (want.height !== null) {
    const exact = sameLength.filter((s) => s.shape.height === want.height);
    if (exact.length === 1) return { kind: 'match', id: exact[0]!.row.id };
    if (exact.length > 1) return { kind: 'ambiguous', names: codes(exact) };
    const unsaid = sameLength.filter((s) => s.shape.height === null);
    if (unsaid.length === 1) return { kind: 'match', id: unsaid[0]!.row.id };
    return { kind: 'none' };
  }
  if (sameLength.length === 1) return { kind: 'match', id: sameLength[0]!.row.id };
  return { kind: 'ambiguous', names: codes(sameLength) };
}

/** Among `sizes`: the one written exactly as its code or name ("20ft" for 20FT), else by shape. */
function matchAmong(text: string, sizes: readonly ContainerSizeRow[]): Match {
  const exact = sizes.filter((s) => sameWords(s.code, text) || sameWords(s.name, text));
  if (exact.length === 1) return { kind: 'match', id: exact[0]!.id };
  return matchByShape(text, sizes);
}

/**
 * One of the workspace's container sizes, from how a message writes one.
 *
 * Only among the sizes of its own kind: a flat rack or a reefer is not a dry
 * 20-footer because it too is twenty feet long, so a plain "20ft" never lands
 * on 20FR and a "20 reefer" never on 20FT. Written exactly as one of those
 * sizes' codes or names ("20ft" for 20FT), it is that one.
 */
export function matchContainerSize(text: string, sizes: readonly ContainerSizeRow[]): Match {
  const kind = specialKind(text);
  return matchAmong(text, sizes.filter((s) => kindOfSize(s) === kind));
}

/**
 * The Required container grid's column for one box of an inquiry: its size,
 * and the container type the message gives beside it.
 *
 * A flat rack, reefer or open top goes to a size of its own kind when the
 * workspace has one (20FR), and otherwise to the dry size of its length, where
 * its type is set in the column's Container type.
 */
export function matchBoxSize(size: string, type: string | null, sizes: readonly ContainerSizeRow[]): Match {
  const kind = specialKind(size) ?? (type === null ? null : specialKind(type));
  if (kind !== null) {
    const own = matchAmong(size, sizes.filter((s) => kindOfSize(s) === kind));
    if (own.kind !== 'none') return own;
  }
  return matchAmong(size, sizes.filter((s) => kindOfSize(s) === null));
}

/**
 * The sizes of one list — the columns of a rate sheet, or the "20/40/40HC" of a
 * surcharge — read together. Beside a 40HC, a bare "40" is the standard one,
 * which is how the trade writes it; on its own it stays ambiguous.
 *
 * Only dry boxes are read this way. A reefer or open top matches a size of
 * exactly that code or name, or nothing: its price must not land on a dry box.
 */
export function matchSizeList(texts: readonly string[], sizes: readonly ContainerSizeRow[]): Match[] {
  const dry = sizes.filter((size) => kindOfSize(size) === null);

  const alone = texts.map((text): Match => {
    const exact = sizes.filter((s) => sameWords(s.code, text) || sameWords(s.name, text));
    if (exact.length === 1) return { kind: 'match', id: exact[0]!.id };
    return isSpecialSize(text) ? { kind: 'none' } : matchContainerSize(text, dry);
  });
  const taken = new Set(alone.flatMap((match) => (match.kind === 'match' ? [match.id] : [])));

  return alone.map((match) => {
    if (match.kind !== 'ambiguous') return match;
    const left = dry.filter((s) => match.names.includes(s.code) && !taken.has(s.id));
    return left.length === 1 ? { kind: 'match', id: left[0]!.id } : match;
  });
}

/** The words a message uses for each kind of box, and the shorthand on a booking. */
const CONTAINER_TYPE_WORDS: Readonly<Record<string, string>> = {
  dry: 'dry',
  'dry van': 'dry',
  'dry container': 'dry',
  'general purpose': 'dry',
  gp: 'dry',
  dv: 'dry',
  reefer: 'reefer',
  'reefer container': 'reefer',
  refrigerated: 'reefer',
  rf: 'reefer',
  'open top': 'open top',
  opentop: 'open top',
  ot: 'open top',
  'flat rack': 'flat rack',
  flatrack: 'flat rack',
  fr: 'flat rack',
};

function containerTypeWord(text: string): string {
  const name = normalizeName(text);
  return CONTAINER_TYPE_WORDS[name] ?? name;
}

/** Dry, Reefer, Flat Rack or Open Top from the workspace's list — only when the message named one. */
export function matchContainerType(text: string, types: readonly NamedRow[]): Match {
  const want = containerTypeWord(text);
  if (want === '') return { kind: 'none' };
  const hits = types.filter((t) => containerTypeWord(t.name) === want);
  if (hits.length === 1) return { kind: 'match', id: hits[0]!.id };
  if (hits.length > 1) return { kind: 'ambiguous', names: hits.slice(0, 3).map((t) => t.name) };
  return { kind: 'none' };
}
