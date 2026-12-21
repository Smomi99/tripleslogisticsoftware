'use client';

import * as Dialog from '@radix-ui/react-dialog';
import {
  ASSISTANT_PRICE_LIST_FEATURE,
  type DebitInvoiceStatus,
  FEATURES,
  INQUIRY_STATUS_LABEL,
  INQUIRY_STATUS_TONE,
  inquiryTabOf,
  type InquiryStatus,
  type Module,
  QUOTATION_STATUS_LABEL,
  QUOTATION_STATUS_TONE,
  type QuotationStatus,
  RATE_MODES,
  RATE_STATUS_LABEL,
  type RateStatus,
  SEARCH_GROUP_FEATURE,
  SEARCH_GROUP_LABEL,
  SEARCH_MATCH_LABEL,
  type SearchGroup,
  type SearchHitDto,
  SHIPMENT_STATUS_LABEL,
  type ShipmentStatus,
  UNIVERSAL_SEARCH_MAX,
  UNIVERSAL_SEARCH_MIN,
  UNIVERSAL_SEARCH_PERMISSIONS,
  type UniversalSearchDto,
} from '@ff/shared';
import { ArrowRight, Search, X } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import { BOOKING_STATUS_TONE } from '@/components/cs/booking-status';
import { Status, type StatusTone } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';
import { PRICE_LIST_PATH, recordLink } from '@/lib/use-linked-search';
import { cn } from '@/lib/utils';

import { MODULE_THEME } from './module-theme';
import { buildNav, MODULE_LABEL } from './nav-config';

/*
 * Universal search (owner, 2026-12-21): the top bar's box.
 *
 * One box for what people come looking for by a number or a name — a shipment
 * by its HBL, MBL, container or carrier booking number, a rate, an inquiry, a
 * quotation, an invoice, a customer, agent, carrier or vendor — and for the
 * screens of the menu. The records come from `GET /api/tenant/search`, which
 * searches only the lists the person may open, with each list's own row
 * scope; the screens are matched here, by the sidebar's own rule. A result
 * opens its record, never a list (`recordLink`).
 *
 * Opened by the box (any key typed into it carries over), Ctrl K / ⌘ K, or
 * "/" from anywhere that is not a text field. ↑ ↓ Enter, Escape to close.
 * From sm up a panel near the top of the screen; on a phone a bottom sheet.
 */

const API = '/api/tenant/search';
const DEBOUNCE_MS = 250;
const SCREEN_LIMIT = 6;

/** Each group wears its module's colour (§12). */
const GROUP_MODULE: Record<SearchGroup, Module | undefined> = {
  RATE: 'PURCHASE',
  ...(Object.fromEntries(
    Object.entries(SEARCH_GROUP_FEATURE).map(([group, feature]) => [
      group,
      FEATURES.find((f) => f.feature === feature)?.module,
    ]),
  ) as Record<Exclude<SearchGroup, 'RATE'>, Module | undefined>),
};

const INVOICE_STATUS: Record<DebitInvoiceStatus, { label: string; tone: StatusTone }> = {
  DRAFT: { label: 'Draft', tone: 'pending' },
  ISSUED: { label: 'Issued', tone: 'active' },
  CANCELLED: { label: 'Cancelled', tone: 'inactive' },
};
const RATE_TONE: Record<RateStatus, StatusTone> = { DRAFT: 'pending', PUBLISHED: 'active', EXPIRED: 'inactive' };

/** `value` as one of `map`'s keys, or null: the API's status is a plain string. */
function keyOf<K extends string>(map: Record<K, unknown>, value: string | null): K | null {
  return value !== null && Object.hasOwn(map, value) ? (value as K) : null;
}

