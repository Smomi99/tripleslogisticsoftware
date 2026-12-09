/* eslint-disable no-console */

/**
 * Demo data, part 3 — every remaining screen, through the running API.
 *
 * DEMO BRANCH ONLY (see DEMO_BRANCH.md). Never merged into main.
 *
 * Runs after the other three, on the same workspace:
 *
 *   pnpm db:demo           masters, sales, outbound sea bookings     (database)
 *   pnpm db:demo:more      inbound and air bookings, agent inquiries (database)
 *   pnpm demo:docs         load plans, advises, BL drafts           (API)
 *   pnpm demo:full         this                                       (API)
 *
 * Like demo-documentation.mjs it walks the screens' own endpoints instead of
 * writing rows, so codes, totals, journal postings and settlements come from
 * the product's code and cannot disagree with it. What it leaves behind:
 *
 *   Setting     letterhead and logo, more ports, cost heads, currency rates,
 *               vessels, an NVOCC with contacts, service ports and lanes,
 *               commodity business ports, notification teams
 *   CRM         vendors, agents with expert areas and networks, a customer
 *               with an opening balance, customer groups, employee CV and
 *               salary, three more staff, local-sales meeting notes
 *   Admin       five roles with permission sets, every demo login given one,
 *               a per-user ALLOW and DENY
 *   Purchase    air, FCL and LCL rates (one a draft), port and CFS tariffs
 *   Sales       inquiry and lead follow-ups, trade lanes, an agent's quote
 *   CS          quotation follow-ups, departures and arrivals, a pre-alert
 *   Operation   VGMs, EGM copies, IGMs, a delivery order
 *   Documentation  two issued BLs (one collect, one prepaid), copy documents
 *   Accounts    banks and accounts, opening capital, seven months of expenses,
 *               transfers and other income, freight and other debit invoices
 *               (issued, part paid, paid, draft, cancelled), a credit invoice,
 *               money receipts, supplier payments, opening-balance settlements,
 *               TA/DA claims in every state, freight certificates
 *
 * Idempotent by skipping: each part looks for what it makes first, so a second
 * run, or a run after one that stopped partway, only fills in what is missing.
 * Nothing it sends can reach a real inbox — every address ends in .test.
 *
 *   API_URL        default http://localhost:4000. On a server, the workspace's
 *                  own address, e.g. https://demo.example.com — production
 *                  reads the workspace from the host name, not a header.
 *   TENANT_SLUG    default demo (development only: sent as X-Tenant-Slug)
 *   DEMO_USER      default superadmin
 *   DEMO_PASSWORD  default ChangeMe!2026
 */

import { deflateSync } from 'node:zlib';

const API = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const SLUG = process.env.TENANT_SLUG ?? process.env.DEMO_TENANT_SLUG ?? 'demo';
const USER = process.env.DEMO_USER ?? 'superadmin';
const PASS = process.env.DEMO_PASSWORD ?? 'ChangeMe!2026';

/** Every login this script makes signs in with this. */
const STAFF_PASSWORD = 'ChangeMe!2026';
/** demo-data.ts's agent login. */
const AGENT_USER = 'demo-agent';

let token = '';
const failures = [];

// ===================================================================== HTTP

class ApiError extends Error {
  constructor(method, path, status, body) {
    const err = body?.error;
    const fields = err?.fields === undefined ? '' : ` ${JSON.stringify(err.fields)}`;
    super(`${method} ${path} → ${status} ${err?.message ?? JSON.stringify(body).slice(0, 200)}${fields}`);
    this.status = status;
    this.body = body;
  }
}

async function call(method, path, body, as) {
  const headers = { 'X-Tenant-Slug': SLUG };
  const bearer = as ?? token;
  if (bearer !== '') headers.Authorization = `Bearer ${bearer}`;
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${API}/api/tenant${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  if (!res.ok || json?.success === false) throw new ApiError(method, path, res.status, json);
  return json.data;
}

const get = (p, as) => call('GET', p, undefined, as);
const post = (p, b, as) => call('POST', p, b ?? {}, as);
const put = (p, b, as) => call('PUT', p, b, as);
const patch = (p, b, as) => call('PATCH', p, b, as);

const qs = (params) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');

/** A list endpoint's first page of matches. */
const list = async (path, params = {}) => (await get(`${path}?${qs({ page: 1, limit: 100, ...params })}`)) ?? [];

/** One row by its exact code, through the list's own search. */
async function byCode(path, code, params = {}) {
  const rows = await list(path, { search: code, ...params });
  const row = rows.find((r) => r.code === code);
  if (row === undefined) throw new Error(`${code} not found on ${path} — run pnpm db:demo and db:demo:more first`);
  return row;
}

/** One row by its exact name, or undefined. */
async function byName(path, name, params = {}) {
  const rows = await list(path, { search: name, ...params });
  return rows.find((r) => r.name === name);
}

// ==================================================================== output

function say(label, detail) {
  console.log(`  ${String(label).padEnd(40)} ${detail}`);
}

function section(title) {
  console.log(`\n${title}`);
}

/** Runs one piece; a failure is reported and the rest carries on. */
async function step(label, fn) {
  try {
    const result = await fn();
    say(label, result ?? 'done');
    return result;
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
    say(label, `FAILED — ${error.message}`);
    return undefined;
  }
}

// ===================================================================== dates

const now = new Date();

/** YYYY-MM-DD, N days before today (negative: after). */
function iso(daysAgo) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

/** The given day of the month N months back, or undefined when that is still to come. */
function monthDay(monthsAgo, dayOfMonth) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, dayOfMonth, 9));
  return d > now ? undefined : d.toISOString().slice(0, 10);
}

const money = (n) => (Math.round(n * 100) / 100).toFixed(2);

// ===================================================================== files

