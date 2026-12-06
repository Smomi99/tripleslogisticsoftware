'use client';

import { AI_READ_ACCEPT, AI_READ_MAX_FILE_BYTES, AI_READ_MAX_FILES } from '@ff/shared';
import { Paperclip, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * "Fill from message" (CLAUDE.md §14): the dialog where a message is pasted, or
 * the PDF, Word document, photo or screenshot it came in is added, and sent to
 * be read. Every screen that reads one uses this; what is done with the result
 * is the screen's own.
 */

const TEXTAREA =
  'w-full rounded-manifest border border-line bg-surface px-3 py-2 text-base text-hull transition-[border-color,box-shadow] duration-[120ms] ease-manifest hover:border-steel/50 focus:border-harbour focus:outline-none focus:ring-3 focus:ring-harbour/20 aria-[invalid=true]:border-alert sm:px-2.5 sm:py-1.5 sm:text-body';

const ACCEPTED = AI_READ_ACCEPT.split(',');

/** Why a file cannot go, as far as the browser can tell; the API looks inside it. */
function problemWithFile(file: File): string | null {
  const name = file.name.toLowerCase();
  if (/\.xlsx?$/.test(name)) {
    return `"${file.name}" is an Excel file, which cannot be read yet. Save it as a PDF and add that.`;
  }
  if (!ACCEPTED.some((extension) => name.endsWith(extension))) {
    return `"${file.name}" cannot be read. Add a PDF, Word document, JPG or PNG.`;
  }
  if (file.size > AI_READ_MAX_FILE_BYTES) return `"${file.name}" is larger than 10 MB.`;
  return null;
}

function sizeLabel(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function MessageReader<Result>({
  open,
  onClose,
  endpoint,
  description,
  label,
  maxCharacters,
  onRead,
  title = 'Fill from message',
}: {
  open: boolean;
  onClose: () => void;
  /** Where the message goes; it answers with a `Result` and saves nothing. */
  endpoint: string;
  description: string;
  /** Over the text box: whose message it is. */
  label: string;
  maxCharacters: number;
  /**
   * Takes the result, and returns null — or why there is nothing in it to use,
   * which is shown here with the message still in the box.
   */
  onRead: (result: Result) => string | null;
  /** The dialog's title, as the button that opened it says. */
  title?: string;
}) {
  const fieldId = useId();
  const { authorizedUpload } = useSession();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [isReading, setReading] = useState(false);
  /** Stays on screen rather than in a toast: it names the file and what to do about it. */
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const tooLong = text.length > maxCharacters;
  const empty = text.trim() === '' && files.length === 0;

  /** From the picker, a drop, or a pasted screenshot. Good ones are kept even when one is not. */
  function addFiles(chosen: readonly File[]): void {
    if (isReading || chosen.length === 0) return;
    const problems: string[] = [];
    const kept = [...files];
    for (const file of chosen) {
      const problem = problemWithFile(file);
      if (problem !== null) problems.push(problem);
      else if (kept.length >= AI_READ_MAX_FILES) {
        problems.push(`Only ${AI_READ_MAX_FILES} files fit, so "${file.name}" was left out.`);
      } else kept.push(file);
    }
    setFiles(kept);
    setError(problems.length === 0 ? null : problems.join(' '));
  }

  function pasted(event: React.ClipboardEvent): void {
    const clip = [...event.clipboardData.files];
    // Word and Excel put a picture of the text beside the text; the text wins.
    if (clip.length === 0 || event.clipboardData.getData('text/plain') !== '') return;
    event.preventDefault();
    // Every pasted screenshot is called "image.png", which tells two apart to nobody.
    const last = files.reduce(
      (most, file) => Math.max(most, Number(/^Screenshot (\d+)\.png$/.exec(file.name)?.[1] ?? 0)),
      0,
    );
    addFiles(
      clip.map((file, i) =>
        file.name === 'image.png'
          ? new File([file], `Screenshot ${last + i + 1}.png`, { type: file.type })
          : file,
      ),
    );
  }

  async function read(): Promise<void> {
    setReading(true);
    setError(null);
    try {
      const problem = onRead(await authorizedUpload<Result>(endpoint, files, { text }));
      if (problem === null) {
        setText('');
        setFiles([]);
      } else {
        setError(problem);
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not read the message. Try again.');
    } finally {
      setReading(false);
    }
  }

  return (
    <Modal
      open={open}
      // Closing mid-read would leave a result with nowhere to go.
      onOpenChange={(next) => !next && !isReading && onClose()}
      title={title}
      description={description}
    >
      <div
        className="flex flex-col gap-4"
        onPaste={pasted}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          addFiles([...event.dataTransfer.files]);
        }}
      >
        <Field
          id={fieldId}
          label={label}
          hint={`${text.length.toLocaleString()} of ${maxCharacters.toLocaleString()} characters`}
          error={
            tooLong
              ? 'That message is too long. Paste only the part that matters.'
              : undefined
          }
        >
          <textarea
            id={fieldId}
            rows={8}
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={isReading}
            aria-invalid={tooLong}
            className={TEXTAREA}
          />
        </Field>

        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Button
              type="button"
              variant="secondary"
              disabled={isReading || files.length >= AI_READ_MAX_FILES}
              onClick={() => picker.current?.click()}
              className="shrink-0 max-sm:w-full"
            >
              <Paperclip aria-hidden="true" className="size-4" />
              Add files
            </Button>
            <p className="text-cell text-steel">
              PDF, Word, JPG or PNG. Up to {AI_READ_MAX_FILES} files, 10 MB each. You can also
              drop files here or paste a screenshot.
            </p>
          </div>
          <input
            ref={picker}
            type="file"
            multiple
            accept={AI_READ_ACCEPT}
            aria-label="Files that came with the message"
            tabIndex={-1}
            className="sr-only"
            onChange={(event) => {
              addFiles([...(event.target.files ?? [])]);
              // So the same file can be chosen again after it is removed.
              event.target.value = '';
            }}
          />

          {files.length > 0 && (
            <ul aria-label="Files to read" className="flex flex-col gap-1.5">
              {files.map((file, index) => (
                <li
                  key={`${index}-${file.name}`}
                  className="flex items-center gap-2 rounded-manifest border border-line bg-paper py-1 pl-2.5 pr-1 text-cell text-hull"
                >
                  <span className="min-w-0 flex-1 truncate" title={file.name}>
                    {file.name}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-steel">
                    {sizeLabel(file.size)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    disabled={isReading}
                    onClick={() => {
                      setFiles(files.filter((_, i) => i !== index));
                      setError(null);
                    }}
                    className="flex size-9 shrink-0 items-center justify-center rounded-full text-steel transition-colors duration-[120ms] hover:bg-surface hover:text-alert focus-visible:outline-2 focus-visible:outline-harbour disabled:opacity-50 sm:size-7"
                  >
                    <X aria-hidden="true" className="size-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {error !== null && (
            <p role="alert" className="text-cell text-alert">
              {error}
            </p>
          )}
        </div>

        <p className="text-cell text-steel">
          What you paste and add is sent to an outside AI service to be read. It is not stored in
          your system.
        </p>

        <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
          <Button
            variant="secondary"
            disabled={isReading}
            onClick={onClose}
            className="max-sm:w-full"
          >
            Cancel
          </Button>
          <Button
            disabled={isReading || empty || tooLong}
            onClick={() => void read()}
            className="max-sm:w-full"
          >
            {isReading ? 'Reading…' : 'Read message'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