function statusOf(group: SearchGroup, hit: SearchHitDto): { label: string; tone: StatusTone } | null {
  if (hit.isActive === false) return { label: 'Inactive', tone: 'inactive' };
  switch (group) {
    case 'BOOKING': {
      const s = keyOf<ShipmentStatus>(SHIPMENT_STATUS_LABEL, hit.status);
      return s === null ? null : { label: SHIPMENT_STATUS_LABEL[s], tone: BOOKING_STATUS_TONE[s] };
    }
    case 'INQUIRY': {
      const s = keyOf<InquiryStatus>(INQUIRY_STATUS_LABEL, hit.status);
      return s === null ? null : { label: INQUIRY_STATUS_LABEL[s], tone: INQUIRY_STATUS_TONE[s] };
    }
    case 'QUOTATION': {
      const s = keyOf<QuotationStatus>(QUOTATION_STATUS_LABEL, hit.status);
      return s === null ? null : { label: QUOTATION_STATUS_LABEL[s], tone: QUOTATION_STATUS_TONE[s] };
    }
    case 'DEBIT_INVOICE': {
      const s = keyOf<DebitInvoiceStatus>(INVOICE_STATUS, hit.status);
      return s === null ? null : INVOICE_STATUS[s];
    }
    case 'RATE': {
      const s = keyOf<RateStatus>(RATE_STATUS_LABEL, hit.status);
      return s === null ? null : { label: RATE_STATUS_LABEL[s], tone: RATE_TONE[s] };
    }
    default:
      return null;
  }
}

/** Where a hit opens: the record's own page, or its list opened on it. */
function hrefOf(group: SearchGroup, hit: SearchHitDto): Route {
  switch (group) {
    case 'BOOKING':
      return `/cs/shipment-booking/${hit.id}` as Route;
    case 'QUOTATION':
      return `/cs/quotation/${hit.id}` as Route;
    case 'DEBIT_INVOICE':
      return `/accounts/debit-invoice/${hit.id}` as Route;
    case 'INQUIRY': {
      const status = keyOf<InquiryStatus>(INQUIRY_STATUS_LABEL, hit.status);
      return recordLink('/sales/inquiry', hit.code, {
        ...(status === null ? {} : { tab: inquiryTabOf(status) }),
        scope: 'ALL',
      });
    }
    case 'RATE':
      return recordLink(PRICE_LIST_PATH[hit.mode ?? 'SEA_FCL'], hit.code);
    case 'CUSTOMER':
      return recordLink('/crm/customer', hit.code);
    case 'AGENT':
      return recordLink('/crm/agent', hit.code);
    case 'CARRIER':
      return recordLink('/setting/carrier', hit.code);
    case 'VENDOR':
      return recordLink('/crm/vendor', hit.code);
  }
}

interface ScreenRow {
  key: string;
  label: string;
  module: Module;
  section: string | undefined;
  href: Route;
}

/** One option in the panel, records and screens alike, for ↑ ↓ and Enter. */
interface Option {
  key: string;
  href: Route;
}

