'use client';

import { AGENT_PORTAL_TABS, type AgentPortalTab, PORTAL_TAB_LABEL } from '@ff/shared';
import { useState } from 'react';

import { AdviseTab, BillTab, BookingTab, CargoReceiptTab, ShippingOrderTab } from './portal-tabs';
import { PageHeader } from '@/components/ui/form-layout';
import { TabPanel, Tabs } from '@/components/ui/tabs';

/**
 * Nominated Shipments — a nominee agent's own panel (owner, 2026-12-23).
 *
 * The bookings made from every inquiry that names this agent as nominee, on
 * the customer portal's own tabs: Booking, Shipping Order, Cargo Receipt,
 * Shipment Advise and BL. The shipment only — never the quotation or the
 * invoice — and view and print only (agent-shipment.route.ts). The screen
 * enforces nothing on its own: AGENT.SHIPMENT and RLS do.
 */
export function AgentShipmentScreen() {
  const [tab, setTab] = useState<AgentPortalTab>('BOOKING');
  // A tab loads when first opened and stays mounted, so coming back is instant.
  const [visited, setVisited] = useState<ReadonlySet<AgentPortalTab>>(new Set(['BOOKING']));

  function choose(next: AgentPortalTab): void {
    setTab(next);
    setVisited((seen) => (seen.has(next) ? seen : new Set([...seen, next])));
  }

  function panel(id: AgentPortalTab) {
    switch (id) {
      case 'BOOKING':
        return <BookingTab audience="AGENT" />;
      case 'SHIPPING_ORDER':
        return <ShippingOrderTab audience="AGENT" />;
      case 'CARGO_RECEIPT':
        return <CargoReceiptTab audience="AGENT" />;
      case 'ADVISE':
        return <AdviseTab audience="AGENT" />;
      case 'BL':
        return <BillTab audience="AGENT" />;
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Nominated shipments"
        description="The shipments you nominated to this forwarder: bookings, shipping orders, cargo received, shipment advises and bills."
      />

      <Tabs
        label="Nominated shipments"
        idBase="agent-shipment"
        value={tab}
        onChange={choose}
        tabs={AGENT_PORTAL_TABS.map((t) => ({ id: t, label: PORTAL_TAB_LABEL[t] }))}
      />

      {AGENT_PORTAL_TABS.map((t) =>
        t === tab || visited.has(t) ? (
          <TabPanel key={t} idBase="agent-shipment" id={t} selected={t === tab}>
            {panel(t)}
          </TabPanel>
        ) : null,
      )}
    </div>
  );
}
