/** pdfjs-dist types its main file but not its worker, which lib/ai/attachments.ts only passes on. */
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
