'use client';

import type { Module } from '@ff/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowRight, Compass, X } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import { toast } from 'sonner';

import { MODULE_THEME } from '@/components/shell/module-theme';
import { buildNav, MODULE_LABEL, moduleForPath, type NavItem } from '@/components/shell/nav-config';
import { Button } from '@/components/ui/button';
import { useSession } from '@/lib/session';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

import { JOURNEY, JOURNEY_LABEL, MODULE_TOURS, type ModuleTour } from './module-tours';
import {
  DASHBOARD_TOUR,
  LIST_STEPS,
  LIST_TARGETS,
  TOUR_WELCOME,
  type TourSide,
  type TourStep,
} from './tour-steps';

/*
 * The tours (owner, 2026-12-17; CLAUDE.md §16).
 *
 * The dashboard tour walks the Overview. Each module has its own tour: what
 * the module is for, where it sits in a shipment's journey, its screens in the
 * order the work goes, and — in the first module tour a person takes — how a
 * list screen works. Each is offered once, the first time someone on the staff
 * reaches that place in a browser, and the top bar's Tour button opens the
 * tour of wherever they are.
 *
 * Each step dims the page and lights up one part of it, with a card beside it
 * saying what it is for. On a phone the card is a sheet along the bottom, like
 * every dialog there.
 *
 * "Seen" is remembered in the browser, per workspace and person, the way the
 * table density is: no table holds it. It is written when a tour is first
 * offered, so a reload half-way through does not offer it again.
 *
 * A tour points and explains; it never clicks, saves or changes anything. The
 * page under it cannot be clicked while it is open.
 */

interface Tour {
  /** "dashboard", or the module's slug: what the browser remembers it by. */
  key: string;
  module: Module | null;
  steps: readonly TourStep[];
}

type Phase =
  | { kind: 'closed' }
  /** The opening card. `offered`: it came by itself, rather than from the Tour button. */
  | { kind: 'welcome'; tour: Tour; offered: boolean }
  | { kind: 'step'; tour: Tour; target: string };

type OpenPhase = Exclude<Phase, { kind: 'closed' }>;

interface TourContextValue {
  /** Opens the tour of wherever the person is: this module's, or the Overview's. */
  start: () => void;
  /** What start opens, said for the Tour button. */
  label: string;
  /** The Overview says when its figures are drawn, so there is something to point at. */
  setReady: (ready: boolean) => void;
}

const TourContext = createContext<TourContextValue | null>(null);

/** Null outside the app shell (sign-in), where there is no tour. */
export function useTour(): TourContextValue | null {
  return useContext(TourContext);
}

/** For the Overview: true once its figures are on screen (or it has none to show). */
export function useTourReady(ready: boolean): void {
  const tour = useContext(TourContext);
  useEffect(() => {
    if (tour === null) return;
    tour.setReady(ready);
    return () => tour.setReady(false);
  }, [tour, ready]);
}

const AGAIN = 'You can take the tour any time with the Tour button at the top.';
/** A module's tour is offered once its screen has had a moment to draw. */
const SETTLE_MS = 800;

function hasSeen(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null;
  } catch {
    // Storage switched off: nothing could remember it, so do not offer it on every visit.
    return true;
  }
}

function markSeen(key: string): void {
  try {
    window.localStorage.setItem(key, new Date().toISOString());
  } catch {
    // Nothing to remember it in; the Tour button still opens it.
  }
}

/** The menu screens of a module this person may open — the sidebar's own rule. */
function screensOf(module: Module, can: (permission: string) => boolean): NavItem[] {
  const group = buildNav().find((g) => g.module === module);
  return group === undefined
    ? []
    : group.items.filter((i) => i.href !== null && i.viewPermissions.every((p) => can(p)));
}

const DASHBOARD: Tour = { key: 'dashboard', module: null, steps: DASHBOARD_TOUR };

