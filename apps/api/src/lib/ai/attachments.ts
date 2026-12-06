import { createRequire } from 'node:module';
import path from 'node:path';

import { AI_READ_MAX_PAGES } from '@ff/shared';

import { HttpError } from '../http-error';

/**
 * Turning the files on a customer's message into something the AI can read:
 * text where there is text, pictures where there is not.
 *
 *   * **Word** (.docx and the old .doc) → its text.
 *   * **PDF** → each page's text. A page with next to none is a scan, and goes
 *     as a picture of itself.
 *   * **JPG / PNG** → a picture, made smaller.
 *
 * All of it happens here, on our own server. OpenRouter will take a PDF as it
 * is, but hands it to another company to open (Cloudflare or Mistral), and its
 * `data_collection` setting is not documented to cover them (checked
 * 2026-12-03). §14's privacy rule would stop being true, so the file itself
 * never leaves: only its text or its pictures do, to the one provider that rule
 * governs.
 *
 * Nothing is written to disk or to the file store. The buffers live as long as
 * the request does.
 *
 * What a file IS comes from its first bytes, never from its name or the type
 * the browser claimed. These are files strangers sent to a customer desk, so
 * everything that grows when opened has a limit checked before it is opened.
 */

export interface UploadedFile {
  originalname: string;
  buffer: Buffer;
}

export interface ReadAttachments {
  /** One entry per document that had text, in the order the files came. */
  texts: string[];
  /** JPEG data URLs, in reading order. */
  images: string[];
}

/** All documents together. Past this it is a contract, not a rate request. */
const MAX_TEXT_CHARS = 40_000;

/** Pictures in one request, scanned pages included. */
const MAX_IMAGES = 10;

/** A page with fewer characters than this is a scan, perhaps with a stamp typed on it. */
const SCAN_TEXT_CHARS = 100;

/** Longest side of a scanned page. A4 at 2000px is about 170 dpi: small print is readable. */
const PAGE_SIDE = 2_000;

/**
 * A picture is sent at up to twice its size, this long at most. A screenshot of
 * a spreadsheet has letters ten pixels tall, and at that size a model reads
 * "PER Box" as "PER BL" and 443 as 43; drawn twice as large it does not
 * (measured on made-up rate sheets, 2026-12-03).
 */
const PICTURE_SIDE = 3_200;

/** A picture with more pixels than this is refused before it is decoded. */
const MAX_PIXELS = 50_000_000;

/** A .docx is a zip; this is what its parts may come to once unzipped. */
const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024;

function refuse(name: string, why: string): HttpError {
  const shown = name.length <= 60 ? name : `${name.slice(0, 59)}…`;
  return HttpError.badRequest(`"${shown}" ${why}`);
}

// --------------------------------------------------------------- what it is

type Kind = 'pdf' | 'png' | 'jpeg' | 'docx' | 'doc';

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE_HEAD = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/**
 * The names and unzipped sizes a zip's own directory declares, or null when it
 * is not a readable zip. The Word reader checks each part against its declared
 * size as it unzips, so a directory that lies fails there instead.
 */
function zipEntries(buffer: Buffer): { name: string; size: number }[] | null {
  const end = buffer.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end === -1 || end + 22 > buffer.length) return null;
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const entries: { name: string; size: number }[] = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) return null;
    const nameLength = buffer.readUInt16LE(at + 28);
    entries.push({
      name: buffer.toString('utf8', at + 46, at + 46 + nameLength),
      size: buffer.readUInt32LE(at + 24),
    });
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return entries;
}

