-- ===========================================================================
-- FREIGHT CERTIFICATE — the date of the LC/TT/Sales Contract (owner,
-- 2026-12-09), printed beside its number as Invoice No and Exp No print theirs.
-- ===========================================================================
--
-- Affects one existing table, freight_certificate: one new nullable column.
-- Certificates already made keep an empty date and print the box blank.
-- RLS, grants and the audit trigger are table-wide, so nothing else changes.
-- ===========================================================================

-- AlterTable
ALTER TABLE "freight_certificate" ADD COLUMN "lc_date" DATE;
