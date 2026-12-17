/*
 * The dashboard tour's steps, in order (owner, 2026-12-17; CLAUDE.md §16).
 *
 * A step lights up whatever carries its `data-tour` name. A step whose target
 * is not on the screen is skipped, which is how the tour follows §7: a person
 * without an Overview figure has no period filter to be shown, and someone
 * without the Assistant is never told about it. Two steps can share a place
 * when only one of them is ever on screen: the sidebar on a laptop, the menu
 * button on a phone.
 */

export type TourSide = 'bottom' | 'top' | 'right' | 'left';

export interface TourStep {
  /** The data-tour name it lights up. */
  target: string;
  title: string;
  body: string;
  /** Light up only the first item: for a long grid whose items look alike. */
  first?: boolean;
  /** Where the card goes beside it, in order of preference. */
  sides?: readonly TourSide[];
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
    target: 'bell',
    title: 'Notifications',
    body: 'Reminders and updates about your own work arrive here: follow-ups due, cut-offs, customer replies. Reminders come at 9:00 each morning. On the Notifications page you can have them sent to your phone too.',
  },
  {
    target: 'account',
    title: 'Your account',
    body: 'Your role and Sign out are here, and Take the tour, to see this tour again whenever you like.',
  },
];
