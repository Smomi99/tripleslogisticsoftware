-- ===========================================================================
-- Debit Invoice → Give discount (owner request, 2026-12-31)
-- ===========================================================================
--
-- What a customer still owes on an issued invoice, let go. It is recorded with
-- what the books already have: a posted Journal voucher (Dr Discount, Cr the
-- income category) and the debit_invoice_receipt row that closes the due
-- (docs/MODULE_ACCOUNTS.md §23). So the only change is the action's permission,
-- as in the registry (packages/shared/src/permissions.ts).
--
-- No table changes. No role is granted it: letting money go is given on the
-- Roles matrix, and a superadmin needs no grant (§7 rule 1).
-- ===========================================================================

INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES ('ACCOUNTS', 'ACCOUNTS.DEBIT_INVOICE', 'DISCOUNT', 'ACCOUNTS.DEBIT_INVOICE.DISCOUNT', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
