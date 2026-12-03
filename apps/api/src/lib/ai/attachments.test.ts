import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Canvas, createCanvas, loadImage } from '@napi-rs/canvas';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';

import { HttpError } from '../http-error';
import { imageSize, linesFromItems, readAttachments, type UploadedFile } from './attachments';

/**
 * Opening the files on a customer's message. Every PDF and picture here is made
 * in the test; the two Word files are fixtures (an invented company, the same
 * letter saved as .docx and as the old .doc), since nothing here writes Word.
 */

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string): UploadedFile => ({
  originalname: name,
  buffer: readFileSync(path.join(FIXTURES, name)),
});

const file = (originalname: string, buffer: Buffer): UploadedFile => ({ originalname, buffer });

function pdf(draw: (doc: PDFKit.PDFDocument) => void, options: PDFKit.PDFDocumentOptions = {}): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, ...options });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    draw(doc);
    doc.end();
  });
}

function picture(width: number, height: number): Canvas {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  // The left half dark, so which way up it is can be told afterwards.
  context.fillStyle = '#000000';
  context.fillRect(0, 0, width / 2, height);
  return canvas;
}

const jpegOf = (url: string) => Buffer.from(url.replace(/^data:image\/jpeg;base64,/, ''), 'base64');

async function refusal(files: UploadedFile[]): Promise<string> {
  const error = await readAttachments(files).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HttpError);
  expect((error as HttpError).status).toBe(400);
  return (error as HttpError).message;
}

describe('Word documents', () => {
  it.each(['inquiry.docx', 'inquiry.doc'])('reads the text and the table of %s', async (name) => {
    const { texts, images } = await readAttachments([fixture(name)]);
    expect(images).toEqual([]);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Sample Jute Spinners Ltd.');
    // Row by row: each destination is followed by its own container.
    expect(texts[0]!.replace(/\s+/g, ' ')).toContain('Santos, Brazil 1 x 40HC 25,970 kg 21 days Hamburg');
  });

  it('refuses a Word file that will not open, by name', async () => {
    const broken = fixture('inquiry.doc').buffer.subarray(0, 600);
    expect(await refusal([file('rates.doc', broken)])).toMatch(/^"rates\.doc" could not be opened as a Word/);
  });

  it('refuses a small .docx that unzips to something enormous, without unzipping it', async () => {
    const bomb = Buffer.from(fixture('inquiry.docx').buffer);
    const entry = bomb.lastIndexOf('word/document.xml') - 46;
    expect(bomb.readUInt32LE(entry)).toBe(0x02014b50);
    bomb.writeUInt32LE(4_000_000_000, entry + 24);
    expect(await refusal([file('bomb.docx', bomb)])).toMatch(/too large to open/);
  });
});

describe('PDFs', () => {
  const ROWS = [
    ['Destination', 'Container', 'Gross weight'],
    ['Santos, Brazil', '1 x 40HC', '25,970 kg'],
    ['Hamburg, Germany', '2 x 20GP', '18,000 kg'],
  ];

  it('reads a table across, even when it was drawn down', async () => {
    const buffer = await pdf((doc) => {
      doc.fontSize(10).text('Sample Jute Spinners Ltd. Please quote sea freight from Chittagong for:', 50, 60);
      for (let column = 0; column < 3; column += 1) {
        ROWS.forEach((row, i) => doc.text(row[column]!, 50 + column * 150, 100 + i * 20, { lineBreak: false }));
      }
    });
    const { texts, images } = await readAttachments([file('inquiry.pdf', buffer)]);
    expect(images).toEqual([]);
    expect(texts[0]!.split('\n').slice(1)).toEqual([
      'Destination | Container | Gross weight',
      'Santos, Brazil | 1 x 40HC | 25,970 kg',
      'Hamburg, Germany | 2 x 20GP | 18,000 kg',
    ]);
  });

  it('sends a scanned page as a picture of itself, upright and large enough to read', async () => {
    const scan = picture(1240, 1754).toBuffer('image/jpeg', 80);
    const buffer = await pdf((doc) => doc.image(scan, 0, 0, { width: 595.28 }), { margin: 0 });
    const { texts, images } = await readAttachments([file('scan.pdf', buffer)]);
    expect(texts).toEqual([]);
    expect(images).toHaveLength(1);

    const image = await loadImage(jpegOf(images[0]!));
    expect([image.width, image.height].sort((a, b) => a - b)[1]).toBe(2000);
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    expect(context.getImageData(100, 1000, 1, 1).data[0]).toBeLessThan(40);
    expect(context.getImageData(image.width - 100, 1000, 1, 1).data[0]).toBeGreaterThan(215);
  });

  it('sends only the scanned page of a mixed PDF as a picture', async () => {
    const scan = picture(600, 800).toBuffer('image/jpeg', 80);
    const buffer = await pdf((doc) => {
      doc.text('Please quote one 40HC from Chittagong to Santos, cargo ready in January. '.repeat(3));
      doc.addPage().image(scan, 0, 0, { width: 595 });
    });
    const { texts, images } = await readAttachments([file('mixed.pdf', buffer)]);
    expect(texts).toHaveLength(1);
    expect(images).toHaveLength(1);
  });

  it('says so for a locked, a damaged and an over-long PDF', async () => {
    const locked = await pdf((doc) => doc.text('secret'), { userPassword: 'x', ownerPassword: 'y' });
    expect(await refusal([file('locked.pdf', locked)])).toBe(
      '"locked.pdf" is locked with a password. Add a copy without one.',
    );
    expect(await refusal([file('half.pdf', Buffer.from('%PDF-1.7 nothing more'))])).toMatch(/is damaged/);
    const long = await pdf((doc) => {
      for (let i = 0; i < 10; i += 1) doc.text('page').addPage();
    });
    expect(await refusal([file('tender.pdf', long)])).toBe(
      '"tender.pdf" has 11 pages. Add only the pages that matter, 10 at most.',
    );
  });
});

