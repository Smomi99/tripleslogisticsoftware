import type { Module } from '@ff/shared';

import type { TourStep } from './tour-steps';

/*
 * What each module's tour says (owner, 2026-12-17; CLAUDE.md §16).
 *
 * Each note is the screen's own description, shortened: the tour says what
 * the screen already says about itself, and invents nothing. A screen is
 * named by its menu route; the tour lists only the ones this person may open,
 * under the menu's own label. A menu screen with no note here is still listed,
 * under "Also here", so a new screen never drops out of its module's tour.
 */

export interface ScreenGroup {
  heading?: string;
  /** The screens are steps in order, and are numbered. */
  flow?: boolean;
  screens: readonly (readonly [href: string, note: string])[];
}

export interface ModuleTour {
  /** What the module is for, and where it sits in a shipment's journey. */
  intro: string;
  groups: readonly ScreenGroup[];
  /** The module's own buttons worth knowing, each skipped where it is not on screen. */
  extras?: readonly TourStep[];
}

/** A shipment's journey through the modules, drawn on the welcome card of each. */
export const JOURNEY: readonly Module[] = [
  'PURCHASE',
  'SALES',
  'CUSTOMER_SERVICE',
  'OPERATION',
  'DOCUMENTATION',
  'ACCOUNTS',
];

export const JOURNEY_LABEL: Partial<Record<Module, string>> = {
  PURCHASE: 'Purchase',
  SALES: 'Sales',
  CUSTOMER_SERVICE: 'Customer Service',
  OPERATION: 'Operation',
  DOCUMENTATION: 'Documentation',
  ACCOUNTS: 'Accounts',
};

const FILL_FROM_MESSAGE_RATES: TourStep = {
  target: 'fill-from-message',
  title: 'Fill from message',
  body: 'Paste a carrier’s or agent’s offer, or drop the file, and a draft rate is made for each lane. You check them and press Add; nothing is saved before that.',
};

const FILL_FROM_MESSAGE_INQUIRY: TourStep = {
  target: 'fill-from-message',
  title: 'Fill from message',
  body: 'Paste a customer’s email, or drop a PDF, Word file or photo, and a new inquiry is filled in for you to check, one for each route. Nothing is saved until you save it.',
};

