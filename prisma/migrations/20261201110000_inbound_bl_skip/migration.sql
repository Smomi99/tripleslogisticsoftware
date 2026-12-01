-- ===========================================================================
-- Inbound BL: the agent's HBL, or Skip BL with the agent's BL uploaded
-- (owner request, 2026-12-01)
-- ===========================================================================
--
-- An import's house bill is the overseas agent's. Its BL draft carries the
-- Agent HBL No typed on the Shipment Advise, and staff may skip drafting a BL
-- altogether by uploading the agent's BL instead (stored as Copy Doc Upload's
-- HOUSE_BL paper, copy_document — no new table).
--
--   shipment_status  gains BL_SKIPPED, after BL_ISSUED: ADVISED -> BL_SKIPPED
--                    by Skip BL, back to ADVISED when the skip is cancelled.
--   permission       DOCUMENTATION.BL_DRAFT.SKIP. Given on the Roles matrix,
--                    like every other new action; a superadmin needs no grant.
--
-- No table changes. The enum value is not used in this migration, so adding
-- it inside the migration's transaction is safe on Postgres 12+.
-- ===========================================================================

ALTER TYPE "shipment_status" ADD VALUE 'BL_SKIPPED' AFTER 'BL_ISSUED';

INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES ('DOCUMENTATION', 'DOCUMENTATION.BL_DRAFT', 'SKIP', 'DOCUMENTATION.BL_DRAFT.SKIP', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