function kindOf(file: UploadedFile): Kind {
  const { buffer, originalname: name } = file;
  // The PDF header may sit a little way in; readers look through the first 1 KB.
  if (buffer.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (buffer.subarray(0, 8).equals(PNG_HEAD)) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  // Old Word, Excel and PowerPoint share this head; the Word reader tells them apart.
  if (buffer.subarray(0, 8).equals(OLE_HEAD)) return 'doc';

  if (buffer.subarray(0, 4).toString('latin1') === 'PK\x03\x04') {
    const entries = zipEntries(buffer);
    if (entries?.some((e) => e.name === 'word/document.xml')) {
      if (entries.reduce((sum, e) => sum + e.size, 0) > MAX_UNZIPPED_BYTES) {
        throw refuse(name, 'is too large to open. Paste the text of the request instead.');
      }
      return 'docx';
    }
    if (entries?.some((e) => e.name === 'xl/workbook.xml')) {
      throw refuse(name, 'is an Excel file, which cannot be read yet. Save it as a PDF and add that.');
    }
  }
  throw refuse(name, 'cannot be read. Add a PDF, Word document, JPG or PNG.');
}

// ------------------------------------------------------------------ pictures

/** Width and height from the file's own header, so a huge picture is refused unopened. */
export function imageSize(buffer: Buffer, kind: 'png' | 'jpeg'): { width: number; height: number } | null {
  if (kind === 'png') {
    if (buffer.length < 24) return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  let at = 2;
  while (at + 9 < buffer.length) {
    if (buffer[at] !== 0xff) return null;
    const marker = buffer[at + 1]!;
    if (marker === 0xff) {
      at += 1; // padding
      continue;
    }
    // SOF0–SOF15 hold the size; C4, C8 and CC share the range but are not frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
    }
    at += 2 + buffer.readUInt16BE(at + 2);
  }
  return null;
}

/**
 * The picture at a size worth sending, as a fresh JPEG. Redrawing it also drops
 * everything that travels inside a photo — where it was taken, on whose phone.
 */
async function readImage(file: UploadedFile, kind: 'png' | 'jpeg'): Promise<string> {
  const size = imageSize(file.buffer, kind);
  if (size === null || size.width === 0 || size.height === 0) {
    throw refuse(file.originalname, 'is damaged and cannot be opened.');
  }
  if (size.width * size.height > MAX_PIXELS) {
    throw refuse(file.originalname, 'is too large a picture. Add a smaller one, or a screenshot of it.');
  }
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  try {
    const image = await loadImage(file.buffer);
    const scale = Math.min(2, PICTURE_SIDE / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    // A transparent PNG would otherwise turn black as a JPEG.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, width, height);
    return jpegUrl(await canvas.encode('jpeg', 85));
  } catch {
    throw refuse(file.originalname, 'is damaged and cannot be opened.');
  }
}

function jpegUrl(jpeg: Buffer): string {
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

// ---------------------------------------------------------------------- Word

async function readWord(file: UploadedFile): Promise<string> {
  const { default: WordExtractor } = await import('word-extractor');
  try {
    const document = await new WordExtractor().extract(file.buffer);
    // The letterhead is usually in the header, and it names the customer.
    return [document.getHeaders(), document.getBody(), document.getTextboxes(), document.getFooters()]
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .join('\n\n');
  } catch {
    throw refuse(
      file.originalname,
      'could not be opened as a Word document. If it has a password, remove it, or save it as a PDF.',
    );
  }
}

// ----------------------------------------------------------------------- PDF

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

async function loadPdfjs(): Promise<Pdfjs> {
  // Handed over directly: left alone, pdf.js goes looking for this file beside
  // itself at run time, which a bundled deployment may not have put there.
  const worker: unknown = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker ??= worker;
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

/** Where pdf.js keeps what it needs for scans (JPEG 2000, JBIG2), fonts and Asian text. */
function pdfjsFolder(name: string): string {
  const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  return `${path.join(root, name)}/`;
}

interface PlacedText {
  str: string;
  x: number;
  y: number;
  width: number;
  size: number;
}

/**
 * A page's words as a person sees them: top to bottom, then left to right.
 *
 * A PDF stores text in whatever order it was drawn, and a table is often drawn
 * a column at a time. Read that way, "Santos" lands next to "Hamburg" instead
 * of next to its own container and weight.
 */
export function linesFromItems(items: readonly PlacedText[]): string {
  const rows: { y: number; size: number; items: PlacedText[] }[] = [];
  for (const item of [...items].filter((i) => i.str.trim() !== '').sort((a, b) => b.y - a.y)) {
    const row = rows[rows.length - 1];
    if (row !== undefined && row.y - item.y <= Math.max(row.size, item.size) * 0.5) row.items.push(item);
    else rows.push({ y: item.y, size: item.size, items: [item] });
  }
  return rows
    .map((row) => {
      let line = '';
      let end: number | null = null;
      for (const item of row.items.sort((a, b) => a.x - b.x)) {
        const gap = end === null ? 0 : item.x - end;
        // A wide gap is a column; a narrow one is a space; none is one word.
        if (end !== null) line += gap > item.size * 1.5 ? ' | ' : gap > item.size * 0.15 ? ' ' : '';
        line += item.str;
        end = item.x + item.width;
      }
      return line.replace(/\s+/g, ' ').trim();
    })
    .join('\n');
}

async function readPdf(file: UploadedFile): Promise<{ text: string; images: string[] }> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(file.buffer),
    verbosity: 0,
    maxImageSize: MAX_PIXELS,
    wasmUrl: pdfjsFolder('wasm'),
    standardFontDataUrl: pdfjsFolder('standard_fonts'),
    cMapUrl: pdfjsFolder('cmaps'),
    cMapPacked: true,
  });
  try {
    const document = await task.promise;
    if (document.numPages > AI_READ_MAX_PAGES) {
      throw refuse(
        file.originalname,
        `has ${document.numPages} pages. Add only the pages that matter, ${AI_READ_MAX_PAGES} at most.`,
      );
    }
    const pages: string[] = [];
    const images: string[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = linesFromItems(
        content.items.flatMap((item) =>
          'str' in item
            ? [
                {
                  str: item.str,
                  x: Number(item.transform[4]),
                  y: Number(item.transform[5]),
                  width: item.width,
                  size: item.height > 0 ? item.height : 10,
                },
              ]
            : [],
        ),
      );
      if (text !== '') pages.push(text);

      if (text.length < SCAN_TEXT_CHARS) {
        const natural = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: PAGE_SIDE / Math.max(natural.width, natural.height) });
        const { createCanvas } = await import('@napi-rs/canvas');
        const canvas = createCanvas(
          Math.max(1, Math.ceil(viewport.width)),
          Math.max(1, Math.ceil(viewport.height)),
        );
        await page.render({
          // pdf.js types a browser canvas; on a server it draws on this one.
          canvas: canvas as unknown as Parameters<typeof page.render>[0]['canvas'],
          viewport,
          background: '#ffffff',
        }).promise;
        images.push(jpegUrl(await canvas.encode('jpeg', 85)));
      }
      page.cleanup();
    }
    return { text: pages.join('\n\n'), images };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && error.name === 'PasswordException') {
      throw refuse(file.originalname, 'is locked with a password. Add a copy without one.');
    }
    throw refuse(file.originalname, 'is damaged and cannot be opened.');
  } finally {
    await task.destroy();
  }
}

