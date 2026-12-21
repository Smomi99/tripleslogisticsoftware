import type { ReactNode } from 'react';

/*
 * The tours' steps (owner, 2026-12-17; CLAUDE.md §16).
 *
 * A step lights up whatever carries its `data-tour` name (or matches its
 * selector). A step whose target is not on the screen is skipped, which is how
 * a tour follows §7: what a person may not open is never drawn, so it is never
 * toured. Two steps can share a place when only one of them is ever on screen:
 * the sidebar on a laptop, the menu button on a phone.
 */

export type TourSide = 'bottom' | 'top' | 'right' | 'left';

export interface TourStep {
  /** Its name, and the data-tour name it lights up. */
  target: string;
  /** Lights the first visible match of this instead, for a part no shared component draws. */
  selector?: string;
  title: string;
  body: ReactNode;
  /** Light up only the first item: for a long grid whose items look alike. */
  first?: boolean;
  /** Where the card goes beside it, in order of preference. */
  sides?: readonly TourSide[];
  /** A wider card, for a step that lists screens. */
  wide?: boolean;
}

export const TOUR_WELCOME =
  'This one-minute tour shows you around: where your screens are, what the figures on the Overview mean, and where reminders arrive.';

export const DASHBOARD_TOUR: readonly TourStep[] = [
  {
    target: 'sidebar',
    title: 'Your modules',
    body: 'Every screen you can open is here, grouped by module. You only see what your role allows. Each module has its own colour: open one of its screens and the stripe along the top, the buttons and the links take that colour, so you always know where you are.',
    sides: ['right'],
  },
  {
    target: 'menu',
    title: 'Your modules',
    body: 'Tap here for the menu: every screen you can open, grouped by module. You only see what your role allows. Each module has its own colour, and a screen takes its module’s colour, so you always know where you are.',
  },
  {
    target: 'period',
    title: 'Choose the period',
    body: 'Today, This month, Last 6 months, This year, or dates of your own. Every figure and chart below follows it, compared with the period just before.',
  },
  {
    target: 'headlines',
    title: 'Headline figures',
    body: 'The numbers that matter most. Each one says how it changed: green when that is good, red when it is not. Click a figure to open the list behind it.',
  },
  {
    target: 'charts',
    title: 'Charts',
    body: 'How the work has moved over the period. Sea is always blue and air always orange. Where a chart has Show table, it lists the exact numbers.',
    first: true,
  },
  {
    target: 'modules',
    title: 'Jump to a module',
    body: 'A card for each module you can open, with all its screens one click away.',
  },
  {
    target: 'assistant-ask',
    title: 'Ask the Assistant',
    body: 'Ask in plain words, in English or Bangla, such as “Which quotations are waiting?”, and it searches your lists for the answer. My day, inside it, shows what needs you today.',
  },
  {
    target: 'assistant-my-day',
    title: 'My day',
    body: 'What needs you today, counted from your own lists: follow-ups due, quotations waiting, shipments ready to invoice.',
  },
  {
    target: 'search',
    title: 'Search everything',
    body: 'Type a number or a name to find it: a shipment by its HBL, MBL, container or carrier booking number, a rate, an inquiry, a quotation, an invoice, a customer, agent, carrier or vendor, or any screen of the menu. Press Ctrl K (⌘ K on a Mac) from any screen.',
  },
  {
    target: 'bell',
    title: 'Notifications',
    body: 'Reminders and updates about your own work arrive here: follow-ups due, cut-offs, customer replies. Reminders come at 9:00 each morning. On the Notifications page you can have them sent to your phone too.',
  },
  {
    target: 'account',
    title: 'Your account',
    body: 'Your name and role, and Sign out.',
  },
  {
    target: 'tour-button',
    title: 'A tour any time',
    body: 'Press Tour whenever you need a hand. Here it shows this tour again; inside a module, it shows that module’s screens and how they fit together.',
  },
];

/**
 * How a list screen works. Every list screen is built the same way (§8), so
 * this is shown once, in the first module tour a person takes, and again only
 * when they ask for a tour with the Tour button. Each step is skipped on a
 * screen without that part (a report has no Add, a form has no list).
 */
export const LIST_STEPS: readonly TourStep[] = [
  {
    target: 'page-action',
    title: 'The main buttons',
    body: 'What this screen is for starts here: + New inquiry, Add customer, Download Excel and the like. You only see the buttons your role lets you use.',
  },
  {
    target: 'list-search',
    selector: 'main input[type="search"]',
    title: 'Find a record',
    body: 'Type part of a name or a code, and the list narrows to match. The filters beside it narrow it further.',
  },
  {
    target: 'list-table',
    title: 'The list',
    body: 'Click a column heading to sort by it. Under the list: how many records there are, Density for tighter rows, and Previous and Next to turn the page. On a phone each record is a card, with Sort by above.',
  },
  {
    target: 'row-actions',
    title: 'Each record’s buttons',
    body: 'What you can do with one record, such as View or Edit, and More ▾ for the rest. Nothing is ever deleted: Deactivate keeps a record and its history, and Activate brings it back.',
  },
];

export const LIST_TARGETS: ReadonlySet<string> = new Set(LIST_STEPS.map((s) => s.target));
