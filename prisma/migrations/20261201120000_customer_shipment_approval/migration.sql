-- ===========================================================================
-- Customer portal — approve or reject a proposed sailing (owner, 2026-12-01)
-- ===========================================================================
--
-- Awaiting approval was read only. The customer now decides there, PO by PO.
-- Two permissions, and no table, column or policy: a customer session still has
-- no write on shipment, shipment_po or shipment_schedule. The API proves the
-- booking is theirs in their session and records the decision with the same
-- function Shipment Approval uses.
-- ===========================================================================

INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES
  ('CUSTOMER', 'CUSTOMER.APPROVAL', 'APPROVE', 'CUSTOMER.APPROVAL.APPROVE', CURRENT_TIMESTAMP),
  ('CUSTOMER', 'CUSTOMER.APPROVAL', 'REJECT', 'CUSTOMER.APPROVAL.REJECT', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- A role that already shows a customer what awaits their approval lets them
-- answer it, so existing customer logins can on the day this ships. Either can
-- still be taken away on the Roles matrix, or per user with a DENY.
INSERT INTO "role_permission" ("tenant_id", "role_id", "permission_id", "created_at")
SELECT rp."tenant_id", rp."role_id", p."id", now()
  FROM "role_permission" rp
  JOIN "permission" v ON v."id" = rp."permission_id" AND v."key" = 'CUSTOMER.APPROVAL.VIEW'
  JOIN "permission" p ON p."key" IN ('CUSTOMER.APPROVAL.APPROVE', 'CUSTOMER.APPROVAL.REJECT')
ON CONFLICT ("tenant_id", "role_id", "permission_id") DO NOTHING;

-- The same for a login given the tab directly rather than by role.
INSERT INTO "user_permission" ("tenant_id", "user_id", "permission_id", "effect", "created_at", "updated_at")
SELECT up."tenant_id", up."user_id", p."id", up."effect", now(), now()
  FROM "user_permission" up
  JOIN "permission" v ON v."id" = up."permission_id" AND v."key" = 'CUSTOMER.APPROVAL.VIEW'
  JOIN "permission" p ON p."key" IN ('CUSTOMER.APPROVAL.APPROVE', 'CUSTOMER.APPROVAL.REJECT')
 WHERE up."effect" = 'ALLOW'
ON CONFLICT ("tenant_id", "user_id", "permission_id") DO NOTHING;