// ---------------------------------------------------------------- all of them

/**
 * Opens every file, in order. Throws a 400 naming the file and the way round
 * for anything it will not read: the person is told, and nothing is quietly
 * left out of what the AI sees.
 */
export async function readAttachments(files: readonly UploadedFile[]): Promise<ReadAttachments> {
  const texts: string[] = [];
  const images: string[] = [];
  // What each file is, before any is opened: a wrong one should not cost the
  // time of reading the others.
  const known = files.map((file) => ({ file, kind: kindOf(file) }));

  for (const { file, kind } of known) {
    if (kind === 'png' || kind === 'jpeg') {
      images.push(await readImage(file, kind));
    } else {
      const read = kind === 'pdf' ? await readPdf(file) : { text: await readWord(file), images: [] };
      if (read.text === '' && read.images.length === 0) {
        throw refuse(file.originalname, 'has no text in it. Add a PDF or a picture of it instead.');
      }
      if (read.text !== '') texts.push(read.text);
      images.push(...read.images);
    }
    if (images.length > MAX_IMAGES) {
      throw HttpError.badRequest(
        `That is more than ${MAX_IMAGES} pictures and scanned pages. Add only the ones with the request.`,
      );
    }
    if (texts.reduce((sum, text) => sum + text.length, 0) > MAX_TEXT_CHARS) {
      throw HttpError.badRequest(
        'Those documents hold too much text. Add only the pages that matter, or paste that part.',
      );
    }
  }
  return { texts, images };
}
