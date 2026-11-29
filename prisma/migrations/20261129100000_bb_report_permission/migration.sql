-- ===========================================================================
-- Report → BB Report (owner request, 2026-11-29)
-- ===========================================================================
--
-- The Bangladesh Bank monthly return — Appendix 5, forms 97, 98 and 99 — read
-- from bookings, bills, invoices and supplier payments already on record.
-- Nothing is stored for it, so the only change is the feature's two
-- permissions, REPORT.BB_REPORT.VIEW and .EXPORT, as in the registry
-- (packages/shared/src/permissions.ts).
--
-- No table changes. No role is granted it: like the other Report screens it is
-- given on the Roles matrix, and a superadmin needs no grant (§7 rule 1).
-- ===========================================================================

INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES
  ('REPORT', 'REPORT.BB_REPORT', 'VIEW', 'REPORT.BB_REPORT.VIEW', CURRENT_TIMESTAMP),
  ('REPORT', 'REPORT.BB_REPORT', 'EXPORT', 'REPORT.BB_REPORT.EXPORT', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
