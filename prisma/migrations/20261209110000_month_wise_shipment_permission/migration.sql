-- ===========================================================================
-- Report → Month-wise Shipment (owner request, 2026-12-09)
-- ===========================================================================
--
-- Every booking whose Shipment Advise has been sent, in the month of its ETD,
-- read from what is already on record. Nothing is stored for it, so the only
-- change is the feature's two permissions, REPORT.MONTH_WISE_SHIPMENT.VIEW and
-- .EXPORT, as in the registry (packages/shared/src/permissions.ts).
--
-- No table changes. No role is granted it: like the other Report screens it is
-- given on the Roles matrix, and a superadmin needs no grant (§7 rule 1).
-- ===========================================================================

INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES
  ('REPORT', 'REPORT.MONTH_WISE_SHIPMENT', 'VIEW', 'REPORT.MONTH_WISE_SHIPMENT.VIEW', CURRENT_TIMESTAMP),
  ('REPORT', 'REPORT.MONTH_WISE_SHIPMENT', 'EXPORT', 'REPORT.MONTH_WISE_SHIPMENT.EXPORT', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