export const MODULE_TOURS: Partial<Record<Module, ModuleTour>> = {
  PURCHASE: {
    intro:
      'Purchase is where a shipment’s journey starts. The rates you buy from carriers, airlines and agents, with the margin you add, become the price list Sales quotes from.',
    groups: [
      {
        heading: 'Buy rates',
        screens: [
          ['/purchase/sea-freight-fcl', 'Rates bought per container.'],
          ['/purchase/sea-freight-lcl', 'Rates bought per CBM.'],
          ['/purchase/air-freight-purchase', 'Air rates bought per KG, by weight break.'],
        ],
      },
      {
        heading: 'Add your margin',
        screens: [
          ['/purchase/price-addon-fcl', 'The margin on bought FCL rates. The sell price is worked out for you.'],
          ['/purchase/price-addon-lcl', 'The same, for LCL rates.'],
          ['/purchase/price-addon-air', 'The same, for air rates.'],
        ],
      },
      {
        heading: 'Price List',
        screens: [
          ['/purchase/price-list-fcl', 'Published FCL rates you can quote today. Download them for a customer.'],
          ['/purchase/price-list-lcl', 'Published LCL rates you can quote today.'],
          ['/purchase/price-list-air', 'Published air rates you can quote today.'],
          ['/purchase/tariff', 'Local charges at a port: port tariff and CFS charges.'],
        ],
      },
    ],
    extras: [FILL_FROM_MESSAGE_RATES],
  },

  SALES: {
    intro:
      'Sales & Marketing is where a customer’s request comes in. An inquiry is priced from the Price List and becomes a quotation in Customer Service.',
    groups: [
      {
        heading: 'Customer requests',
        screens: [['/sales/inquiry', 'Every customer request: price it, follow it up, and turn it into a quotation.']],
      },
      {
        heading: 'Finding new business',
        screens: [
          ['/sales/sales-lead', 'FOB export leads, from first contact to confirmed business.'],
          ['/sales/sales-lead-followup', 'Who needs a call, and every conversation already had.'],
          ['/sales/local-sales', 'Every customer with their volumes, and the meetings and calls recorded with them.'],
        ],
      },
      {
        heading: 'How it is going',
        screens: [
          ['/sales/business-matrix', 'Rates, inquiries, quotations, shipped TEUs and revenue for each trade lane.'],
        ],
      },
    ],
    extras: [FILL_FROM_MESSAGE_INQUIRY],
  },

  CUSTOMER_SERVICE: {
    intro:
      'Customer Service turns a price into a shipment. The quotation goes to the customer, and an accepted one becomes a booking, followed until it sails and arrives.',
    groups: [
      {
        flow: true,
        screens: [
          ['/cs/quotation', 'Prices sent to customers, and the ones still being built.'],
          ['/cs/shipment-booking-sea', 'Sea bookings made from an accepted quotation, and what each is waiting on.'],
          ['/cs/shipment-booking-air', 'The same, for air.'],
          ['/cs/shipment-approval', 'The vessel or flight proposed to the customer, and their answer.'],
          ['/cs/shipping-order', 'Bookings cleared to ship, and the orders issued for them.'],
          ['/cs/depart-arrive', 'Confirm departure and arrival. Each confirmation emails the customer.'],
          ['/cs/pre-alert', 'Send the destination agent the shipment’s documents.'],
        ],
      },
    ],
  },

  OPERATION: {
    intro:
      'Operation handles the cargo itself: receiving it, planning the containers, and the customs papers on the way out and on the way in.',
    groups: [
      {
        flow: true,
        screens: [
          ['/operation/cargo-receipt', 'Bookings with cargo still to arrive, and what has come in so far.'],
          ['/operation/container-load-plan', 'Which POs go in which container, then finalise the plan. Sea only.'],
          ['/operation/vgm-egm', 'Outbound: each container’s VGM, and the EGM copies.'],
          ['/operation/igm-submission', 'Inbound: the HBL No and the IGM.'],
          ['/operation/do-issue', 'Inbound: the delivery order, issued once the IGM is in, and printed.'],
        ],
      },
    ],
  },

  DOCUMENTATION: {
    intro:
      'Documentation writes the shipment’s papers: the advise to the customer, the bill of lading or air waybill, and copies of everything.',
    groups: [
      {
        flow: true,
        screens: [
          ['/documentation/shipment-advise-sea', 'Sea bookings with the cargo in and the container planned: send the advise.'],
          ['/documentation/shipment-advise-air', 'Air bookings with the cargo received: send the advise.'],
          ['/documentation/bl-draft', 'Draft the bill of lading or House Air Waybill, and get it approved.'],
          ['/documentation/bl-print', 'Approved bills waiting to be issued and printed.'],
          ['/documentation/copy-doc-upload', 'Copies of each booking’s shipping papers.'],
        ],
      },
    ],
  },

  ACCOUNTS: {
    intro:
      'Accounts is the end of a shipment’s journey: the invoice to the customer, the bills from carriers and agents, the money in and out, and the company’s books.',
    groups: [
      {
        heading: 'Billing a shipment',
        flow: true,
        screens: [
          ['/accounts/awaiting-freight-inv', 'Confirmed bookings not invoiced yet: make the invoice and send it.'],
          ['/accounts/debit-invoice', 'Every invoice to customers. Receive banks the money against it.'],
          ['/accounts/credit-invoice', 'What carriers, agents and vendors billed on each job, and what is paid.'],
          ['/accounts/receivable-payable', 'Who owes us, and whom we owe.'],
        ],
      },
      {
        heading: 'Money in and out',
        screens: [
          ['/accounts/expense', 'Money paid out, and what it was for.'],
          ['/accounts/income', 'Money received, and what it was for.'],
          ['/accounts/internal-transfer', 'Money moved between the company’s own bank and cash accounts.'],
          ['/accounts/journal', 'Entries as debits and credits: opening balances, corrections.'],
          ['/accounts/ta-da', 'Travel and daily allowance claims: made, approved, then paid.'],
        ],
      },
      {
        heading: 'Statements',
        screens: [
          ['/accounts/income-statement', 'Profit and loss.'],
          ['/accounts/shipment-profitability', 'What each invoiced booking earned.'],
          ['/accounts/balance-sheet', 'What the business owns and owes.'],
          ['/accounts/cash-flow', 'Where the money came from and went to.'],
        ],
      },
      {
        heading: 'Set up',
        screens: [
          ['/accounts/chart-of-accounts', 'Every ledger the books post to.'],
          ['/accounts/bank-setup', 'The banks and branches the company uses.'],
          ['/accounts/account-setup', 'The company’s bank accounts.'],
        ],
      },
    ],
  },

  SETTING: {
    intro:
      'Setting holds the lists every other screen picks from: ports, carriers, currencies, charges. Keep them right, and every price, booking and document is right.',
    groups: [
      {
        heading: 'Your company',
        screens: [
          ['/setting/business', 'Your name, logo, address and registration numbers, on every printed document.'],
          ['/setting/notification', 'Who the software writes to, and how each team’s letters are signed.'],
        ],
      },
      {
        heading: 'Places and carriers',
        screens: [
          ['/setting/port', 'Sea ports and airports.'],
          ['/setting/carrier', 'Shipping lines and airlines.'],
          ['/setting/vessel', 'Ships and aircraft, each under its carrier.'],
        ],
      },
      {
        heading: 'Money and charges',
        screens: [
          ['/setting/currency', 'Exchange rates, in your base currency.'],
          ['/setting/cost-head', 'The charges you bill and pay, and the unit of each.'],
        ],
      },
      {
        heading: 'Cargo and pricing',
        screens: [
          ['/setting/commodity', 'What your customers ship, and the items under each.'],
          ['/setting/goods-type', 'How cargo is sorted for pricing: textile, non-textile, DG.'],
          ['/setting/container-size', 'The box sizes you quote.'],
          ['/setting/rate-tier', 'What a rate is priced per: a container size, a CBM band or a weight break.'],
        ],
      },
      {
        heading: 'Terms and sources',
        screens: [
          ['/setting/tos', 'Incoterms: who carries cost and risk on each leg.'],
          ['/setting/mode', 'Where the carrier takes the cargo, and where it hands it back.'],
          ['/setting/inquiry-source', 'Where inquiries come from, so the win rate can be read per channel.'],
        ],
      },
    ],
  },

  CRM: {
    intro:
      'CRM keeps the people and companies you work with: customers, overseas agents, vendors, your own staff, and their sign-in accounts.',
    groups: [
      {
        screens: [
          ['/crm/customer', 'The shippers and consignees you book for, and their contact persons.'],
          ['/crm/agent', 'Overseas partners: what they handle, where they cover, their networks.'],
          ['/crm/vendor', 'Suppliers you buy from: coloaders, transporters, agents.'],
          ['/crm/employee', 'Your own staff, with CV, salary and service contract.'],
          ['/crm/user', 'Sign-in accounts for your staff and the companies you work with.'],
        ],
      },
    ],
  },

  ADMIN: {
    intro:
      'Admin decides who can see and do what. A role grants a set of permissions; one person’s own permissions can add to it or take from it.',
    groups: [
      {
        screens: [
          ['/admin/role', 'Templates that grant a set of permissions.'],
          ['/admin/user-permission', 'One person’s permissions: allowed, denied, or as their role says.'],
        ],
      },
    ],
  },

  REPORT: {
    intro:
      'Report reads what the other modules have recorded, so it is only as complete as they are. Pick the period, then read it.',
    groups: [
      {
        screens: [
          ['/report/month-wise-shipment', 'Every booking whose Shipment Advise has been sent, by the month of its ETD.'],
          ['/report/bb-report', 'The Bangladesh Bank monthly return: Appendix 5, forms 97, 98 and 99.'],
        ],
      },
    ],
  },
};