/** A one-page PDF with the given lines, so uploaded documents open and read. */
function pdf(title, lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const text = [
    'BT /F1 18 Tf 56 780 Td',
    `(${esc(title)}) Tj`,
    '/F1 11 Tf 0 -30 Td',
    ...lines.flatMap((l) => [`(${esc(l)}) Tj`, '0 -16 Td']),
    '0 -24 Td (DEMO DOCUMENT - generated by scripts/demo-full.mjs) Tj',
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The demo letterhead's logo: a container end in the indigo of the product's
 * home screen, three stencilled bars and a lit corner casting — drawn here so
 * the repository carries no binary.
 */
function logoPng(size = 192) {
  const ink = [79, 70, 229];
  const light = [199, 210, 254];
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x += 1) {
      const m = size * 0.1;
      const inBox = x >= m && x < size - m && y >= m * 1.6 && y < size - m * 1.6;
      const bar = inBox && Math.floor((x - m) / (size * 0.16)) % 2 === 1 && y > size * 0.26 && y < size * 0.74;
      const corner = inBox && x < m + size * 0.1 && y < m * 1.6 + size * 0.1;
      const [r, g, b] = corner ? [245, 158, 11] : bar ? light : ink;
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = inBox ? 255 : 0;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function form(fields, file) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
  if (file !== undefined) f.append('file', new Blob([file.buffer], { type: file.type }), file.name);
  return f;
}

const pdfFile = (name, title, lines) => ({ buffer: pdf(title, lines), type: 'application/pdf', name });

// ================================================================ lookups

/** Ids the sections share, read once. */
const L = {};

async function lookups() {
  const currencies = await list('/setting/currencies');
  const currency = (iso3) => currencies.find((c) => c.currency.startsWith(iso3));
  L.bdt = currency('BDT');
  L.usd = currency('USD');
  L.eur = currency('EUR');

  L.units = await get('/setting/cost-heads/units');
  L.unit = (name) => L.units.find((u) => u.name === name)?.id;

  const ports = await list('/setting/ports', { limit: 100 });
  L.port = (code) => {
    const p = ports.find((r) => r.portCode === code);
    if (p === undefined) throw new Error(`port ${code} is not on the list`);
    return p.id;
  };
  L.refreshPorts = async () => {
    ports.splice(0, ports.length, ...(await list('/setting/ports', { limit: 100 })));
  };

  const carriers = await list('/setting/carriers', { limit: 100 });
  L.carrier = (name) => {
    const c = carriers.find((r) => r.name === name);
    if (c === undefined) throw new Error(`carrier ${name} is not on the list`);
    return c.id;
  };
  L.refreshCarriers = async () => {
    carriers.splice(0, carriers.length, ...(await list('/setting/carriers', { limit: 100 })));
  };

  L.sizes = await list('/setting/container-sizes');
  L.size = (code) => L.sizes.find((s) => s.code === code)?.id;
  L.tiers = await list('/setting/rate-tiers');
  L.goodsTypes = await list('/setting/goods-types');

  L.costHeads = async () => list('/setting/cost-heads', { limit: 100 });
}

/** A cost head's id by name, from the workspace's list (made in section 1). */
async function costHead(name) {
  const row = (await L.costHeads()).find((c) => c.name === name);
  if (row === undefined) throw new Error(`cost head ${name} is missing`);
  return row.id;
}

// ============================================================ 1. Setting

async function settings() {
  section('1. Setting');

  await step('Business profile (letterhead)', async () => {
    const bp = await get('/setting/business');
    if (bp.website !== '') return 'already filled in';
    await put('/setting/business', {
      businessName: bp.businessName,
      address: 'House 12, Road 7, Agrabad C/A\nChattogram 4100\nBangladesh',
      phone: '+880 31-2510 777, +880 1711-000 100',
      email: 'info@demofreight.test',
      website: 'www.demofreight.test',
      binNo: '000123456-0101',
      tinNo: '123456789012',
      tradeLicenceNo: 'TRAD/CTG/2026/004217',
    });
    return `${bp.businessName}, Agrabad, Chattogram`;
  });
  await step('Business logo', async () => {
    const bp = await get('/setting/business');
    if (bp.hasLogo) return 'already uploaded';
    await post('/setting/business/logo', form({}, { buffer: logoPng(), type: 'image/png', name: 'demo-logo.png' }));
    return 'uploaded';
  });

  const ports = [
    { name: 'Colombo', portCode: 'LKCMB', country: 'Sri Lanka', type: 'SEAPORT' },
    { name: 'Felixstowe', portCode: 'GBFXT', country: 'United Kingdom', type: 'SEAPORT' },
    { name: 'Los Angeles', portCode: 'USLAX', country: 'United States', type: 'SEAPORT' },
    { name: 'Frankfurt Airport', portCode: 'FRA', country: 'Germany', type: 'AIRPORT' },
    { name: 'Hong Kong Intl', portCode: 'HKG', country: 'Hong Kong SAR China', type: 'AIRPORT' },
  ];
  for (const p of ports) {
    await step(`Port ${p.portCode}`, async () => {
      const found = (await list('/setting/ports', { search: p.portCode })).find((r) => r.portCode === p.portCode);
      if (found !== undefined) return 'already there';
      const made = await post('/setting/ports', p);
      return `${made.code} ${p.name}`;
    });
  }
  await L.refreshPorts();

  const heads = [
    { name: 'Customs Clearance', category: 'SERVICE', unit: 'Document' },
    { name: 'Inland Trucking', category: 'SERVICE', unit: 'Trip' },
    { name: 'CFS Charge', category: 'SERVICE', unit: 'CBM' },
    { name: 'Seal Charge', category: 'SERVICE', unit: 'Container' },
    { name: 'BL Fee', category: 'SERVICE', unit: 'HBL' },
    { name: 'AWB Fee', category: 'SERVICE', unit: 'HAWB' },
    { name: 'Delivery Order Fee', category: 'SERVICE', unit: 'Document' },
    { name: 'Warehousing', category: 'SERVICE', unit: 'CBM' },
    { name: 'Courier Charge', category: 'ADMINISTRATIVE', unit: 'Document' },
  ];
  const existing = new Set((await L.costHeads()).map((c) => c.name));
  for (const h of heads) {
    await step(`Cost head ${h.name}`, async () => {
      if (existing.has(h.name)) return 'already there';
      const made = await post('/setting/cost-heads', { name: h.name, category: h.category, unitId: L.unit(h.unit) });
      return made.code;
    });
  }

  await step('Currency rates (USD, EUR)', async () => {
    const usdRates = await get(`/setting/currencies/${L.usd.id}/rates`);
    if ((usdRates?.rates ?? usdRates ?? []).length > 0) return 'already recorded';
    await post(`/setting/currencies/${L.usd.id}/rate`, { rate: '121.5000', effectiveFrom: iso(200) });
    await post(`/setting/currencies/${L.usd.id}/rate`, { rate: '122.2500', effectiveFrom: iso(45) });
    await post(`/setting/currencies/${L.eur.id}/rate`, { rate: '131.8000', effectiveFrom: iso(60) });
    return 'USD 121.50 → 122.25, EUR 131.80';
  });

  const vessels = [
    ['Maersk Karnaphuli', 'Maersk Line'],
    ['MSC Meghna', 'MSC'],
    ['CMA CGM Padma', 'CMA CGM'],
    ['Hapag Jamuna Express', 'Hapag-Lloyd'],
    ['Ever Sundarban', 'Evergreen Line'],
  ];
  for (const [name, carrier] of vessels) {
    await step(`Vessel ${name}`, async () => {
      if ((await byName('/setting/vessels', name)) !== undefined) return 'already there';
      const made = await post('/setting/vessels', { name, carrierId: L.carrier(carrier) });
      return made.code;
    });
  }

  await step('Carrier Bengal Bay Lines (NVOCC)', async () => {
    let carrier = await byName('/setting/carriers', 'Bengal Bay Lines');
    if (carrier !== undefined) return 'already there';
    const types = await get('/setting/carriers/types');
    carrier = await post('/setting/carriers', {
      name: 'Bengal Bay Lines',
      shortName: 'BBL',
      typeId: types.find((t) => t.name === 'NVOCC').id,
      officeAddress: 'Level 6, Chamber House, 38 Agrabad C/A, Chattogram',
    });
    await post(`/setting/carriers/${carrier.id}/pics`, {
      name: 'Rezaul Karim', department: 'Sales', designation: 'Sales Manager',
      telNo: '+880 31-2711 450', mobileNo: '+880 1819-445 120', email: 'rezaul@bengalbay.test', country: 'Bangladesh',
    });
    await post(`/setting/carriers/${carrier.id}/pics`, {
      name: 'Tasnim Hossain', department: 'Documentation', designation: 'Documentation Executive',
      mobileNo: '+880 1714-220 981', email: 'docs@bengalbay.test', country: 'Bangladesh',
    });
    for (const code of ['BDCGP', 'SGSIN', 'LKCMB', 'MYPKG']) {
      await post(`/setting/carriers/${carrier.id}/service-ports`, { portId: L.port(code) });
    }
    await post(`/setting/carriers/${carrier.id}/port-pairs`, {
      polId: L.port('BDCGP'), podId: L.port('SGSIN'), lowPricePosition: '1', servicePosition: '2',
      remarks: 'Weekly feeder, Sunday cut-off.',
    });
    await post(`/setting/carriers/${carrier.id}/port-pairs`, {
      polId: L.port('BDCGP'), podId: L.port('LKCMB'), lowPricePosition: '2', servicePosition: '1',
      remarks: 'Fastest to Colombo for mainline connections.',
    });
    await L.refreshCarriers();
    return `${carrier.code}, 2 contacts, 4 service ports, 2 lanes`;
  });

  await step('Commodity business ports (Garments)', async () => {
    const sector = (await list('/setting/commodity-categories', { search: 'Garments' })).find((s) =>
      s.name.startsWith('Garments'),
    );
    if (sector === undefined) throw new Error('the Garments & Textiles category is missing');
    const have = await get(`/setting/commodity-categories/${sector.id}/business-ports`);
    if ((have?.rows ?? have ?? []).length > 0) return 'already set';
    await post(`/setting/commodity-categories/${sector.id}/business-ports`, {
      polIds: [L.port('BDCGP')],
      podIds: [L.port('DEHAM'), L.port('NLRTM'), L.port('USNYC'), L.port('GBFXT')],
    });
    return 'Chattogram → Hamburg, Rotterdam, New York, Felixstowe';
  });

  await step('Notification settings', async () => {
    const current = await get('/setting/notifications');
    if ((current?.priceTeamEmails ?? '') !== '') return 'already set';
    await put('/setting/notifications', {
      priceTeamEmails: 'pricing@demofreight.test, rates@demofreight.test',
      signatureBlock: 'Best regards,\nPricing Desk\nDemo Freight Ltd\n+880 31-2510 777',
      quotationNotes:
        'Rates are subject to space and equipment availability.\nLocal charges at destination are for the consignee’s account.',
    });
    await put('/setting/notifications/teams', {
      sendAsTeam: true,
      teams: [
        { team: 'PRICE', senderEmail: 'pricing@demofreight.test', replyTo: 'pricing@demofreight.test', signature: 'Pricing Desk — Demo Freight Ltd' },
        { team: 'CS_DOC', senderEmail: 'cs@demofreight.test', replyTo: 'cs@demofreight.test', signature: 'Customer Service & Documentation — Demo Freight Ltd' },
        { team: 'OPS', senderEmail: 'ops@demofreight.test', replyTo: 'ops@demofreight.test', signature: 'Operations — Demo Freight Ltd' },
        { team: 'ACCOUNTS', senderEmail: 'accounts@demofreight.test', replyTo: 'accounts@demofreight.test', signature: 'Accounts — Demo Freight Ltd' },
        { team: 'SALES', senderEmail: 'sales@demofreight.test', replyTo: 'sales@demofreight.test', signature: 'Sales — Demo Freight Ltd' },
      ],
    });
    return 'price team, five team senders';
  });
}

// ================================================================ 2. CRM

async function crm() {
  section('2. CRM');

  const types = await get('/crm/vendors/types');
  const vendorType = (name) => types.find((t) => t.name === name).id;
  const vendors = [
    {
      name: 'Chattogram C&F Services', shortName: 'CCFS', type: 'C&F Agent', country: 'Bangladesh',
      address: 'Customs House Road, Chattogram 4100', serviceDescription: 'Customs clearance at Chattogram port and ICD.',
      tinNo: '455120998811', vatNo: '001122334-0102', weOwe: '45000', pic: ['Abul Hossain', 'abul@ctgcnf.test'],
    },
    {
      name: 'Padma Transport & Logistics', shortName: 'PTL', type: 'Trucking Company', country: 'Bangladesh',
      address: 'Dhaka–Chattogram Highway, Kanchpur, Narayanganj', serviceDescription: 'Covered vans and prime movers, Dhaka–Chattogram.',
      tinNo: '455120998822', pic: ['Monir Uddin', 'dispatch@padmatransport.test'],
    },
    {
      name: 'Savar Bonded Warehouse', shortName: 'SBW', type: 'Warehouse', country: 'Bangladesh',
      address: 'Plot 3, Hemayetpur, Savar, Dhaka', serviceDescription: 'Bonded storage and cross-docking near Dhaka EPZ.',
      pic: ['Sabina Yasmin', 'store@savarbonded.test'],
    },
    {
      name: 'Bay Consolidators Ltd', shortName: 'BCL', type: 'LCL', country: 'Bangladesh',
      address: 'Sk. Mujib Road, Agrabad, Chattogram', serviceDescription: 'Weekly LCL consolidation to Singapore and Colombo.',
      pic: ['Imran Chowdhury', 'lcl@bayconsol.test'],
    },
  ];
  for (const v of vendors) {
    await step(`Vendor ${v.name}`, async () => {
      if ((await byName('/crm/vendors', v.name)) !== undefined) return 'already there';
      const made = await post('/crm/vendors', {
        name: v.name, shortName: v.shortName, country: v.country, address: v.address,
        serviceDescription: v.serviceDescription, vendorTypeId: vendorType(v.type),
        bankDetails: 'Dutch-Bangla Bank PLC, Agrabad Branch, A/C 1121100045678',
        tinNo: v.tinNo ?? '', vatNo: v.vatNo ?? '',
        weOwe: v.weOwe ?? '', vendorOwe: '', openingCurrencyId: v.weOwe === undefined ? '' : L.bdt.id,
      });
      await post(`/crm/vendors/${made.id}/pics`, {
        name: v.pic[0], department: 'Operations', designation: 'Manager', mobile: '+880 1711-330 220', email: v.pic[1],
      });
      return `${made.code}${v.weOwe === undefined ? '' : `, we owe them BDT ${v.weOwe} (opening)`}`;
    });
  }

  const options = await get('/crm/agents/options');
  const pick = (rows, names) => rows.filter((r) => names.includes(r.name)).map((r) => r.id);
  const agents = [
    {
      name: 'Hanseatic Cargo GmbH', shortName: 'HCG', country: 'Germany', address: 'Am Sandtorkai 41, 20457 Hamburg',
      agentType: 'EXCLUSIVE', expert: ['Sea-FCL', 'Sea-LCL', 'Customs Clearance', 'Door 2 Door'], ports: ['DEHAM', 'NLRTM'],
      networks: ['WCA'], agentOwe: '', weOwe: '', pic: ['Jonas Weber', 'jonas.weber@hanseatic-cargo.test', 'Import Manager'],
      delivery: 'Hanseatic Cargo GmbH\nAm Sandtorkai 41, 20457 Hamburg, Germany\nTel +49 40 300 5500',
    },
    {
      name: 'Lion City Logistics Pte Ltd', shortName: 'LCL-SG', country: 'Singapore', address: '20 Changi South Lane, Singapore 486123',
      agentType: 'GENERAL', expert: ['Air-General', 'Sea-LCL', 'SCM'], ports: ['SGSIN', 'SIN'],
      networks: ['JCtrans', 'GLA'], agentOwe: '1850', weOwe: '', pic: ['Melissa Tan', 'melissa@lioncitylog.test', 'Business Development'],
      delivery: 'Lion City Logistics Pte Ltd\n20 Changi South Lane, Singapore 486123',
    },
  ];
  for (const a of agents) {
    await step(`Agent ${a.name}`, async () => {
      if ((await byName('/crm/agents', a.name)) !== undefined) return 'already there';
      const made = await post('/crm/agents', {
        name: a.name, shortName: a.shortName, country: a.country, address: a.address,
        deliveryAgentDetails: a.delivery, note: 'Demo agent — partner since 2024.', agentType: a.agentType,
        expertAreaIds: pick(options.expertAreas, a.expert),
        portCoverageIds: a.ports.map((c) => L.port(c)),
        networkIds: pick(options.networks, a.networks),
        weOwe: a.weOwe, agentOwe: a.agentOwe, openingCurrencyId: a.agentOwe === '' ? '' : L.usd.id,
      });
      await post(`/crm/agents/${made.id}/pics`, {
        name: a.pic[0], department: 'Operations', designation: a.pic[2], mobile: '+49 170 555 0101', email: a.pic[1],
      });
      return `${made.code}, ${a.expert.length} expert areas, ${a.ports.length} ports`;
    });
  }

  await step('Customer Narayanganj Knit Fashions', async () => {
    if ((await byName('/crm/customers', 'Narayanganj Knit Fashions')) !== undefined) return 'already there';
    const sectors = await get('/crm/customers/sectors');
    const salesmen = await get('/crm/customers/salesmen');
    const made = await post('/crm/customers', {
      name: 'Narayanganj Knit Fashions', country: 'Bangladesh', address: 'BSCIC Industrial Area, Fatullah, Narayanganj',
      customerType: 'EXPORTER', businessArea: 'BOTH',
      industrySectorId: (sectors.find((s) => s.name.startsWith('Garments')) ?? sectors[0]).id,
      exSeaVolumeTeuMonth: '14', exAirVolumeKgMonth: '800', imSeaVolumeTeuMonth: '3', imAirVolumeKgMonth: '',
      weOwe: '', customerOwe: '185000', openingCurrencyId: L.bdt.id,
      notes: 'Moved to us from another forwarder in October. Carried an unpaid balance across.',
      salesmanId: (salesmen.find((s) => s.name === 'Nasir Ahmed') ?? salesmen[0]).id,
    });
    await post(`/crm/customers/${made.id}/pics`, {
      name: 'Rashed Mahmud', department: 'Commercial', designation: 'GM Commercial', mobile: '+880 1713-450 777', email: 'rashed@nkfashions.test',
    });
    await post(`/crm/customers/${made.id}/pics`, {
      name: 'Lima Akter', department: 'Shipping', designation: 'Shipping Executive', mobile: '+880 1914-002 334', email: 'shipping@nkfashions.test',
    });
    return `${made.code}, owes BDT 185,000 (opening)`;
  });

  await step('Customer groups', async () => {
    const groups = await list('/crm/customer-groups');
    // The options read "Name (CODE)", so match on the name before the code.
    const customers = await get('/crm/customer-groups/customers');
    const nameOf = (label) => label.replace(/\s*\([^)]*\)$/, '');
    const ids = (names) => customers.filter((c) => names.includes(nameOf(c.name))).map((c) => c.id);
    const wanted = [
      ['Key accounts — garments', ['Dhaka Apparels Ltd', 'Chittagong Knitwear', 'Jamuna Textiles', 'ABC Apparels Ltd', 'Rahman Garments Ltd', 'Narayanganj Knit Fashions']],
      ['Pharma & food', ['Padma Pharmaceuticals', 'Sundarban Foods', 'Karnaphuli Exports']],
      ['Importers', ['Lalbagh Trading Co.', 'Ashulia Machinery Ltd']],
    ];
    let made = 0;
    for (const [name, members] of wanted) {
      if (groups.some((g) => g.name === name)) continue;
      const customerIds = ids(members);
      if (customerIds.length === 0) continue;
      await post('/crm/customer-groups', { name, customerIds });
      made += 1;
    }
    return made === 0 ? 'already there' : `${made} groups`;
  });

  const people = [
    { code: 'DEMO-EMP-1', father: 'Abdul Ahmed', mother: 'Rokeya Begum', dob: '1989-03-14', basic: 42000 },
    { code: 'DEMO-EMP-2', father: 'Shafiqul Islam', mother: 'Nazma Islam', dob: '1994-07-22', basic: 32000 },
    { code: 'DEMO-EMP-3', father: 'Mizanur Hasan', mother: 'Salma Hasan', dob: '1996-11-02', basic: 28000 },
    { code: 'DEMO-EMP-4', father: 'Habibur Chowdhury', mother: 'Ferdousi Chowdhury', dob: '1984-01-09', basic: 65000 },
  ];
  for (const p of people) {
    await step(`CV and salary ${p.code}`, async () => {
      const emp = await byCode('/crm/employees', p.code);
      const cv = await get(`/crm/employees/${emp.id}/cv`);
      if ((cv?.fatherName ?? '') !== '') return 'already there';
      await put(`/crm/employees/${emp.id}/cv`, {
        presentAddress: 'Flat 4B, House 21, Road 3, Dhanmondi, Dhaka',
        permanentAddress: 'Village Char Ishwardi, Upazila Sadar, Pabna',
        qualification: 'MBA (Marketing), University of Dhaka; BBA, North South University',
        fatherName: p.father, motherName: p.mother,
        siblingName: 'Sumaiya ' + p.father.split(' ').pop(), siblingMobile: '+880 1555-012 345',
        dateOfBirth: p.dob,
        reference1: 'Md. Kamal Uddin, Director, Bangladesh Freight Forwarders Association — +880 1711-555 000',
        reference2: 'Dr. Farida Yasmin, Professor, University of Dhaka — +880 1819-666 111',
      });
      await put(`/crm/employees/${emp.id}/salary`, {
        basicSalary: String(p.basic), homeRent: String(p.basic * 0.5), medical: '3000', mobileBill: '1500',
        insurance: '1200', incentive: p.code === 'DEMO-EMP-3' ? '' : '5000',
      });
      return `${emp.name}, gross on the Salary screen`;
    });
  }

  const newStaff = [
    { name: 'Sharmin Akter', department: 'Accounts', designation: 'Accounts Officer', mobile: '+880 1711-220 455', email: 'sharmin@demofreight.test' },
    { name: 'Mahbub Alam', department: 'Operations', designation: 'Operations Executive', mobile: '+880 1711-220 466', email: 'mahbub@demofreight.test' },
    { name: 'Kamrul Hasan', department: 'Documentation', designation: 'Documentation Officer', mobile: '+880 1711-220 477', email: 'kamrul@demofreight.test' },
    { name: 'Ayesha Siddiqua', department: 'Management', designation: 'Director', mobile: '+880 1711-220 488', email: 'ayesha@demofreight.test' },
  ];
  for (const s of newStaff) {
    await step(`Employee ${s.name}`, async () => {
      if ((await byName('/crm/employees', s.name)) !== undefined) return 'already there';
      const made = await post('/crm/employees', {
        name: s.name, country: 'Bangladesh', department: s.department, designation: s.designation,
        joiningDate: iso(400), officeMobile: s.mobile, personalEmail: s.email, qualification: 'B.Com, National University',
        incentivePercentage: '',
      });
      return made.code;
    });
  }

  await step('Local sales meeting notes', async () => {
    const meetings = [
      ['Dhaka Apparels Ltd', 3, 'Quarterly review with the merchandising team. Volumes to Hamburg up 20% next season.', 'A Singapore NVOCC is offering USD 50 less on 40HC to Hamburg.', 'Two extra 40HC a month from February.'],
      ['Jamuna Textiles', 11, 'Visited the factory in Narayanganj. They want a door pick-up and a single invoice for freight and C&F.', 'Using a local C&F agent separately today.', 'Bundle C&F with freight — about BDT 2 lakh a month.'],
      ['Padma Pharmaceuticals', 18, 'Air shipments to Dubai need temperature logging; asked for our SOP.', '', 'Monthly 500 kg to Dubai, possibly Riyadh.'],
      ['Narayanganj Knit Fashions', 25, 'Settled the opening balance plan: half now, half by month end.', 'Their old forwarder still holds one BL.', 'Full switch of 14 TEU/month if the first three go well.'],
    ];
    const customers = await list('/crm/customers', { limit: 100 });
    let made = 0;
    for (const [name, ago, summary, competitor, possibility] of meetings) {
      const c = customers.find((r) => r.name === name);
      if (c === undefined) continue;
      const done = await get(`/sales/local-sales/${c.id}/activities?page=1&limit=5`);
      if ((done?.activities ?? done ?? []).length > 0) continue;
      const pics = await get(`/crm/customers/${c.id}/pics?page=1&limit=5`);
      await post(`/sales/local-sales/${c.id}/activities`, {
        activityAt: `${iso(ago)}T10:30:00+06:00`,
        customerPicId: (pics?.[0]?.id ?? '') || null,
        meetingSummary: summary,
        nextFollowupDate: iso(ago - 14),
        competitorAnalysis: competitor,
        businessPossibility: possibility,
      });
      made += 1;
    }
    return made === 0 ? 'already there' : `${made} meetings`;
  });
}

// =============================================================== 3. Admin

async function admin() {
  section('3. Admin — roles, logins, overrides');

  const roles = await get('/admin/roles');
  const superRole = roles.find((r) => r.name === 'Superadmin') ?? [...roles].sort((a, b) => b.permissionCount - a.permissionCount)[0];
  const all = (await get(`/admin/roles/${superRole.id}/permissions`)).keys;
  // Staff roles never carry the portals' modules (AGENT., CUSTOMER.).
  const staff = all.filter((k) => !k.startsWith('AGENT.') && !k.startsWith('CUSTOMER.'));
  const has = (...prefixes) => staff.filter((k) => prefixes.some((p) => k.startsWith(p)));
  const views = (...prefixes) => has(...prefixes).filter((k) => k.endsWith('.VIEW') || k.endsWith('.EXPORT'));

  const wanted = [
    {
      name: 'Sales Executive',
      description: 'Leads, inquiries and quotations; customers; reads the price lists.',
      keys: [
        ...has('SALES.', 'CUSTOMER_SERVICE.QUOTATION.', 'CRM.CUSTOMER.'),
        ...views('PURCHASE.PRICE_LIST_', 'CUSTOMER_SERVICE.CARGO_BOOKING.', 'REPORT.'),
      ],
    },
    {
      name: 'Customer Service',
      description: 'Bookings through to the bill of lading.',
      keys: [
        ...has('CUSTOMER_SERVICE.', 'DOCUMENTATION.'),
        ...views('SALES.INQUIRY.', 'CRM.', 'PURCHASE.PRICE_LIST_', 'OPERATION.', 'SETTING.'),
      ],
    },
    {
      name: 'Operations',
      description: 'Cargo receipt to delivery order, and the vessels they sail on.',
      keys: [
        ...has('OPERATION.', 'CUSTOMER_SERVICE.DEPART_ARRIVE.', 'SETTING.VESSEL.'),
        ...views('CUSTOMER_SERVICE.', 'DOCUMENTATION.SHIPMENT_ADVISE.', 'CRM.CUSTOMER.', 'CRM.AGENT.', 'SETTING.'),
      ],
    },
    {
      name: 'Accounts',
      description: 'Invoices, receipts, payments, vouchers and statements.',
      keys: [
        ...has('ACCOUNTS.', 'CRM.VENDOR.'),
        ...views('CRM.', 'CUSTOMER_SERVICE.CARGO_BOOKING.', 'REPORT.', 'SETTING.CURRENCY.', 'SETTING.COST_HEAD.'),
      ],
    },
    {
      name: 'Management (view only)',
      description: 'Sees every screen and exports; changes nothing.',
      keys: views(''),
    },
  ];
  const roleId = {};
  for (const r of wanted) {
    await step(`Role ${r.name}`, async () => {
      const found = roles.find((x) => x.name === r.name);
      if (found !== undefined) {
        roleId[r.name] = found.id;
        return 'already there';
      }
      const made = await post('/admin/roles', { name: r.name, description: r.description });
      const keys = [...new Set(r.keys)];
      await put(`/admin/roles/${made.id}/permissions`, { keys });
      roleId[r.name] = made.id;
      return `${made.code}, ${keys.length} permissions`;
    });
  }

  const users = await list('/crm/users', { limit: 100 });
  const employees = await list('/crm/employees', { limit: 100 });
  const logins = [
    { employee: 'Nasir Ahmed', username: 'demo-nasir', role: 'Sales Executive' },
    { employee: 'Farhana Islam', username: 'demo-farhana', role: 'Sales Executive' },
    { employee: 'Tanvir Chowdhury', username: 'demo-tanvir', role: 'Sales Executive' },
    { employee: 'Rakib Hasan', username: 'demo-rakib', role: 'Customer Service' },
    { employee: 'Sharmin Akter', username: 'demo-sharmin', role: 'Accounts' },
    { employee: 'Mahbub Alam', username: 'demo-mahbub', role: 'Operations' },
    { employee: 'Kamrul Hasan', username: 'demo-kamrul', role: 'Customer Service' },
    { employee: 'Ayesha Siddiqua', username: 'demo-ayesha', role: 'Management (view only)' },
  ];
  for (const l of logins) {
    await step(`Login ${l.username}`, async () => {
      const emp = employees.find((e) => e.name === l.employee);
      if (emp === undefined) throw new Error(`no employee ${l.employee}`);
      const user = users.find((u) => u.username === l.username);
      const wantRole = roleId[l.role];
      if (wantRole === undefined) throw new Error(`role ${l.role} was not made`);
      if (user === undefined) {
        await post('/crm/users', {
          userType: 'EMPLOYEE', employeeId: emp.id, username: l.username, email: `${l.username.slice(5)}@demofreight.test`,
          password: STAFF_PASSWORD, roleId: wantRole, isSuperadmin: false,
        });
        return `made, role ${l.role}`;
      }
      if (user.roleId === wantRole) return `already ${l.role}`;
      await patch(`/crm/users/${user.id}`, {
        userType: 'EMPLOYEE', employeeId: emp.id, username: user.username, email: user.email, roleId: wantRole, isSuperadmin: false,
      });
      return `role ${l.role}`;
    });
  }

  await step('Per-user override (demo-farhana)', async () => {
    const user = (await list('/crm/users', { search: 'demo-farhana' })).find((u) => u.username === 'demo-farhana');
    const current = await get(`/admin/users/${user.id}/permissions`);
    if ((current.overrides ?? []).length > 0) return 'already set';
    await put(`/admin/users/${user.id}/permissions`, {
      overrides: [
        { key: 'ACCOUNTS.DEBIT_INVOICE.VIEW', effect: 'ALLOW' },
        { key: 'ACCOUNTS.RECEIVABLE_PAYABLE.VIEW', effect: 'ALLOW' },
        { key: 'SALES.INQUIRY.EXPORT', effect: 'DENY' },
      ],
    });
    return 'ALLOW Debit Invoice + Receivable view, DENY Inquiry export';
  });
}

// ============================================================ 4. Purchase

async function purchase() {
  section('4. Purchase — rates and tariffs');

  const tier = (code) => {
    const t = L.tiers.find((r) => r.code === code);
    if (t === undefined) throw new Error(`rate tier ${code} is missing`);
    return t.id;
  };
  const goods = (name) => (L.goodsTypes.find((g) => g.name === name) ?? L.goodsTypes[0]).id;
  const vendor = async (name) => (await byName('/crm/vendors', name))?.id;

  const rates = [
    {
      label: 'Air DAC → DXB (Emirates SkyCargo)', mode: 'AIR', pol: 'DAC', pod: 'DXB', carrier: 'Emirates SkyCargo',
      currency: L.usd.id, route: 'Direct', transit: '1', free: '', status: 'PUBLISHED', goods: 'Non-Textile',
      lines: [['AIR-100', '3.10', '0.40'], ['AIR-300', '2.95', '0.35'], ['AIR-500', '2.80', '0.30'], ['AIR-1000', '2.65', '0.25']],
      charges: [['AWB Fee', 'POL', '25']],
    },
    {
      label: 'Air DAC → FRA (Turkish Cargo)', mode: 'AIR', pol: 'DAC', pod: 'FRA', carrier: 'Turkish Cargo',
      currency: L.usd.id, route: 'via Istanbul', transit: '2', free: '', status: 'PUBLISHED', goods: 'Textile',
      lines: [['AIR-100', '3.85', '0.45'], ['AIR-300', '3.60', '0.40'], ['AIR-500', '3.40', '0.35'], ['AIR-1000', '3.20', '0.30']],
      charges: [['AWB Fee', 'POL', '25']],
    },
    {
      label: 'FCL CGP → RTM (Hapag-Lloyd)', mode: 'SEA_FCL', pol: 'BDCGP', pod: 'NLRTM', carrier: 'Hapag-Lloyd',
      currency: L.usd.id, route: 'via Colombo', transit: '28', free: '14', status: 'PUBLISHED', goods: 'Textile',
      lines: [['FCL-20STD', '1450', '150'], ['FCL-40STD', '2350', '200'], ['FCL-40HC', '2450', '200'], ['FCL-45FT', '2900', '250']],
      charges: [['Seal Charge', 'POL', '10'], ['BL Fee', 'POL', '35']],
    },
    {
      label: 'FCL CGP → NYC (MSC) — draft', mode: 'SEA_FCL', pol: 'BDCGP', pod: 'USNYC', carrier: 'MSC',
      currency: L.usd.id, route: 'via Colombo and Algeciras', transit: '42', free: '10', status: 'DRAFT', goods: 'Textile',
      lines: [['FCL-20STD', '2950', '250'], ['FCL-40HC', '4100', '300']],
      charges: [],
    },
    {
      label: 'LCL CGP → SIN (Bay Consolidators)', mode: 'SEA_LCL', pol: 'BDCGP', pod: 'SGSIN', carrier: 'Bengal Bay Lines',
      vendor: 'Bay Consolidators Ltd', currency: L.usd.id, route: 'Direct feeder', transit: '9', free: '7', status: 'PUBLISHED', goods: 'Non-Textile',
      lines: [['LCL-0-5', '38', '8'], ['LCL-5-10', '34', '7'], ['LCL-10-15', '30', '6'], ['LCL-15PLUS', '27', '5']],
      charges: [['CFS Charge', 'POL', '12']],
    },
  ];
  for (const r of rates) {
    await step(`Rate ${r.label}`, async () => {
      const mine = await list('/purchase/rates', { mode: r.mode, limit: 100 });
      const pol = L.port(r.pol);
      const pod = L.port(r.pod);
      const carrierId = L.carrier(r.carrier);
      if (mine.some((x) => String(x.polId) === pol && String(x.podId) === pod && String(x.carrierId) === carrierId)) {
        return 'already there';
      }
      const vendorId = r.vendor === undefined ? undefined : await vendor(r.vendor);
      const localCharges = [];
      for (const [head, side, amount] of r.charges) {
        localCharges.push({ costHeadId: await costHead(head), side, containerSizeId: '', amount, currencyId: r.currency });
      }
      const made = await post('/purchase/rates', {
        mode: r.mode, polId: pol, podId: pod, carrierId, goodsTypeId: goods(r.goods),
        purchaseSourceType: vendorId === undefined ? 'CARRIER' : 'VENDOR',
        purchaseCarrierId: vendorId === undefined ? carrierId : '', purchaseVendorId: vendorId ?? '', purchaseAgentId: '',
        currencyId: r.currency, validFrom: iso(15), validTo: iso(-45),
        route: r.route, transitDays: r.transit, freeDays: r.free, remarks: 'Demo rate (demo-full.mjs).', status: r.status,
        lines: r.lines.map(([code, buy, profit]) => ({ tierId: tier(code), buyPrice: buy, profitType: 'FLAT', profitValue: profit, minCharge: '' })),
        localCharges,
      });
      return `${made.code} ${r.status.toLowerCase()}`;
    });
  }

  await step('Tariffs (port and CFS, Chattogram)', async () => {
    const existing = await list('/purchase/tariffs');
    if (existing.length > 0) return 'already there';
    const c = L.unit('Container');
    await post('/purchase/tariffs', {
      polId: L.port('BDCGP'), movementType: 'OUTBOUND', tariffType: 'PORT_TARIFF',
      lines: [
        { costHeadId: await costHead('Terminal Handling'), containerSizeId: L.size('20STD'), costUnitId: c, unitPrice: '9500', currencyId: L.bdt.id },
        { costHeadId: await costHead('Terminal Handling'), containerSizeId: L.size('40HC'), costUnitId: c, unitPrice: '14250', currencyId: L.bdt.id },
        { costHeadId: await costHead('Seal Charge'), containerSizeId: null, costUnitId: c, unitPrice: '1200', currencyId: L.bdt.id },
        { costHeadId: await costHead('BL Fee'), containerSizeId: null, costUnitId: L.unit('HBL'), unitPrice: '3500', currencyId: L.bdt.id },
      ],
    });
    await post('/purchase/tariffs', {
      polId: L.port('BDCGP'), movementType: 'INBOUND', tariffType: 'CFS_CHARGE',
      lines: [
        { costHeadId: await costHead('CFS Charge'), containerSizeId: null, costUnitId: L.unit('CBM'), unitPrice: '850', currencyId: L.bdt.id },
        { costHeadId: await costHead('Delivery Order Fee'), containerSizeId: null, costUnitId: L.unit('Document'), unitPrice: '2500', currencyId: L.bdt.id },
      ],
    });
    return 'outbound port tariff, inbound CFS charges';
  });
}

// =============================================================== 5. Sales

async function sales() {
  section('5. Sales & Marketing');

  const inquiryFollowups = [
    ['DEMO-INQ-1', 'CALL', 'Export Manager', 'Asked for a 40HC rate via Colombo as well as direct.', -2],
    ['DEMO-INQ-3', 'EMAIL', 'Merchandiser', 'Sent consol box options; customer comparing with a co-loader.', 1],
    ['DEMO-INQ-8', 'WHATSAPP', 'Export Manager', 'Shipment pushed by two weeks — buyer delayed the LC.', -5],
    ['DEMO-INQ-2', 'VISIT', 'Director', 'Met at the factory. Quotation accepted in principle, awaiting PO.', 3],
  ];
  for (const [code, mode, person, notes, next] of inquiryFollowups) {
    await step(`Follow-up on ${code}`, async () => {
      const inq = await byCode('/sales/inquiries', code, { scope: 'ALL' });
      const have = await get(`/sales/inquiries/${inq.id}/followups`);
      if ((have ?? []).length > 0) return 'already there';
      await post(`/sales/inquiries/${inq.id}/followups`, {
        followupDate: iso(1), contactMode: mode, contactPerson: person, notes, nextFollowupDate: iso(next),
      });
      return `${mode.toLowerCase()}, next ${iso(next)}`;
    });
  }

  const leadFollowups = [
    ['DEMO-LED-1', 'CALL', 'Introduced our Hamburg service; they ship 4 x 40HC a month.', 'Interested; wants a rate sheet.', 'Send the Hamburg rate sheet', '1350', 'Price must beat the incumbent by USD 50.', -2],
    ['DEMO-LED-2', 'VISIT', 'Visited the tea garden office in Sylhet.', 'Qualified — monthly 6 TEU.', 'Quote FOB Chattogram to Hamburg', '1400', 'Need 21 free days at destination.', 0],
    ['DEMO-LED-3', 'EMAIL', 'Sent the Singapore quote with two routings.', 'Reviewing with the buyer.', 'Call after the buyer meeting', '650', '', 2],
    ['DEMO-LED-4', 'WHATSAPP', 'Discussed reefer space for frozen goods.', 'Negotiating free time.', 'Confirm reefer plug availability', '900', 'Wants 10 days plug-in free.', -5],
  ];
  for (const [code, mode, notes, outcome, nextAction, target, objections, next] of leadFollowups) {
    await step(`Lead follow-up on ${code}`, async () => {
      const lead = await byCode('/sales/leads', code);
      const have = await get(`/sales/leads/${lead.id}/followups`);
      if ((have?.followups ?? []).length > 0) return 'already there';
      await post(`/sales/leads/${lead.id}/followups`, {
        followupDate: iso(3), contactMode: mode, contactPerson: 'Export Manager', notes, outcome, nextAction,
        targetRate: target, objections, nextFollowupDate: iso(next),
      });
      return `${mode.toLowerCase()}, next ${iso(next)}`;
    });
  }

  await step('Trade lanes (Business Matrix)', async () => {
    const lanes = await list('/sales/business-matrix');
    if (lanes.length > 0) return 'already there';
    await post('/sales/business-matrix', {
      name: 'North Europe', movementType: 'OUTBOUND', portId: L.port('BDCGP'),
      portIds: [L.port('DEHAM'), L.port('NLRTM'), L.port('GBFXT')],
    });
    await post('/sales/business-matrix', {
      name: 'Far East imports', movementType: 'INBOUND', portId: L.port('BDCGP'),
      portIds: [L.port('CNSHA'), L.port('CNNGB'), L.port('SGSIN')],
    });
    await post('/sales/business-matrix', {
      name: 'Gulf air', movementType: 'OUTBOUND', portId: L.port('DAC'), portIds: [L.port('DXB')],
    });
    return '3 lanes';
  });

  await step('Agent quote on DEMO-MORE-INQ-A1', async () => {
    const login = await post('/auth/login', { username: AGENT_USER, password: STAFF_PASSWORD }, '');
    const agentToken = login.accessToken;
    const mine = await get('/agent/inquiries?page=1&limit=50', agentToken);
    const inquiry = (mine ?? []).find((r) => r.code === 'DEMO-MORE-INQ-A1');
    if (inquiry === undefined) throw new Error('DEMO-MORE-INQ-A1 is not shared with the agent — run pnpm db:demo:more');
    if (inquiry.quote !== null && inquiry.quote !== undefined) return 'already quoted';
    const freight = await costHead('Ocean Freight');
    const thc = await costHead('Terminal Handling');
    await post(
      `/agent/inquiries/${inquiry.id}/quote`,
      {
        options: [
          {
            carrierId: L.carrier('CMA CGM'), transitDays: 16, via: 'Colombo', podFreeDays: 14,
            validUntil: iso(-20), etd: iso(-6), eta: iso(-22), remarks: 'Weekly service, Friday ETD Jebel Ali.',
            lines: [
              { costHeadId: freight, containerSizeId: L.size('40HC'), costUnitId: L.unit('Container'), quantity: '1', unitPrice: '1650', currencyId: L.usd.id, remarks: '' },
              { costHeadId: thc, containerSizeId: L.size('40HC'), costUnitId: L.unit('Container'), quantity: '1', unitPrice: '280', currencyId: L.usd.id, remarks: 'Origin THC' },
            ],
          },
          {
            carrierId: L.carrier('MSC'), transitDays: 13, via: '', podFreeDays: 10,
            validUntil: iso(-20), etd: iso(-9), eta: iso(-22), remarks: 'Direct call, limited space.',
            lines: [
              { costHeadId: freight, containerSizeId: L.size('40HC'), costUnitId: L.unit('Container'), quantity: '1', unitPrice: '1890', currencyId: L.usd.id, remarks: '' },
            ],
          },
        ],
      },
      agentToken,
    );
    const staffInq = await byCode('/sales/inquiries', 'DEMO-MORE-INQ-A1', { scope: 'ALL' });
    const quotes = await get(`/sales/inquiries/${staffInq.id}/agent-quotes`);
    const quote = (quotes?.quotes ?? quotes ?? [])[0];
    if (quote !== undefined) {
      await post(`/sales/inquiries/${staffInq.id}/agent-quotes/${quote.id}/comments`, {
        body: 'Thanks Yousef — can you hold the CMA option until Thursday? Customer is deciding.',
      });
      await post(`/sales/inquiries/${staffInq.id}/agent-quotes/${quote.id}/shortlist`, { shortlisted: true });
    }
    return 'two options from Gulf Freight Partners, shortlisted';
  });
}

// ===================================================== 6. Customer Service

async function customerService() {
  section('6. Customer Service');

  for (const code of ['DEMO-QTN-1', 'DEMO-QTN-2']) {
    await step(`Quotation follow-up on ${code}`, async () => {
      const q = await byCode('/cs/quotations', code);
      const have = await get(`/cs/quotations/${q.id}/followups`);
      if ((have ?? []).length > 0) return 'already there';
      await post(`/cs/quotations/${q.id}/followups`, {
        followupDate: iso(2), contactMode: 'CALL', contactPerson: 'Export Manager',
        notes: 'Customer confirmed receipt; comparing with last month’s rate.', nextFollowupDate: iso(-3),
      });
      return 'call logged';
    });
  }

  /*
   * Departures and arrivals, at the date each list itself plans — except one,
   * a day late with the reason the customer is told.
   */
  const milestone = async (code, kind, late) => {
    const booking = await byCode('/cs/bookings', code, { scope: 'ALL' });
    const rows = await list('/cs/depart-arrive', { kind, view: 'ALL', shipmentType: booking.shipmentType, search: code });
    const row = rows.find((r) => r.bookingCode === code);
    if (row === undefined) return 'not on the list (no approved schedule)';
    if (row.confirmation !== null && row.confirmation !== undefined) {
      return `already ${kind.toLowerCase()} ${row.confirmation.confirmedOn}`;
    }
    const planned = (row.plannedOn ?? iso(1)).slice(0, 10);
    let date = planned;
    if (late) date = new Date(Date.parse(planned) + 86_400_000).toISOString().slice(0, 10);
    if (kind !== 'ARRIVED' && date > iso(0)) return `planned ${planned}, still to come`;
    await post(`/cs/depart-arrive/${booking.id}`, {
      kind, date,
      reason: late ? 'Berthing delayed at the outer anchorage by congestion.' : '',
      notify: false,
    });
    return `${kind.toLowerCase()} ${date}${late ? ' (a day late, reason given)' : ''}`;
  };
  const moves = [
    ['DEMO-BKG-4', 'DEPARTED', false],
    ['DEMO-BKG-6', 'DEPARTED', false],
    ['DEMO-BKG-6', 'ARRIVED', false],
    ['DEMO-MORE-BKG-1', 'DEPARTED', false],
    ['DEMO-MORE-BKG-1', 'ARRIVED', true],
    ['DEMO-MORE-BKG-2', 'DEPARTED', false],
    ['DEMO-MORE-BKG-3', 'DEPARTED', false],
    ['DEMO-MORE-BKG-3', 'ARRIVED', false],
    ['DEMO-MORE-BKG-4', 'DEPARTED', false],
  ];
  for (const [code, kind, late] of moves) {
    await step(`${kind === 'ARRIVED' ? 'Arrival' : 'Departure'} ${code}`, () => milestone(code, kind, late));
  }

  await step('Pre-alert DEMO-MORE-BKG-4 (air)', async () => {
    const booking = await byCode('/cs/bookings', 'DEMO-MORE-BKG-4', { scope: 'ALL' });
    const state = await get(`/cs/pre-alerts/${booking.id}`);
    if ((state.sends ?? []).length > 0) return `already sent ${state.sends[0].sentAt.slice(0, 10)}`;
    const docs = state.documents ?? [];
    const kinds = [];
    for (const d of docs) {
      // A document the product cannot produce itself is uploaded as a dummy PDF.
      if (d.source === null) {
        await post(
          `/cs/pre-alerts/${booking.id}/documents`,
          form({ kind: d.kind }, pdfFile(`${d.kind.toLowerCase()}.pdf`, d.label ?? d.kind, ['DEMO-MORE-BKG-4', 'Dhaka (DAC) to Dubai (DXB)', 'EK 585'])),
        );
      }
      kinds.push(d.kind);
    }
    const agent = await byName('/crm/agents', 'Gulf Freight Partners LLC');
    await post(`/cs/pre-alerts/${booking.id}/send`, {
      agentId: agent.id, to: ['yousef@gulffreight.test'], documents: kinds,
    });
    return `sent to Gulf Freight Partners: ${kinds.join(', ')}`;
  });
}

// ============================================================ 7. Operation

async function operation() {
  section('7. Operation');

  /*
   * Four containers get a VGM and two advises an EGM copy; the rest stay on
   * the Pending tab so it has rows. Counted across the whole list (view ALL),
   * so a second run finds them done rather than doing four more.
   */
  await step('VGMs on finalised containers', async () => {
    const rows = await list('/ops/vgm-egm', { shipmentType: 'SEA', view: 'ALL' });
    const plans = new Map();
    for (const row of rows) for (const clp of row.vgmContainers ?? []) plans.set(clp.clpId, { row, clp });
    const already = [...plans.values()].filter(({ clp }) => clp.vgm !== null && clp.vgm !== undefined).length;
    if (already >= 4) return `already ${already} containers`;
    let made = 0;
    for (const { row, clp } of plans.values()) {
      if (already + made >= 4) break;
      if (clp.vgm !== null && clp.vgm !== undefined) continue;
      // A packed 20' or 40' box weighs its tare, about 2.3 or 3.9 tonnes, plus the cargo.
      const cargo = Number(clp.cargoGrossWeightKg ?? 0);
      const tare = String(clp.size ?? '').startsWith('20') ? 2300 : 3900;
      await post(`/ops/vgm/${clp.clpId}`, {
        carrierBookingNo: row.scheduleCarrierBookingNo ?? `CBK${String(clp.clpId).padStart(6, '0')}`,
        vgmKg: String(Math.round(cargo + tare)),
        grossWeightKg: cargo > 0 ? String(cargo) : '',
        signatoryName: 'Mahbub Alam',
      });
      made += 1;
    }
    return made === 0 ? 'nothing waiting' : `${made} containers`;
  });

  await step('EGM copies on sent advises', async () => {
    const rows = await list('/ops/vgm-egm', { shipmentType: 'SEA', view: 'ALL' });
    const advises = new Map();
    for (const row of rows) if (row.egm !== null && row.egm !== undefined) advises.set(row.egm.adviseId, row.egm);
    const already = [...advises.values()].filter((e) => (e.files ?? []).length > 0).length;
    if (already >= 2) return `already ${already} advises`;
    let made = 0;
    for (const egm of advises.values()) {
      if (already + made >= 2) break;
      if ((egm.files ?? []).length > 0) continue;
      await post(
        `/ops/egm/${egm.adviseId}/files`,
        form({}, pdfFile('egm.pdf', 'Export General Manifest', [egm.adviseCode, `HBL ${egm.houseBlNo}`, 'Chattogram Custom House'])),
      );
      made += 1;
    }
    return made === 0 ? 'nothing waiting (or already done)' : `${made} advises`;
  });

  const igm = async (code, hblNo) => {
    const booking = await byCode('/cs/bookings', code, { scope: 'ALL' });
    const rows = await list('/ops/igm', { shipmentType: booking.shipmentType, view: 'ALL', search: code });
    const row = rows.find((r) => r.bookingCode === code);
    if (row?.igm !== null && row?.igm !== undefined) return `already recorded, HBL ${row.igm.hblNo}`;
    await post(
      `/ops/igm/${booking.id}`,
      form({ hblNo }, pdfFile('igm.pdf', 'Import General Manifest', [code, `HBL ${hblNo}`, 'Chattogram Custom House'])),
    );
    return `HBL ${hblNo}`;
  };
  await step('IGM DEMO-MORE-BKG-1 (sea)', () => igm('DEMO-MORE-BKG-1', 'SHHB2611042'));
  await step('IGM DEMO-MORE-BKG-3 (air)', () => igm('DEMO-MORE-BKG-3', 'DXB-HAWB-55821'));

  await step('Delivery order DEMO-MORE-BKG-1', async () => {
    const booking = await byCode('/cs/bookings', 'DEMO-MORE-BKG-1', { scope: 'ALL' });
    const pre = await get(`/ops/delivery-orders/prefill/${booking.id}`);
    try {
      const made = await post('/ops/delivery-orders', {
        shipmentId: booking.id,
        issueDate: iso(1),
        addressee: pre.addressee || 'The Terminal Manager\nChattogram Port Authority',
        subject: pre.subject || 'Delivery order — DEMO-MORE-BKG-1',
        body: pre.body ?? '',
      });
      return `${made.code} (DEMO-MORE-BKG-3 is left waiting for its DO)`;
    } catch (error) {
      if (error.body?.error?.code === 'ALREADY_ISSUED') return 'already issued';
      throw error;
    }
  });
}

// ======================================================== 8. Documentation

async function documentation() {
  section('8. Documentation');

  /*
   * A booking's bill, from wherever it is to issued: drafted from its sent
   * advise if it has no draft, approved, then issued on BL Print. SHEET-BKG-6's
   * draft was approved by demo:docs (freight collect); SHEET-BKG-1 is prepaid,
   * so between them the BB Report has a line on form 97 and on form 99.
   */
  const issueBl = async (code, freightPayableAt) => {
    const booking = await byCode('/cs/bookings', code, { scope: 'ALL' });
    // BL Print answers 409 while there is no approved draft: not issued yet.
    const bl = await get(`/documentation/bookings/${booking.id}/bl`).catch((error) => {
      if (error.status === 409) return null;
      throw error;
    });
    if (bl?.issuedAt !== null && bl?.issuedAt !== undefined) return 'already issued';

    let draft = await get(`/documentation/bookings/${booking.id}/bl-draft`);
    if (draft === null || draft === undefined) {
      const d = await get(`/documentation/bookings/${booking.id}/bl-draft/prefill`);
      if (d.blockedReason !== null) throw new Error(d.blockedReason);
      const modes = await list('/setting/modes');
      draft = await post(`/documentation/bookings/${booking.id}/bl-draft`, {
        shipperText: d.shipperText || `${booking.customerName}\nDHAKA, BANGLADESH`,
        consigneeText: d.consigneeText || 'TO ORDER',
        notifyText: d.notifyText || 'SAME AS CONSIGNEE',
        preCarriageByModeId: d.preCarriageByModeId || String(modes[0]?.id ?? ''),
        placeOfReceipt: d.placeOfReceipt || 'Pangaon ICT',
        polId: d.polId,
        podId: d.podId,
        oceanVesselVoyage: d.oceanVesselVoyage,
        grossWeightKg: d.grossWeightKg === null ? null : Number(d.grossWeightKg),
        measurementCbm: d.measurementCbm === null ? null : Number(d.measurementCbm),
        freightPayableAt,
        originalBlCount: 3,
        packagesDescription: 'SAID TO CONTAIN\nKNITTED GARMENTS IN CARTONS',
        ladenOnBoardDate: iso(1),
      });
    }
    if (draft.status !== 'APPROVED') {
      draft = await post(`/documentation/bl-drafts/${draft.id}/approve`, {});
    }
    const issued = await post(`/documentation/bookings/${booking.id}/bl/issue`, { originalBlCount: 3 });
    return `BL ${issued?.blNo ?? draft.blNo ?? ''} issued, 3 originals`;
  };
  await step('Issue BL DEMO-SHEET-BKG-6 (collect)', () => issueBl('DEMO-SHEET-BKG-6', 'Hamburg'));
  await step('Issue BL DEMO-SHEET-BKG-1 (prepaid)', () => issueBl('DEMO-SHEET-BKG-1', 'Chattogram'));

  const copies = [
    ['DEMO-SHEET-BKG-1', ['COMMERCIAL_INVOICE', 'PACKING_LIST']],
    ['DEMO-SHEET-BKG-6', ['MASTER_BL', 'CO']],
    ['DEMO-MORE-BKG-4', ['COMMERCIAL_INVOICE']],
  ];
  for (const [code, kinds] of copies) {
    await step(`Copy documents ${code}`, async () => {
      const booking = await byCode('/cs/bookings', code, { scope: 'ALL' });
      const state = await get(`/documentation/copy-docs/${booking.id}`);
      const docs = state.documents ?? [];
      let made = 0;
      for (const kind of kinds) {
        const doc = docs.find((d) => d.kind === kind);
        if (doc?.uploadedAt !== null && doc?.uploadedAt !== undefined) continue;
        if (doc?.source !== null && doc?.source !== undefined && doc.source !== 'UPLOAD') continue;
        await post(
          `/documentation/copy-docs/${booking.id}/documents`,
          form({ kind }, pdfFile(`${kind.toLowerCase()}.pdf`, kind.replace(/_/g, ' '), [code, booking.customerName ?? ''])),
        );
        made += 1;
      }
      return made === 0 ? 'already there' : `${made} uploaded`;
    });
  }
}

// ============================================================ 9. Accounts

/** Ledger accounts by system key, and the money accounts by name. */
const A = {};

async function accountsSetup() {
  section('9. Accounts — banks, chart, opening capital');

  await get('/accounts/chart'); // the chart is made on first read

  const banks = [
    { bankName: 'Dutch-Bangla Bank PLC', branch: 'Agrabad Branch', bankAddress: '1012 Sk. Mujib Road, Agrabad C/A, Chattogram', swiftNo: 'DBBLBDDH', routingNo: '090150138', ibanNo: '' },
    { bankName: 'BRAC Bank PLC', branch: 'Gulshan Branch', bankAddress: 'Gulshan Avenue, Dhaka 1212', swiftNo: 'BRAKBDDH', routingNo: '060261726', ibanNo: '' },
  ];
  const accounts = [
    { bank: 'Dutch-Bangla Bank PLC', accountName: 'Demo Freight Ltd — Current', accountNo: '1121100098765' },
    { bank: 'BRAC Bank PLC', accountName: 'Demo Freight Ltd — USD ERQ', accountNo: '1501203345678001' },
  ];
  await step('Banks and bank accounts', async () => {
    const haveBanks = await list('/accounts/banks');
    for (const b of banks) {
      if (!haveBanks.some((x) => x.bankName === b.bankName)) await post('/accounts/banks', b);
    }
    const bankRows = await list('/accounts/banks');
    const haveAccounts = await list('/accounts/bank-accounts');
    let made = 0;
    for (const a of accounts) {
      if (haveAccounts.some((x) => x.accountNo === a.accountNo)) continue;
      const bank = bankRows.find((x) => x.bankName === a.bank);
      await post('/accounts/bank-accounts', { accountName: a.accountName, accountNo: a.accountNo, bankId: bank.id });
      made += 1;
    }
    return made === 0 ? 'already there' : `${made} accounts`;
  });

  const options = await get('/accounts/vouchers/options');
  const rows = options.accounts ?? [];
  A.key = (key) => {
    const row = rows.find((r) => r.systemKey === key);
    if (row === undefined) throw new Error(`no ${key} account on the chart`);
    return row.id;
  };
  const bankAccounts = await list('/accounts/bank-accounts');
  A.dbbl = bankAccounts.find((b) => b.accountNo === '1121100098765')?.ledgerAccountId;
  A.brac = bankAccounts.find((b) => b.accountNo === '1501203345678001')?.ledgerAccountId;
  A.dbblBank = bankAccounts.find((b) => b.accountNo === '1121100098765')?.id;
  A.bracBank = bankAccounts.find((b) => b.accountNo === '1501203345678001')?.id;
  A.cash = A.key('ASSET.CASH.ON_HAND');

  await step('Opening capital (journal, posted)', async () => {
    const journals = await list('/accounts/journal');
    if (journals.some((j) => (j.description ?? '').startsWith('Opening capital'))) return 'already there';
    const made = await post('/accounts/journal', {
      kind: 'JOURNAL', entryDate: iso(215), description: 'Opening capital introduced by the directors', post: true,
      lines: [
        { ledgerAccountId: A.dbbl, debit: '3500000', credit: '' },
        { ledgerAccountId: A.brac, debit: '1200000', credit: '' },
        { ledgerAccountId: A.cash, debit: '150000', credit: '' },
        { ledgerAccountId: A.key('EQUITY.OWNER.INVESTMENT'), debit: '', credit: '4850000' },
      ],
    });
    return `${made.code}, BDT 48,50,000`;
  });
}

async function vouchers() {
  section('10. Accounts — seven months of running costs');

  const already = (await list('/accounts/expense', { search: 'Office rent' })).length > 0;
  let count = 0;
  const expense = async (date, description, key, amount, from) => {
    await post('/accounts/expense', {
      kind: 'EXPENSE', entryDate: date, description, moneyAccountId: from, amount: money(amount),
      lines: [{ ledgerAccountId: A.key(key), amount: money(amount) }], settlement: null,
    });
    count += 1;
  };
  await step('Monthly expenses, transfers, income', async () => {
    if (already) return 'already there';
    for (let m = 6; m >= 0; m -= 1) {
      const wobble = 1 + ((m * 37) % 11) / 100;
      const d = (dd) => monthDay(m, dd);
      if (d(2) !== undefined) await expense(d(2), `Office rent — ${d(2).slice(0, 7)}`, 'EXPENSE.OPERATING.RENT', 85000, A.dbbl);
      if (d(5) !== undefined) {
        await post('/accounts/internal-transfer', {
          kind: 'TRANSFER', entryDate: d(5), description: 'Petty cash top-up', moneyAccountId: A.dbbl, amount: '60000.00',
          lines: [{ ledgerAccountId: A.cash, amount: '60000.00' }],
        });
        count += 1;
      }
      if (d(7) !== undefined) await expense(d(7), 'Internet — fibre and backup line', 'EXPENSE.OPERATING.INTERNET', 6500, A.dbbl);
      if (d(9) !== undefined) await expense(d(9), 'Mobile bills, all staff', 'EXPENSE.OPERATING.MOBILE', 9800 * wobble, A.cash);
      if (d(12) !== undefined) await expense(d(12), 'Electricity and water', 'EXPENSE.OPERATING.UTILITIES', 14200 * wobble, A.cash);
      if (d(15) !== undefined) await expense(d(15), 'Stationery and printing', 'EXPENSE.OPERATING.STATIONERY', 3400 * wobble, A.cash);
      if (d(18) !== undefined) await expense(d(18), 'Fuel — office vehicle', 'EXPENSE.OPERATING.VEHICLE_FUEL', 11500 * wobble, A.cash);
      if (d(20) !== undefined && m % 2 === 0) await expense(d(20), 'Client lunch and meetings', 'EXPENSE.OPERATING.MEAL', 7800 * wobble, A.cash);
      if (d(28) !== undefined) await expense(d(28), `Salaries — ${d(28).slice(0, 7)}`, 'EXPENSE.PAYROLL.SALARY', 486000, A.dbbl);
      if (d(25) !== undefined && m % 3 === 0) {
        await post('/accounts/income', {
          kind: 'INCOME', entryDate: d(25), description: 'Quarterly interest on fixed deposit', moneyAccountId: A.dbbl,
          amount: '12500.00', bankCharge: '', lines: [{ ledgerAccountId: A.key('INCOME.OTHER.FIXED_DEPOSIT'), amount: '12500.00' }],
          settlement: null,
        });
        count += 1;
      }
    }
    await expense(iso(40), 'Laptops for the documentation desk (2)', 'EXPENSE.OPERATING.COMPUTER_HARDWARE', 168000, A.dbbl);
    await expense(iso(33), 'ERP subscription — annual', 'EXPENSE.OPERATING.COMPUTER_SOFTWARE', 96000, A.dbbl);
    return `${count} vouchers`;
  });

  await step('Journal awaiting approval (audit fee accrual)', async () => {
    const journals = await list('/accounts/journal');
    if (journals.some((j) => (j.description ?? '').startsWith('Accrue statutory audit fee'))) return 'already there';
    const made = await post('/accounts/journal', {
      kind: 'JOURNAL', entryDate: iso(1), description: 'Accrue statutory audit fee for the year', post: false,
      lines: [
        { ledgerAccountId: A.key('EXPENSE.OPERATING.AUDITOR_FEE'), debit: '60000', credit: '' },
        { ledgerAccountId: A.key('LIABILITY.OTHER_SHORT_TERM'), debit: '', credit: '60000' },
      ],
    });
    return `${made.code} draft — approve it on Journal`;
  });
}

/** INCOME.SERVICE.* / EXPENSE.COST_OF_SERVICE.* for a booking. */
function serviceKey(booking) {
  if (booking === null || booking === undefined) return 'CUSTOMS';
  if (booking.shipmentType === 'AIR') return 'AIR';
  return booking.loadingType === 'FCL' ? 'SEA_FCL' : 'SEA_LCL';
}

async function invoices() {
  section('11. Accounts — invoices, receipts, payments');

  const carriers = await list('/setting/carriers', { limit: 100 });
  const vendorId = async (name) => (await byName('/crm/vendors', name))?.id;
  const cnf = await vendorId('Chattogram C&F Services');
  const trucking = await vendorId('Padma Transport & Logistics');
  const customs = await costHead('Customs Clearance');
  const truckingHead = await costHead('Inland Trucking');

  /*
   * Freight invoices, made the way Awaiting Freight Inv makes them: the
   * prefill's selling lines as they are, a carrier's bill for the freight at
   * about 80% of what we sell it for, and on some a C&F or trucking bill.
   *
   * demo-data.ts quoted its bookings in taka at dollar-sized figures (1,450 a
   * container, THC 110), so those are billed in USD at today's rate — the
   * figures then read as the freight they are. demo-more.ts's are in taka.
   */
  const plan = [
    { code: 'DEMO-BKG-3', date: 2, usd: true, send: false, receive: 0, pay: 0 },
    { code: 'DEMO-BKG-4', date: 24, usd: true, send: true, receive: 1, pay: 1, cnf: true },
    { code: 'DEMO-BKG-5', date: 20, usd: true, send: true, receive: 0.5, pay: 0, trucking: true },
    { code: 'DEMO-BKG-6', date: 28, usd: true, send: true, receive: 0, pay: 0.5 },
    { code: 'DEMO-SHEET-BKG-1', date: 6, usd: true, send: true, receive: 1, pay: 1, cnf: true, certificate: true },
    { code: 'DEMO-SHEET-BKG-2', date: 6, usd: true, send: true, receive: 0, pay: 0 },
    { code: 'DEMO-SHEET-BKG-6', date: 5, usd: true, send: true, receive: 1, pay: 0, credit: true },
    { code: 'DEMO-SHEET-BKG-7', date: 4, usd: true, send: true, receive: 0, pay: 0, cancelFirst: true },
    { code: 'DEMO-EFR-2A', date: 3, usd: true, send: true, receive: 0.4, pay: 0 },
    { code: 'DEMO-MORE-BKG-1', date: 2, send: true, receive: 1, pay: 1, trucking: true },
    { code: 'DEMO-MORE-BKG-4', date: 3, send: true, receive: 1, pay: 1, certificate: true },
  ];
  // Read again: section 1 recorded the workspace's own dollar rate.
  const usdNow = (await list('/setting/currencies')).find((c) => c.currency.startsWith('USD'));
  const usdRate = String(Number(usdNow.effectiveRate ?? usdNow.conversion));
  const made = [];

  for (const p of plan) {
    await step(`Freight invoice ${p.code}`, async () => {
      const booking = await byCode('/cs/bookings', p.code, { scope: 'ALL' });
      const existing = (await list('/accounts/debit-invoices', { search: p.code })).filter(
        (i) => i.bookingCode === p.code || i.shipmentCode === p.code || i.booking?.code === p.code,
      );
      const live = existing.find((i) => i.status !== 'CANCELLED');
      if (live !== undefined) {
        made.push({ ...p, invoice: await get(`/accounts/debit-invoices/${live.id}`), booking });
        return `already ${live.code}`;
      }
      const pre = await get(`/accounts/shipments/${booking.id}/debit-invoice/prefill`);
      const lines = pre.lines.map((l) => ({
        costHeadId: l.costHeadId, containerSizeId: l.containerSizeId ?? null, costUnitId: l.costUnitId ?? null,
        quantity: l.quantity, unitPrice: l.unitPrice, source: l.source ?? 'QUOTATION',
      }));
      if (lines.length === 0) throw new Error('the prefill has no selling lines');
      const freightLine = pre.lines[0];
      const carrierId = carriers.find((c) => c.name === pre.booking.carrierName)?.id ?? pre.booking.carrierId;
      const currencyId = p.usd ? L.usd.id : pre.currencyId;
      const conversionRate = p.usd ? usdRate : pre.conversionRate;
      const costs = [
        {
          id: null, partyType: 'CARRIER', partyId: carrierId, supplierInvoiceNo: `CI-${p.code.replace(/\D/g, '')}-${iso(p.date).slice(5).replace('-', '')}`,
          currencyId, conversionRate,
          lines: [{
            costHeadId: freightLine.costHeadId, containerSizeId: freightLine.containerSizeId ?? null, costUnitId: freightLine.costUnitId ?? null,
            quantity: freightLine.quantity, unitPrice: money(Number(freightLine.unitPrice) * 0.8), source: 'MANUAL',
          }],
        },
      ];
      if (p.cnf && cnf !== undefined) {
        costs.push({
          id: null, partyType: 'VENDOR', partyId: cnf, supplierInvoiceNo: `CCFS-${p.code.replace(/\D/g, '')}`,
          currencyId: L.bdt.id, conversionRate: '1',
          lines: [{ costHeadId: customs, containerSizeId: null, costUnitId: L.unit('Document'), quantity: '1', unitPrice: '6500', source: 'MANUAL' }],
        });
      }
      if (p.trucking && trucking !== undefined) {
        costs.push({
          id: null, partyType: 'VENDOR', partyId: trucking, supplierInvoiceNo: `PTL-${p.code.replace(/\D/g, '')}`,
          currencyId: L.bdt.id, conversionRate: '1',
          lines: [{ costHeadId: truckingHead, containerSizeId: null, costUnitId: L.unit('Trip'), quantity: '1', unitPrice: '18000', source: 'MANUAL' }],
        });
      }
      const body = {
        invoiceDate: iso(p.date), customerId: pre.customerId, shipmentId: booking.id,
        currencyId, conversionRate,
        lines, costs, recipientEmails: [], bankAccountId: (p.usd ? A.bracBank : A.dbblBank) ?? null,
      };

      if (p.cancelFirst) {
        const wrong = await post(`/accounts/shipments/${booking.id}/debit-invoice`, body);
        await post(`/accounts/debit-invoices/${wrong.id}/cancel`, { reason: 'Raised to the exporter instead of the customer — reissued.' });
      }
      let invoice = await post(`/accounts/shipments/${booking.id}/debit-invoice`, body);
      if (p.send) {
        invoice = await post(`/accounts/debit-invoices/${invoice.id}/send`, { to: [`accounts@${p.code.toLowerCase()}.test`] });
      }
      made.push({ ...p, invoice, booking });
      return `${invoice.code} ${invoice.status.toLowerCase()} · ${invoice.currencyCode} ${invoice.totalAmount}${p.cancelFirst ? ' (one cancelled first)' : ''}`;
    });
  }

  // ------------------------------------------------- other debit invoices
  const customers = await list('/crm/customers', { limit: 100 });
  const customerId = (name) => customers.find((c) => c.name === name)?.id;
  const warehousing = await costHead('Warehousing');
  const other = [];
  await step('Other debit invoices (six months)', async () => {
    const have = await list('/accounts/debit-invoices', { kind: 'OTHER' });
    if (have.some((i) => i.kind === 'OTHER')) return 'already there';
    const pattern = [
      [6, 'Jamuna Textiles', customs, 'Document', 6, 7500],
      [5, 'Dhaka Apparels Ltd', warehousing, 'CBM', 42, 950],
      [4, 'Jamuna Textiles', customs, 'Document', 8, 7500],
      [4, 'Narayanganj Knit Fashions', customs, 'Document', 5, 7500],
      [3, 'Padma Pharmaceuticals', warehousing, 'CBM', 18, 1200],
      [2, 'Jamuna Textiles', customs, 'Document', 9, 7500],
      [1, 'Dhaka Apparels Ltd', warehousing, 'CBM', 55, 950],
      [1, 'Meghna Traders', customs, 'Document', 3, 7500],
      [0, 'Sundarban Foods', customs, 'Document', 4, 7500],
    ];
    for (const [m, name, head, unit, qty, price] of pattern) {
      const date = monthDay(m, 10) ?? iso(1);
      const cid = customerId(name);
      if (cid === undefined) continue;
      let inv = await post('/accounts/debit-invoices', {
        invoiceDate: date, customerId: cid, shipmentId: null, currencyId: L.bdt.id, conversionRate: '1',
        lines: [{ costHeadId: head, containerSizeId: null, costUnitId: L.unit(unit), quantity: String(qty), unitPrice: String(price), source: 'MANUAL' }],
        costs: [
          {
            id: null, partyType: 'VENDOR', partyId: head === customs ? cnf : await vendorId('Savar Bonded Warehouse'),
            supplierInvoiceNo: `SUP-${date.replace(/-/g, '')}`, currencyId: L.bdt.id, conversionRate: '1',
            lines: [{ costHeadId: head, containerSizeId: null, costUnitId: L.unit(unit), quantity: String(qty), unitPrice: String(Math.round(price * 0.7)), source: 'MANUAL' }],
          },
        ],
        recipientEmails: [], bankAccountId: A.dbblBank ?? null,
      });
      inv = await post(`/accounts/debit-invoices/${inv.id}/send`, { to: ['accounts@customer.test'] });
      other.push({ invoice: inv, months: m, head });
    }
    return `${other.length} issued`;
  });

  // --------------------------------------------------------- credit invoice
  await step('Credit invoice (late trucking bill)', async () => {
    const target = made.find((x) => x.credit && x.invoice?.status === 'ISSUED');
    if (target === undefined) return 'no issued invoice to add it to';
    const fresh = await get(`/accounts/debit-invoices/${target.invoice.id}`);
    if ((fresh.costs ?? []).some((c) => c.partyId === trucking)) return 'already there';
    await post('/accounts/credit-invoices', {
      debitInvoiceId: target.invoice.id,
      cost: {
        id: null, partyType: 'VENDOR', partyId: trucking, supplierInvoiceNo: 'PTL-2026-1187', currencyId: L.bdt.id, conversionRate: '1',
        lines: [{ costHeadId: truckingHead, containerSizeId: null, costUnitId: L.unit('Trip'), quantity: '2', unitPrice: '16500', source: 'MANUAL' }],
      },
    });
    return `PTL-2026-1187 on ${target.invoice.code}`;
  });

  // ------------------------------------------- money received, money paid
  /*
   * Both settle once: an invoice or a supplier bill that already has money
   * against it is left as it is, so a second run never takes the rest.
   * Dollars go through the dollar account, taka through the current account.
   */
  const receive = async (invoice, share, daysAfter, key, bankCharge = 0) => {
    const fresh = await get(`/accounts/debit-invoices/${invoice.id}`);
    if (Number(fresh.receivedAmount) > 0) return `already ${fresh.currencyCode} ${fresh.receivedAmount} received`;
    const outstanding = Number(fresh.outstandingAmount);
    const target = share >= 1 ? outstanding : Math.round(Number(fresh.totalAmount) * share);
    if (outstanding <= 0 || target <= 0) return 'nothing outstanding';
    const amount = Math.min(target, outstanding);
    const inBase = fresh.currencyId === L.bdt.id;
    const base = inBase ? amount : amount * Number(fresh.conversionRate);
    const date = new Date(Math.min(Date.parse(fresh.invoiceDate) + daysAfter * 86_400_000, Date.parse(iso(0)))).toISOString().slice(0, 10);
    const entry = await post('/accounts/income', {
      kind: 'INCOME', entryDate: date, description: `Received against ${fresh.code}`,
      moneyAccountId: inBase ? A.dbbl : A.brac, amount: money(base - bankCharge), bankCharge: bankCharge > 0 ? money(bankCharge) : '',
      lines: [{ ledgerAccountId: A.key(`INCOME.SERVICE.${key}`), amount: money(base) }],
      settlement: { partyType: 'CUSTOMER', partyId: fresh.customerId, against: 'INVOICE', documentId: fresh.id, amount: money(amount) },
    });
    return `${entry.code} ${fresh.currencyCode} ${money(amount)}${bankCharge > 0 ? ` (bank kept BDT ${bankCharge})` : ''}`;
  };
  const pay = async (invoice, share, key) => {
    const fresh = await get(`/accounts/debit-invoices/${invoice.id}`);
    const results = [];
    for (const cost of fresh.costs ?? []) {
      if (Number(cost.paidAmount) > 0) continue;
      const total = Number(cost.totalAmount);
      const amount = Math.round((share >= 1 ? total : total * share) * 100) / 100;
      if (amount <= 0) continue;
      const inBase = cost.currencyId === L.bdt.id;
      const base = inBase ? amount : amount * Number(cost.conversionRate);
      const date = new Date(Math.min(Date.parse(fresh.invoiceDate) + 6 * 86_400_000, Date.parse(iso(0)))).toISOString().slice(0, 10);
      const entry = await post('/accounts/expense', {
        kind: 'EXPENSE', entryDate: date, description: `Paid ${cost.supplierInvoiceNo ?? 'supplier bill'} (${fresh.code})`,
        moneyAccountId: inBase ? A.dbbl : A.brac, amount: money(base),
        lines: [{ ledgerAccountId: A.key(`EXPENSE.COST_OF_SERVICE.${key}`), amount: money(base) }],
        settlement: { partyType: cost.partyType, partyId: cost.partyId, against: 'INVOICE', documentId: cost.id, amount: money(amount) },
      });
      results.push(entry.code);
    }
    return results.length === 0 ? 'nothing to pay' : results.join(', ');
  };

  for (const x of made) {
    if (x.invoice === undefined || x.invoice.status !== 'ISSUED') continue;
    const key = serviceKey(x.booking);
    if (x.receive > 0) {
      await step(`Receipt for ${x.invoice.code}`, () => receive(x.invoice, x.receive, 9, key, x.code === 'DEMO-BKG-4' ? 350 : 0));
    }
    if (x.pay > 0) await step(`Supplier payments on ${x.invoice.code}`, () => pay(x.invoice, x.pay, key));
  }
  for (const o of other) {
    if (o.months >= 2) {
      const key = o.head === customs ? 'CUSTOMS' : 'WAREHOUSING';
      await step(`Receipt for ${o.invoice.code}`, () => receive(o.invoice, 1, 18, key));
      await step(`Supplier payment on ${o.invoice.code}`, () => pay(o.invoice, 1, key));
    }
  }

  // ------------------------------------------------- opening balances
  await step('Opening balance received (Narayanganj Knit)', async () => {
    const c = customers.find((r) => r.name === 'Narayanganj Knit Fashions');
    if (c === undefined) return 'customer missing';
    const done = await list('/accounts/income', { search: 'Opening balance' });
    if (done.length > 0) return 'already there';
    const entry = await post('/accounts/income', {
      kind: 'INCOME', entryDate: iso(20), description: 'Opening balance — first instalment', moneyAccountId: A.dbbl,
      amount: '100000.00', bankCharge: '', lines: [{ ledgerAccountId: A.key('INCOME.SERVICE.SEA_FCL'), amount: '100000.00' }],
      settlement: { partyType: 'CUSTOMER', partyId: c.id, against: 'OPENING', documentId: null, amount: '100000.00' },
    });
    return `${entry.code}, BDT 85,000 still open`;
  });
  await step('Opening balance paid (Chattogram C&F)', async () => {
    const done = await list('/accounts/expense', { search: 'Opening balance' });
    if (done.length > 0) return 'already there';
    const entry = await post('/accounts/expense', {
      kind: 'EXPENSE', entryDate: iso(16), description: 'Opening balance — part payment to Chattogram C&F', moneyAccountId: A.dbbl,
      amount: '25000.00', lines: [{ ledgerAccountId: A.key('EXPENSE.COST_OF_SERVICE.CUSTOMS'), amount: '25000.00' }],
      settlement: { partyType: 'VENDOR', partyId: cnf, against: 'OPENING', documentId: null, amount: '25000.00' },
    });
    return `${entry.code}, BDT 20,000 still owed`;
  });

  // ------------------------------------------------ freight certificates
  for (const x of made.filter((m) => m.certificate && m.invoice?.status === 'ISSUED')) {
    await step(`Freight certificate ${x.invoice.code}`, async () => {
      const invoice = await get(`/accounts/debit-invoices/${x.invoice.id}`);
      if (invoice.freightCertificate !== null) return `already ${invoice.freightCertificate.code}`;
      const existing = await get(`/accounts/debit-invoices/${x.invoice.id}/freight-certificate`);
      const pre = existing?.prefill ?? existing?.fields ?? {};
      const made2 = await post(`/accounts/debit-invoices/${x.invoice.id}/freight-certificate`, {
        certificateDate: iso(1),
        shipperText: pre.shipperText || `${x.booking.customerName}\nBangladesh`,
        packages: pre.packages || '120 CARTONS',
        commodity: pre.commodity || 'Knitted garments',
        commercialInvoiceNo: 'CINV-2026-0912', commercialInvoiceDate: iso(12),
        expNo: `EXP-1033-00${x.code.replace(/\D/g, '').slice(-3)}-2026`, expDate: iso(11),
        blNo: pre.blNo || '', lcNo: 'LC 0000-2611-0045, Sales Contract SC-26-118', lcDate: iso(40),
        portOfLoading: pre.portOfLoading || '', portOfDelivery: pre.portOfDelivery || '',
      });
      return made2.code ?? made2.certificate?.code ?? 'made';
    });
  }
}

async function taDa() {
  section('12. Accounts — TA/DA');

  const have = await list('/accounts/ta-da');
  if (have.length > 0) {
    say('TA/DA claims', 'already there');
    return;
  }
  const options = await get('/accounts/ta-da/options');
  const emp = (name) => options.employees.find((e) => e.label.startsWith(name))?.id;
  const claim = async (name, ago, purpose, lines) =>
    post('/accounts/ta-da', {
      employeeId: emp(name), claimDate: iso(ago), purpose,
      lines: lines.map(([d, from, to, mode, desc, ta, da]) => ({
        travelDate: iso(d), fromPlace: from, toPlace: to, mode, description: desc, taAmount: String(ta), daAmount: String(da),
      })),
    });

  await step('TA/DA paid (Nasir Ahmed)', async () => {
    const c = await claim('Nasir Ahmed', 30, 'Customer visits in Chattogram EPZ and port meeting', [
      [33, 'Dhaka', 'Chattogram', 'Bus (Green Line)', 'Overnight coach', 1400, 0],
      [32, 'Agrabad', 'CEPZ', 'CNG', 'Two factory visits', 650, 1200],
      [31, 'Chattogram', 'Dhaka', 'Bus (Green Line)', 'Return', 1400, 1200],
    ]);
    await post(`/accounts/ta-da/${c.id}/submit`, {});
    await post(`/accounts/ta-da/${c.id}/approve`, {});
    await post(`/accounts/ta-da/${c.id}/pay`, { paymentDate: iso(25), moneyAccountId: A.cash });
    return `${c.code} paid from cash`;
  });
  await step('TA/DA approved (Rakib Hasan)', async () => {
    const c = await claim('Rakib Hasan', 8, 'Cargo receipt supervision at Pangaon ICT', [
      [9, 'Motijheel', 'Pangaon ICT', 'Office car fuel share', 'Morning receipt', 900, 600],
      [8, 'Pangaon ICT', 'Motijheel', 'Rideshare', '', 750, 0],
    ]);
    await post(`/accounts/ta-da/${c.id}/submit`, {});
    await post(`/accounts/ta-da/${c.id}/approve`, {});
    return `${c.code} approved, waiting to be paid`;
  });
  await step('TA/DA submitted (Tanvir Chowdhury)', async () => {
    const c = await claim('Tanvir Chowdhury', 3, 'Sales visits, Gazipur and Savar', [
      [4, 'Gulshan', 'Gazipur', 'Rideshare', 'Three exporters', 1650, 800],
      [3, 'Gulshan', 'Savar EPZ', 'Rideshare', 'Two exporters', 1200, 800],
    ]);
    await post(`/accounts/ta-da/${c.id}/submit`, {});
    return `${c.code} waiting for approval`;
  });
  await step('TA/DA rejected (Farhana Islam)', async () => {
    const c = await claim('Farhana Islam', 12, 'Trade fair, Bangabandhu International Conference Centre', [
      [13, 'Uttara', 'BICC', 'Taxi', 'Two days at the fair', 2200, 1600],
    ]);
    await post(`/accounts/ta-da/${c.id}/submit`, {});
    await post(`/accounts/ta-da/${c.id}/reject`, { reason: 'The fair was paid for by the marketing budget. Claim taxi fares only.' });
    return `${c.code} rejected with a reason`;
  });
  await step('TA/DA draft (Mahbub Alam)', async () => {
    const c = await claim('Mahbub Alam', 1, 'Stuffing supervision, Chattogram', [
      [2, 'Dhaka', 'Chattogram', 'Train (Subarna)', 'Day trip', 805, 1000],
    ]);
    return `${c.code} draft`;
  });
}

// ===================================================================== main

async function main() {
  console.log(`\nFull demo — driving the API at ${API} (workspace "${SLUG}")`);

  try {
    const login = await post('/auth/login', { username: USER, password: PASS }, '');
    token = login.accessToken;
  } catch (error) {
    console.error(`\nCould not sign in as ${USER}: ${error.message}`);
    console.error('Is the API running, is API_URL the workspace address, and are DEMO_USER / DEMO_PASSWORD right?');
    process.exit(1);
  }

  await lookups();
  await settings();
  await crm();
  await admin();
  await purchase();
  await sales();
  await customerService();
  await operation();
  await documentation();
  await accountsSetup();
  await vouchers();
  await invoices();
  await taDa();

  console.log('\nSign in with any of these (password for all: ChangeMe!2026):');
  console.log('  superadmin      everything');
  console.log('  demo-nasir      Sales Executive          demo-rakib    Customer Service');
  console.log('  demo-farhana    Sales + two overrides    demo-mahbub   Operations');
  console.log('  demo-sharmin    Accounts                 demo-ayesha   Management (view only)');
  console.log('  demo-agent      the agent portal (Gulf Freight Partners)');
  console.log('  demo-portal-customer / PortalTest!2026   the customer portal (made by demo:docs)');

  if (failures.length > 0) {
    console.log(`\n${failures.length} step(s) did not complete:`);
    for (const f of failures) console.log(`  - ${f}`);
    console.log('\nEverything else is in. Fix the cause and run it again — finished parts are skipped.');
    process.exit(1);
  }
  console.log('\nDone.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