describe('linesFromItems', () => {
  const at = (str: string, x: number, y: number) => ({ str, x, y, width: str.length * 5, size: 10 });

  it('keeps the pieces of one word together, and words apart', () => {
    expect(linesFromItems([at('Chitta', 0, 100), at('gong', 30, 100), at('port', 54, 100)])).toBe(
      'Chittagong port',
    );
  });

  it('puts text a hair off the line on it', () => {
    expect(linesFromItems([at('2,400', 100, 98), at('USD', 80, 100)])).toBe('USD 2,400');
  });
});

describe('pictures', () => {
  it('makes a large photo smaller and a small one twice its size, so small print can be read', async () => {
    const { images } = await readAttachments([
      file('photo.jpg', picture(4000, 3000).toBuffer('image/jpeg', 80)),
      file('shot.png', picture(800, 600).toBuffer('image/png')),
    ]);
    expect(imageSize(jpegOf(images[0]!), 'jpeg')).toEqual({ width: 3200, height: 2400 });
    expect(imageSize(jpegOf(images[1]!), 'jpeg')).toEqual({ width: 1600, height: 1200 });
  });

  it('turns a phone photo the right way up, and drops what the phone wrote in it', async () => {
    // An Exif block saying "rotate me 90°" (orientation 6), with a made-up place in it.
    const tiff = Buffer.alloc(26);
    tiff.write('II*\0', 0, 'latin1');
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(6, 18);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from('GPS-SECRET-PLACE')]);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    const plain = picture(400, 200).toBuffer('image/jpeg', 90);
    const photo = Buffer.concat([plain.subarray(0, 2), head, body, plain.subarray(2)]);

    const { images } = await readAttachments([file('IMG_0001.JPG', photo)]);
    const sent = jpegOf(images[0]!);
    expect(imageSize(sent, 'jpeg')).toEqual({ width: 400, height: 800 });
    expect(sent.includes('GPS-SECRET-PLACE')).toBe(false);
  });

  it('refuses a picture too large to decode safely, from its header alone', async () => {
    const png = Buffer.from(picture(10, 10).toBuffer('image/png'));
    png.writeUInt32BE(60_000, 16);
    png.writeUInt32BE(60_000, 20);
    expect(await refusal([file('huge.png', png)])).toMatch(/too large a picture/);
  });

  it('refuses a damaged picture', async () => {
    expect(await refusal([file('x.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]))])).toMatch(/damaged/);
  });

  it('takes ten pictures and no more', async () => {
    const shot = picture(50, 50).toBuffer('image/png');
    const shots = Array.from({ length: 11 }, (_, i) => file(`${i}.png`, shot));
    expect((await readAttachments(shots.slice(0, 10))).images).toHaveLength(10);
    expect(await refusal(shots)).toMatch(/more than 10 pictures/);
  });
});

describe('what a file is comes from its contents', () => {
  it('reads a PDF whatever it is called', async () => {
    const buffer = await pdf((doc) => doc.text('Please quote one 40HC from Chittagong to Santos. '.repeat(4)));
    expect((await readAttachments([file('letter.txt', buffer)])).texts[0]).toContain('Santos');
  });

  it('refuses a program that says it is a PDF', async () => {
    expect(await refusal([file('invoice.pdf', Buffer.from('MZ\x90\x00 not a document'))])).toBe(
      '"invoice.pdf" cannot be read. Add a PDF, Word document, JPG or PNG.',
    );
  });

  it('tells an Excel file from a Word one, and says what to do', async () => {
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Rates').addRow(['Santos', 2400]);
    const buffer = Buffer.from(await book.xlsx.writeBuffer());
    expect(await refusal([file('rates.xlsx', buffer)])).toMatch(/is an Excel file.*Save it as a PDF/);
  });

  it('names the wrong file before opening the right ones', async () => {
    expect(await refusal([fixture('inquiry.docx'), file('notes.zip', Buffer.from('PK\x03\x04junk'))])).toMatch(
      /^"notes\.zip" cannot be read/,
    );
  });

  it('reads nothing from no files', async () => {
    expect(await readAttachments([])).toEqual({ texts: [], images: [] });
  });
});