function moduleTour(module: Module, content: ModuleTour, withLists: boolean): Tour {
  const label = MODULE_LABEL[module];
  const slug = MODULE_THEME[module].slug;
  // Said only of what is numbered: Accounts numbers its billing, not its books.
  const order = content.groups.every((g) => g.flow === true)
    ? 'In the order the work goes. '
    : content.groups.some((g) => g.flow === true)
      ? 'The numbered ones go in the order the work does. '
      : '';
  const lead = `${order}You only see the screens your role opens.`;
  const list = <ScreenList module={module} content={content} />;
  return {
    key: slug,
    module,
    steps: [
      {
        target: `nav-${slug}`,
        title: `What is in ${label}`,
        body: (
          <>
            <p>{lead}</p>
            {list}
          </>
        ),
        sides: ['right'],
        wide: true,
      },
      {
        target: 'menu',
        title: `What is in ${label}`,
        body: (
          <>
            <p>The screens are in the menu, behind this button. {lead}</p>
            {list}
          </>
        ),
        wide: true,
      },
      ...(content.extras ?? []),
      ...(withLists ? LIST_STEPS : []),
    ],
  };
}

export function TourProvider({ children }: { children: ReactNode }) {
  const { user, tenantSlug, can } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  /** A tour asked for with the Tour button, by key, waiting for its screen. */
  const [requested, setRequested] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'closed' });

  // Agents and customers have no Overview figures and their own short menu.
  const staff = user !== null && !user.isExternal;
  const owner = user === null ? null : `${tenantSlug}.${user.id}`;
  const onOverview = pathname === '/';

  // The module this screen belongs to, when it has a tour and this person can
  // open at least one of its screens.
  const module = useMemo(() => {
    const m = moduleForPath(pathname);
    if (m === null || MODULE_TOURS[m] === undefined) return null;
    return screensOf(m, can).length > 0 ? m : null;
  }, [pathname, can]);

  // Every tour points at the screen it opened on: leaving it (the browser's
  // Back) ends the tour.
  useEffect(() => {
    setPhase({ kind: 'closed' });
  }, [pathname]);

  // The Overview: once its figures are drawn.
  useEffect(() => {
    if (!staff || owner === null || !onOverview || !ready || phase.kind !== 'closed') return;
    const key = `ff.tour.dashboard.${owner}`;
    if (requested === 'dashboard') {
      // Asked for with the Tour button: straight to the first step.
      setRequested(null);
      markSeen(key);
      const first = stepsOnScreen(DASHBOARD.steps)[0];
      if (first !== undefined) setPhase({ kind: 'step', tour: DASHBOARD, target: first.target });
    } else if (!hasSeen(key)) {
      markSeen(key);
      setPhase({ kind: 'welcome', tour: DASHBOARD, offered: true });
    }
  }, [staff, owner, onOverview, ready, requested, phase.kind]);

  // A module's screen: its welcome card is the module's introduction, so it
  // opens there whether offered or asked for.
  useEffect(() => {
    if (!staff || owner === null || module === null || phase.kind !== 'closed') return;
    const content = MODULE_TOURS[module];
    if (content === undefined) return;
    const slug = MODULE_THEME[module].slug;
    const key = `ff.tour.${slug}.${owner}`;
    const asked = requested === slug;
    if (!asked && hasSeen(key)) return;
    const timer = window.setTimeout(
      () => {
        setRequested(null);
        markSeen(key);
        // How a list works: in the first module tour, and in any asked for.
        const withLists = asked || !hasSeen(`ff.tour.lists.${owner}`);
        setPhase({ kind: 'welcome', tour: moduleTour(module, content, withLists), offered: !asked });
      },
      asked ? 0 : SETTLE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [staff, owner, module, requested, phase.kind, pathname]);

  const start = useCallback(() => {
    if (module !== null) {
      setRequested(MODULE_THEME[module].slug);
      return;
    }
    setRequested('dashboard');
    if (pathname !== '/') router.push('/');
  }, [module, pathname, router]);

  const close = useCallback((finished: boolean) => {
    setPhase({ kind: 'closed' });
    if (!finished) toast(AGAIN);
  }, []);

  const label = module === null ? 'Take the tour' : `Tour of ${MODULE_LABEL[module]}`;
  const value = useMemo(() => ({ start, label, setReady }), [start, label]);

  return (
    <TourContext.Provider value={value}>
      {children}
      {phase.kind !== 'closed' && owner !== null && (
        <TourDialog
          phase={phase}
          name={user?.name ?? user?.username ?? ''}
          listsKey={`ff.tour.lists.${owner}`}
          onPhase={setPhase}
          onClose={close}
        />
      )}
    </TourContext.Provider>
  );
}

/* ----------------------------------------------------------------- content */

/**
 * A module's screens, grouped as the work goes, each with what it is for.
 * Only the screens this person may open, under the menu's own labels.
 */
function ScreenList({ module, content }: { module: Module; content: ModuleTour }) {
  const { can } = useSession();
  const screens = screensOf(module, can);
  const labelOf = new Map(screens.map((s) => [s.href as string, s.label]));

  const sections = content.groups
    .map((group) => ({
      heading: group.heading,
      flow: group.flow === true,
      rows: group.screens
        .filter(([href]) => labelOf.has(href))
        .map(([href, note]) => ({ href, label: labelOf.get(href) ?? href, note })),
    }))
    .filter((section) => section.rows.length > 0);

  // A screen the tour has no words for yet is still named.
  const described = new Set(content.groups.flatMap((g) => g.screens.map(([href]) => href)));
  const rest = screens.filter((s) => s.href !== null && !described.has(s.href));
  if (rest.length > 0) {
    sections.push({
      heading: 'Also here',
      flow: false,
      rows: rest.map((s) => ({ href: s.href as string, label: s.label, note: '' })),
    });
  }

  return (
    <div className="mt-3 flex flex-col gap-3">
      {sections.map((section, i) => {
        const List = section.flow ? 'ol' : 'ul';
        return (
          <div key={section.heading ?? i}>
            {section.heading !== undefined && <p className="label-manifest mb-1.5">{section.heading}</p>}
            <List className="flex flex-col gap-1.5">
              {section.rows.map((row, n) => (
                <li key={row.href} className="flex gap-2.5 text-cell">
                  {section.flow ? (
                    <span
                      aria-hidden="true"
                      className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-module-soft font-mono text-[11px] font-semibold text-harbour"
                      data-numeric=""
                    >
                      {n + 1}
                    </span>
                  ) : (
                    <span aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-module" />
                  )}
                  <span className="min-w-0">
                    <span className="font-medium text-hull">{row.label}</span>
                    {row.note !== '' && <span className="text-steel"> — {row.note}</span>}
                  </span>
                </li>
              ))}
            </List>
          </div>
        );
      })}
    </div>
  );
}

/** The six modules a shipment goes through, this one lit, each in its own colour. */
function Journey({ current }: { current: Module }) {
  return (
    <ol aria-label="A shipment’s journey" className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-1.5">
      {JOURNEY.map((m, i) => (
        <li key={m} data-module={MODULE_THEME[m].slug} className="flex items-center gap-1">
          <span
            aria-current={m === current ? 'step' : undefined}
            className={cn(
              'rounded-full px-2 py-0.5 text-cell font-medium',
              m === current ? 'bg-harbour text-white' : 'bg-module-soft text-harbour',
            )}
          >
            {JOURNEY_LABEL[m]}
          </span>
          {i < JOURNEY.length - 1 && <ArrowRight aria-hidden="true" className="size-3 text-steel" />}
        </li>
      ))}
    </ol>
  );
}

/* ---------------------------------------------------------------- placement */

/** Between the lit area and the card. */
const GAP = 12;
/** Kept clear at the window's edge. */
const EDGE = 12;
/** Light around the thing pointed at. */
const PAD = 6;
const SIDES: readonly TourSide[] = ['bottom', 'top', 'right', 'left'];

interface Box {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

interface Size {
  w: number;
  h: number;
}

interface Spot {
  /** Where the target is. */
  target: Box;
  /** The part of the window it can be seen in: the page's scroll area, or the whole window. */
  frame: Box;
  window: Size;
}

function boxOf(r: DOMRect): Box {
  return { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
}

/** The element a step lights up, if it is on screen (a hidden sidebar has no size). */
function targetOf(step: TourStep): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(step.selector ?? `[data-tour="${step.target}"]`)) {
    const node = step.first === true ? el.firstElementChild : el;
    if (!(node instanceof HTMLElement)) continue;
    const r = node.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return node;
  }
  return null;
}

/** Nearly the same box: two steps pointing at one button (Fill from message is a screen's only action). */
function sameSpot(a: DOMRect, b: DOMRect): boolean {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return false;
  const shared = w * h;
  return shared / (a.width * a.height + b.width * b.height - shared) >= 0.9;
}

/** The steps whose targets are on screen now, the second of any two lighting the same spot left out. */
function stepsOnScreen(steps: readonly TourStep[]): TourStep[] {
  const taken: DOMRect[] = [];
  return steps.filter((step) => {
    const el = targetOf(step);
    if (el === null) return false;
    const r = el.getBoundingClientRect();
    if (taken.some((t) => sameSpot(t, r))) return false;
    taken.push(r);
    return true;
  });
}

function frameOf(el: HTMLElement): Box {
  const main = el.closest('main');
  return main === null
    ? { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight }
    : boxOf(main.getBoundingClientRect());
}

interface Layout {
  hole: Box;
  /** Null on a phone, where the card is a sheet along the bottom. */
  card: { top: number; left: number } | null;
}

function layoutFor(spot: Spot, card: Size, sides: readonly TourSide[], sheet: boolean): Layout {
  const { target, frame, window: win } = spot;
  // Padded, but never past what can be seen: a target under the top bar is cut at it.
  const lit: Box = {
    top: Math.max(target.top - PAD, frame.top, 0),
    left: Math.max(target.left - PAD, frame.left, 0),
    right: Math.min(target.right + PAD, frame.right, win.w),
    bottom: Math.min(target.bottom + PAD, frame.bottom, win.h),
  };

  if (sheet) {
    return { hole: { ...lit, bottom: Math.min(lit.bottom, win.h - card.h - GAP) }, card: null };
  }

  const clampX = (x: number) => Math.max(EDGE, Math.min(x, win.w - card.w - EDGE));
  const clampY = (y: number) => Math.max(EDGE, Math.min(y, win.h - card.h - EDGE));
  const at = (side: TourSide, b: Box): { top: number; left: number } | null => {
    switch (side) {
      case 'bottom':
        return b.bottom + GAP + card.h <= win.h - EDGE
          ? { top: b.bottom + GAP, left: clampX((b.left + b.right - card.w) / 2) }
          : null;
      case 'top':
        return b.top - GAP - card.h >= EDGE
          ? { top: b.top - GAP - card.h, left: clampX((b.left + b.right - card.w) / 2) }
          : null;
      case 'right':
        return b.right + GAP + card.w <= win.w - EDGE
          ? { top: clampY((b.top + b.bottom - card.h) / 2), left: b.right + GAP }
          : null;
      case 'left':
        return b.left - GAP - card.w >= EDGE
          ? { top: clampY((b.top + b.bottom - card.h) / 2), left: b.left - GAP - card.w }
          : null;
    }
  };

  for (const side of sides) {
    const spotAt = at(side, lit);
    if (spotAt !== null) return { hole: lit, card: spotAt };
  }
  // Too big for the card to sit beside: light the top of it and put the card under that.
  const cut: Box = { ...lit, bottom: win.h - EDGE - card.h - GAP };
  const under = cut.bottom - cut.top >= 80 ? at('bottom', cut) : null;
  if (under !== null) return { hole: cut, card: under };
  return { hole: lit, card: { top: clampY(lit.bottom - card.h - GAP), left: clampX(lit.right - card.w - GAP) } };
}

/* ------------------------------------------------------------------- dialog */

function TourDialog({
  phase,
  name,
  listsKey,
  onPhase,
  onClose,
}: {
  phase: OpenPhase;
  name: string;
  listsKey: string;
  onPhase: (phase: Phase) => void;
  onClose: (finished: boolean) => void;
}) {
  // The same breakpoint as ui/modal: below sm a dialog is a bottom sheet.
  const sheet = useMediaQuery('(max-width: 639.98px)');
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const tour = phase.tour;
  const [steps, setSteps] = useState<TourStep[]>(() => stepsOnScreen(tour.steps));
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  const [card, setCard] = useState<Size>({ w: 0, h: 0 });
  const [spot, setSpot] = useState<Spot | null>(null);

  const target = phase.kind === 'step' ? phase.target : null;
  const index = target === null ? -1 : steps.findIndex((s) => s.target === target);
  const step = steps[index];

  // What is on screen is asked again at every move: the Assistant's button,
  // for one, appears only once it has loaded.
  const move = useCallback(
    (delta: 1 | -1) => {
      const fresh = stepsOnScreen(tour.steps);
      setSteps(fresh);
      const from = target === null ? -1 : fresh.findIndex((s) => s.target === target);
      const next = fresh[from + delta];
      if (next !== undefined) onPhase({ kind: 'step', tour, target: next.target });
      else if (delta === 1) onClose(true);
    },
    [tour, target, onPhase, onClose],
  );

  // The card's size, before it is painted, so it is placed right first time.
  useLayoutEffect(() => {
    if (cardEl === null) return;
    const w = cardEl.offsetWidth;
    const h = cardEl.offsetHeight;
    if (w !== card.w || h !== card.h) setCard({ w, h });
  });

  // Follow the target every frame while the step is open: the page scrolls to
  // it, a list finishes loading, the window is resized.
  useLayoutEffect(() => {
    if (target === null) {
      setSpot(null);
      return;
    }
    let frame = 0;
    let last = '';
    const tick = () => {
      const current = tour.steps.find((s) => s.target === target);
      const el = current === undefined ? null : targetOf(current);
      if (el === null) {
        // Gone from the screen (the window narrowed past the sidebar): go to
        // whatever stands in its place now.
        const fresh = stepsOnScreen(tour.steps);
        setSteps(fresh);
        const keep = fresh[Math.min(Math.max(index, 0), fresh.length - 1)];
        if (keep === undefined) onClose(true);
        else onPhase({ kind: 'step', tour, target: keep.target });
        return;
      }
      const next: Spot = {
        target: boxOf(el.getBoundingClientRect()),
        frame: frameOf(el),
        window: { w: window.innerWidth, h: window.innerHeight },
      };
      const signature = JSON.stringify(next);
      if (signature !== last) {
        last = signature;
        setSpot(next);
      }
      frame = window.requestAnimationFrame(tick);
    };
    tick();
    return () => window.cancelAnimationFrame(frame);
  }, [tour, target, index, onPhase, onClose]);

  // Bring the step's target into view, above the sheet on a phone. Only the
  // page's own scroll area moves; the top bar and sidebar are always in view.
  useEffect(() => {
    if (step === undefined) return;
    const el = targetOf(step);
    const main = el?.closest('main') ?? null;
    if (el === null || main === null) return;
    const r = el.getBoundingClientRect();
    const frame = frameOf(el);
    const bottom = sheet ? Math.min(frame.bottom, window.innerHeight - card.h - GAP) : frame.bottom;
    if (r.top >= frame.top && r.bottom <= bottom) return;
    const room = bottom - frame.top;
    const offset = sheet || r.height > room * 0.8 ? 16 : (room - r.height) / 2;
    main.scrollBy({ top: r.top - frame.top - offset, behavior: reduceMotion ? 'auto' : 'smooth' });
    // Only on arriving at a step; card and sheet are read as they are then.
  }, [step?.target]);

  // How a list works is shown once: remembered as soon as one of its steps is.
  useEffect(() => {
    if (target !== null && LIST_TARGETS.has(target)) markSeen(listsKey);
  }, [target, listsKey]);

  // Keep the keyboard on the card's main button as steps come and go (Back
  // disappears on the first step, the welcome's buttons on leaving it).
  useEffect(() => {
    if (cardEl === null || cardEl.contains(document.activeElement)) return;
    cardEl.querySelector<HTMLElement>('[data-tour-primary]')?.focus();
  }, [cardEl, phase]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (phase.kind !== 'step') return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      move(-1);
    }
  }

  const layout = step !== undefined && spot !== null ? layoutFor(spot, card, step.sides ?? SIDES, sheet) : null;
  const placed = phase.kind === 'welcome' || (layout !== null && card.w > 0);
  const hole = layout?.hole;
  const last = index === steps.length - 1;

  const module = tour.module;
  const ModuleIcon = module === null ? Compass : MODULE_THEME[module].icon;
  const welcomeTitle =
    module === null
      ? name === ''
        ? 'Welcome'
        : `Welcome, ${name}`
      : phase.kind === 'welcome' && phase.offered
        ? `New to ${MODULE_LABEL[module]}?`
        : MODULE_LABEL[module];
  const content = module === null ? undefined : MODULE_TOURS[module];

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose(false);
      }}
    >
      <Dialog.Portal>
        {/* Holds the page still and catches its clicks; the dimming is the lit area's own shadow. */}
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade-in">
          {hole === undefined ? (
            <div className="absolute inset-0 bg-hull/50" />
          ) : (
            <div
              className="tour-spotlight absolute"
              style={{
                top: hole.top,
                left: hole.left,
                width: Math.max(0, hole.right - hole.left),
                height: Math.max(0, hole.bottom - hole.top),
              }}
            />
          )}
        </Dialog.Overlay>
        <Dialog.Content
          ref={setCardEl}
          // Start on the main button, not the first one in the card (the close cross).
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (event.currentTarget instanceof HTMLElement) {
              event.currentTarget.querySelector<HTMLElement>('[data-tour-primary]')?.focus();
            }
          }}
          // A stray click on the dimmed page should not end the tour.
          onPointerDownOutside={(event) => event.preventDefault()}
          onKeyDown={onKeyDown}
          style={!sheet && layout?.card != null ? { top: layout.card.top, left: layout.card.left } : undefined}
          className={cn(
            'fixed z-50 overflow-y-auto overscroll-contain bg-surface shadow-raised outline-none',
            sheet
              ? 'inset-x-0 bottom-0 max-h-[85dvh] rounded-t-[20px] px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2 animate-sheet-up'
              : 'max-h-[calc(100dvh-1.5rem)] rounded-card border border-line p-5 animate-dialog-in',
            !sheet &&
              phase.kind === 'welcome' &&
              'left-1/2 top-1/2 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2',
            !sheet &&
              phase.kind === 'step' &&
              (step?.wide === true ? 'w-[min(27rem,calc(100vw-1.5rem))]' : 'w-[min(22rem,calc(100vw-1.5rem))]'),
            !placed && 'opacity-0',
          )}
        >
          {sheet && <div aria-hidden="true" className="mx-auto mb-3 h-1 w-10 rounded-full bg-line" />}

          {phase.kind === 'welcome' && (
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  className="flex size-10 shrink-0 items-center justify-center rounded-card bg-linear-135 from-module to-harbour text-white shadow-manifest"
                >
                  <ModuleIcon className="size-5" />
                </span>
                <div className="min-w-0">
                  <Dialog.Title className="text-page-title text-hull">{welcomeTitle}</Dialog.Title>
                  <Dialog.Description asChild>
                    <div className="mt-1 text-body text-steel">
                      <p>{content === undefined ? TOUR_WELCOME : content.intro}</p>
                      {module !== null && JOURNEY.includes(module) && <Journey current={module} />}
                    </div>
                  </Dialog.Description>
                </div>
              </div>
              {/* On a phone the main action sits lowest, nearest the thumb. */}
              <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row">
                <Button data-tour-primary onClick={() => move(1)} className="max-sm:w-full">
                  Start the tour
                </Button>
                <Button variant="secondary" onClick={() => onClose(false)} className="max-sm:w-full">
                  Not now
                </Button>
              </div>
            </div>
          )}

          {phase.kind === 'step' && step !== undefined && (
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-1.5 h-4 w-1 shrink-0 rounded-full bg-linear-to-b from-module to-harbour" />
                <div className="min-w-0 flex-1">
                  <Dialog.Title className="text-section text-hull">{step.title}</Dialog.Title>
                  <Dialog.Description asChild>
                    <div className="mt-1 text-body text-steel">
                      {typeof step.body === 'string' ? <p>{step.body}</p> : step.body}
                    </div>
                  </Dialog.Description>
                </div>
                <Dialog.Close
                  aria-label="Close the tour"
                  className="-mr-1.5 -mt-1.5 rounded-full p-2 text-steel transition-colors duration-[120ms] hover:bg-paper hover:text-hull focus-visible:outline-2 focus-visible:outline-harbour sm:p-1.5"
                >
                  <X className="size-4" aria-hidden="true" />
                </Dialog.Close>
              </div>
              <div className="flex items-center gap-3 border-t border-line pt-3">
                <span aria-hidden="true" className="flex gap-1">
                  {steps.map((s, i) => (
                    <span
                      key={s.target}
                      className={cn('size-1.5 rounded-full', i === index ? 'bg-harbour' : i < index ? 'bg-module/50' : 'bg-line')}
                    />
                  ))}
                </span>
                <span className="font-mono text-cell text-steel" data-numeric="">
                  {index + 1} of {steps.length}
                </span>
                <span className="ml-auto flex gap-2">
                  {index > 0 && (
                    <Button variant="secondary" onClick={() => move(-1)}>
                      Back
                    </Button>
                  )}
                  <Button data-tour-primary onClick={() => move(1)}>
                    {last ? 'Finish' : 'Next'}
                  </Button>
                </span>
              </div>
              {/* A dialog does not re-read itself when its text changes; this says the new step. */}
              <p className="sr-only" aria-live="polite">
                {`Step ${index + 1} of ${steps.length}. ${step.title}. ${typeof step.body === 'string' ? step.body : ''}`}
              </p>
            </div>
          )}

          {/* A step can be gone for one frame while the tour finds its replacement; Radix still wants a title. */}
          {phase.kind === 'step' && step === undefined && <Dialog.Title className="sr-only">Tour</Dialog.Title>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
