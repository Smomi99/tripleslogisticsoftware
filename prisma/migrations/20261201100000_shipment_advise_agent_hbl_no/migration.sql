-- ===========================================================================
-- Shipment Advise: Agent HBL No on an inbound booking (owner request, 2026-12-01)
-- ===========================================================================
--
-- An import's house bill is the overseas agent's, not ours. It is typed on the
-- advise after the MBL No, and BB Report reads it (with the advise's ETD as
-- its date) for the inbound lines of forms 98 and 99.
--
-- One nullable column on shipment_advise. No other table changes, no backfill:
-- existing advises simply have none yet.
-- ===========================================================================

ALTER TABLE "shipment_advise" ADD COLUMN "agent_hbl_no" VARCHAR(64);