/** Whether the person is typing somewhere "/" belongs to the text. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function UniversalSearch() {
  const { authorizedRequest, can, user } = useSession();
  const router = useRouter();
  const listId = useId();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<UniversalSearchDto | null>(null);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const requestRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const mayFindRecords = UNIVERSAL_SEARCH_PERMISSIONS.some((key) => can(key));

  // The menu's screens, by the sidebar's own rule: only what the person may open.
  const screens = useMemo<ScreenRow[]>(
    () =>
      buildNav().flatMap((group) =>
        group.items
          .filter((item) => item.href !== null && item.viewPermissions.every((p) => can(p)))
          .map((item) => ({
            key: `${group.module}:${item.href}`,
            label: item.label,
            module: group.module,
            section: item.section,
            href: item.href!,
          })),
      ),
    [can],
  );

  const trimmed = query.trim();
  const searchable = trimmed.length >= UNIVERSAL_SEARCH_MIN;

  const screenHits = useMemo(() => {
    if (!searchable) return [];
    const words = trimmed.toLowerCase().split(/\s+/);
    return screens
      .filter((s) => {
        const haystack = `${s.label} ${s.section ?? ''} ${MODULE_LABEL[s.module]}`.toLowerCase();
        return words.every((word) => haystack.includes(word));
      })
      .slice(0, SCREEN_LIMIT);
  }, [screens, searchable, trimmed]);

  // §8: server-side and debounced; a slower earlier answer never overwrites a newer one.
  useEffect(() => {
    if (!open || !searchable || !mayFindRecords) {
      requestRef.current += 1;
      setResult(null);
      setPending(false);
      setError(null);
      return;
    }
    const requestId = ++requestRef.current;
    setPending(true);
    const timer = setTimeout(() => {
      authorizedRequest<UniversalSearchDto>(`${API}?${new URLSearchParams({ q: trimmed }).toString()}`)
        .then((data) => {
          if (requestId !== requestRef.current) return;
          setResult(data);
          setError(null);
        })
        .catch((caught: unknown) => {
          if (requestId !== requestRef.current) return;
          setResult(null);
          setError(caught instanceof ApiError ? caught.message : 'Search failed. Please try again.');
        })
        .finally(() => {
          if (requestId === requestRef.current) setPending(false);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [authorizedRequest, mayFindRecords, open, searchable, trimmed]);

  // The last answer stays while the next is on its way, so the list does not
  // flicker at every key; it goes once fewer than the minimum is typed.
  const groups = result?.groups ?? [];

  const options = useMemo<Option[]>(
    () => [
      ...screenHits.map((s) => ({ key: `screen:${s.key}`, href: s.href })),
      ...groups.flatMap((g) => g.hits.map((hit) => ({ key: `${g.group}:${hit.id}`, href: hrefOf(g.group, hit) }))),
    ],
    [groups, screenHits],
  );
  const optionIndex = useMemo(() => new Map(options.map((o, i) => [o.key, i])), [options]);

  useEffect(() => setActive(0), [trimmed]);
  useEffect(() => {
    if (active >= options.length) setActive(0);
  }, [active, options.length]);

  const openWith = useCallback((initial: string) => {
    setQuery(initial);
    setActive(0);
    setOpen(true);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);

  // Ctrl K / ⌘ K from anywhere; "/" from anywhere that is not a text field.
  useEffect(() => {
    if (user?.isExternal === true) return;
    function onKey(event: KeyboardEvent) {
      const ctrlK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
      const slash = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isTyping(event.target);
      if (!ctrlK && !slash) return;
      event.preventDefault();
      if (open) inputRef.current?.focus();
      else openWith('');
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, openWith, user?.isExternal]);

  const go = useCallback(
    (href: Route) => {
      close();
      router.push(href);
    },
    [close, router],
  );

  function onInputKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' && options.length > 0) {
      event.preventDefault();
      setActive((i) => (i + 1) % options.length);
    } else if (event.key === 'ArrowUp' && options.length > 0) {
      event.preventDefault();
      setActive((i) => (i - 1 + options.length) % options.length);
    } else if (event.key === 'Enter') {
      const option = options[active];
      if (option !== undefined) {
        event.preventDefault();
        go(option.href);
      }
    }
  }

  // Keep the highlighted option in sight as ↑ ↓ move past the panel's edge.
  useEffect(() => {
    const option = options[active];
    if (option === undefined) return;
    document.getElementById(`${listId}-${option.key}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, listId, options]);

  if (user?.isExternal === true) return null;

  const activeKey = options[active]?.key;
  const optionId = (key: string) => `${listId}-${key}`;
  const nothingFound = searchable && !isPending && error === null && options.length === 0 && (result !== null || !mayFindRecords);

  return (
    <>
      <button
        type="button"
        onClick={() => openWith('')}
        onKeyDown={(event) => {
          // A letter typed into the box starts the search with it.
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== ' ') {
            event.preventDefault();
            openWith(event.key);
          }
        }}
        aria-label="Search"
        aria-haspopup="dialog"
        data-tour="search"
        className={cn(
          'flex h-9 items-center gap-2 rounded-full border border-line text-body text-steel',
          'transition-colors duration-[120ms] hover:bg-row-hover',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
          'w-9 justify-center bg-surface xl:w-64 xl:justify-start xl:bg-paper xl:pl-3 xl:pr-2',
        )}
      >
        <Search aria-hidden="true" className="size-4 shrink-0 text-harbour xl:size-3.5 xl:text-steel" />
        <span className="hidden flex-1 truncate text-left xl:inline">Search everything</span>
        <kbd className="hidden rounded border border-line bg-surface px-1.5 font-mono text-[11px] text-steel xl:inline">
          Ctrl K
        </kbd>
      </button>

      <Dialog.Root open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-hull/50 animate-fade-in" />
          <Dialog.Content
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              const input = inputRef.current;
              if (input === null) return;
              input.focus();
              // A carried-over letter: the caret goes after it, not before.
              input.setSelectionRange(input.value.length, input.value.length);
            }}
            className={cn(
              'fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] w-full flex-col',
              'rounded-t-[20px] bg-surface pb-[env(safe-area-inset-bottom)] shadow-raised animate-sheet-up',
              'sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-[8dvh] sm:h-auto sm:max-h-[80dvh] sm:-translate-x-1/2',
              'sm:w-[min(42rem,calc(100vw-2rem))] sm:rounded-card sm:border sm:border-line sm:pb-0 sm:animate-dialog-in',
            )}
          >
            <Dialog.Title className="sr-only">Search</Dialog.Title>
            <Dialog.Description className="sr-only">
              Find a shipment, rate, inquiry, quotation, invoice, customer, agent, carrier, vendor or screen.
            </Dialog.Description>

            <div className="shrink-0 border-b border-line px-4 pb-3 pt-2 sm:pt-3">
              <div aria-hidden="true" className="mx-auto mb-2 h-1 w-10 rounded-full bg-line sm:hidden" />
              <div className="flex items-center gap-2">
                <Search aria-hidden="true" className="size-4 shrink-0 text-harbour" />
                <input
                  ref={inputRef}
                  // Text, not search: a search input draws its own ×, beside Close.
                  type="text"
                  enterKeyHint="search"
                  value={query}
                  maxLength={UNIVERSAL_SEARCH_MAX}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onInputKey}
                  placeholder="Number or name: HBL, MBL, container, booking, customer…"
                  role="combobox"
                  aria-expanded={options.length > 0}
                  aria-controls={listId}
                  aria-activedescendant={activeKey === undefined ? undefined : optionId(activeKey)}
                  aria-autocomplete="list"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-10 min-w-0 flex-1 bg-transparent text-[16px] text-hull placeholder:text-steel focus:outline-none sm:text-body"
                />
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label="Close"
                    className="-mr-1 rounded-full p-2 text-steel transition-colors duration-[120ms] hover:bg-paper hover:text-hull"
                  >
                    <X className="size-4" />
                  </button>
                </Dialog.Close>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 sm:max-h-[calc(80dvh-4rem)]">
              <p className="sr-only" aria-live="polite">
                {isPending ? 'Searching' : searchable ? `${options.length} results` : ''}
              </p>

              {!searchable && <Hints mayFindRecords={mayFindRecords} can={can} />}

              <div id={listId} role="listbox" aria-label="Results">
                {screenHits.length > 0 && (
                  <GroupBlock label="Screens">
                    {screenHits.map((s) => {
                      const key = `screen:${s.key}`;
                      const Icon = MODULE_THEME[s.module].icon;
                      return (
                        <OptionLink
                          key={key}
                          id={optionId(key)}
                          href={s.href}
                          module={s.module}
                          isActive={activeKey === key}
                          onHover={() => setActive(optionIndex.get(key) ?? 0)}
                          onPick={close}
                        >
                          <span className="flex items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="flex size-7 shrink-0 items-center justify-center rounded-manifest bg-module-soft text-harbour"
                            >
                              <Icon className="size-3.5" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-body font-medium text-hull">{s.label}</span>
                              <span className="block truncate text-cell text-steel">
                                {[MODULE_LABEL[s.module], s.section].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                            <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-steel" />
                          </span>
                        </OptionLink>
                      );
                    })}
                  </GroupBlock>
                )}

                {groups.map((g) => {
                  const module = GROUP_MODULE[g.group];
                  return (
                    <GroupBlock
                      key={g.group}
                      label={SEARCH_GROUP_LABEL[g.group]}
                      module={module}
                      note={g.more ? 'More match: type more to narrow' : undefined}
                    >
                      {g.hits.map((hit) => {
                        const key = `${g.group}:${hit.id}`;
                        const status = statusOf(g.group, hit);
                        return (
                          <OptionLink
                            key={key}
                            id={optionId(key)}
                            href={hrefOf(g.group, hit)}
                            module={module}
                            isActive={activeKey === key}
                            onHover={() => setActive(optionIndex.get(key) ?? 0)}
                            onPick={close}
                          >
                            <span className="flex items-start justify-between gap-2">
                              <span className="font-mono text-cell font-medium tabular-nums text-harbour">
                                {hit.code}
                              </span>
                              {status !== null && <Status tone={status.tone}>{status.label}</Status>}
                            </span>
                            <span className="mt-0.5 block truncate text-body text-hull">{hit.title}</span>
                            {hit.detail !== null && (
                              <span className="block truncate text-cell text-steel">{hit.detail}</span>
                            )}
                            {hit.matched !== null && (
                              <span className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-full bg-module-soft px-2 py-0.5 text-cell">
                                <span className="shrink-0 text-steel">{SEARCH_MATCH_LABEL[hit.matched.kind]}</span>
                                <span className="truncate font-mono font-medium tabular-nums text-hull">
                                  {hit.matched.value}
                                </span>
                              </span>
                            )}
                          </OptionLink>
                        );
                      })}
                    </GroupBlock>
                  );
                })}
              </div>

              {searchable && isPending && options.length === 0 && (
                <p className="px-3 py-6 text-center text-body text-steel">Searching…</p>
              )}
              {error !== null && <p className="px-3 py-6 text-center text-body text-alert">{error}</p>}
              {nothingFound && (
                <div className="px-3 py-8 text-center">
                  <p className="text-body font-medium text-hull">Nothing matches “{trimmed}”.</p>
                  <p className="mt-1 text-cell text-steel">
                    {mayFindRecords
                      ? 'Try the number as it is printed (an HBL, MBL, container or booking number) or part of a name.'
                      : 'Try part of a screen’s name.'}
                  </p>
                </div>
              )}
            </div>

            <div className="hidden shrink-0 items-center gap-4 border-t border-line px-4 py-2 text-cell text-steel sm:flex">
              <span>
                <kbd className="font-mono">↑</kbd> <kbd className="font-mono">↓</kbd> to move
              </span>
              <span>
                <kbd className="font-mono">Enter</kbd> to open
              </span>
              <span>
                <kbd className="font-mono">Esc</kbd> to close
              </span>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function GroupBlock({
  label,
  module,
  note,
  children,
}: {
  label: string;
  module?: Module | undefined;
  note?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-label={label} data-module={module === undefined ? undefined : MODULE_THEME[module].slug} className="mb-2">
      <div className="flex items-baseline justify-between gap-2 px-3 pb-1 pt-2">
        <span className="label-manifest">{label}</span>
        {note !== undefined && <span className="text-cell text-steel">{note}</span>}
      </div>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

function OptionLink({
  id,
  href,
  module,
  isActive,
  onHover,
  onPick,
  children,
}: {
  id: string;
  href: Route;
  module: Module | undefined;
  isActive: boolean;
  onHover: () => void;
  onPick: () => void;
  children: ReactNode;
}) {
  return (
    <Link
      id={id}
      href={href}
      role="option"
      aria-selected={isActive}
      tabIndex={-1}
      onMouseMove={onHover}
      onClick={onPick}
      data-module={module === undefined ? undefined : MODULE_THEME[module].slug}
      className={cn(
        'block rounded-manifest px-3 py-2 transition-colors duration-[120ms]',
        isActive ? 'bg-row-hover' : 'hover:bg-row-hover',
      )}
    >
      {children}
    </Link>
  );
}

/** Before anything is typed: what the box can find, for this person. */
function Hints({ mayFindRecords, can }: { mayFindRecords: boolean; can: (key: string) => boolean }) {
  const groups = mayFindRecords
    ? (Object.keys(SEARCH_GROUP_LABEL) as SearchGroup[]).filter((group) =>
        group === 'RATE'
          ? RATE_MODES.some((mode) => can(`${ASSISTANT_PRICE_LIST_FEATURE[mode]}.VIEW`))
          : can(`${SEARCH_GROUP_FEATURE[group]}.VIEW`),
      )
    : [];
  return (
    <div className="px-3 py-4">
      <p className="text-body text-hull">Type at least {UNIVERSAL_SEARCH_MIN} letters or digits.</p>
      {groups.includes('BOOKING') && (
        <p className="mt-1 text-cell text-steel">
          A shipment is found by its booking, HBL, MBL, agent’s HBL, container or carrier booking number.
        </p>
      )}
      <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="What search finds">
        {groups.map((group) => {
          const module = GROUP_MODULE[group];
          return (
            <li
              key={group}
              data-module={module === undefined ? undefined : MODULE_THEME[module].slug}
              className="rounded-full bg-module-soft px-2.5 py-1 text-cell font-medium text-harbour"
            >
              {SEARCH_GROUP_LABEL[group]}
            </li>
          );
        })}
        <li className="rounded-full bg-paper px-2.5 py-1 text-cell font-medium text-hull">Screens</li>
      </ul>
    </div>
  );
}
