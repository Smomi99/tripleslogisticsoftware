-- ===========================================================================
-- Nominee agent (owner request, 2026-12-23)
-- ===========================================================================
--
-- An inquiry can name the overseas agent who nominated the business: a tick
-- box on the inquiry form, then the agent from the CRM list. That agent's own
-- login then shows the bookings made from the inquiry, the way the customer
-- portal shows a customer theirs.
--
-- What the agent sees was the owner's choice the same day: the shipment only —
-- Booking, Shipping Order, Cargo Receipt, Shipment Advise and BL — to view and
-- print. Never the quotation or the invoice (the prices charged to the
-- customer), and nothing to act on: approving the vessel and the BL draft stay
-- the customer's.
--
-- Affects: inquiry (one nullable column, its FK and index); new read policies
-- on shipment, shipping_order, cargo_receipt, cargo_receipt_line,
-- shipment_advise, shipment_advise_booking and bl_draft, for an agent session
-- only; five new agent_*_v views; two permissions. No staff or customer policy
-- changes.
-- ===========================================================================

-- ---------------------------------------------------------------- 1. column

-- Nullable: most business is not nominated, and the inquiries raised before
-- today are not guessed at. Tenant-owned target, so the composite tenant-safe
-- key (§4 rule 10) — an inquiry can never name another workspace's agent.
ALTER TABLE "inquiry" ADD COLUMN "nominee_agent_id" BIGINT;

ALTER TABLE "inquiry"
  ADD CONSTRAINT "inquiry_nominee_agent_id_fkey"
  FOREIGN KEY ("tenant_id", "nominee_agent_id") REFERENCES "agent"("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "inquiry_nominee_agent_id_idx" ON "inquiry"("nominee_agent_id");

-- ----------------------------------------------------- 2. who nominated what

-- A booking is the agent's when its quotation's inquiry names them. The agent
-- session may not read quotation (it carries the prices) and reads only the
-- inquiries shared with it for a quote, so the policy cannot walk that chain
-- itself. This function walks it as the owner and answers one question —
-- which agent nominated this quotation's inquiry — and nothing else. Same
-- narrow shape as app_next_bl_draft_seq.
--
-- The tenant is passed in, never read from the row the caller chose: the
-- policies below pass the row's own tenant_id after checking it is the
-- session's.
CREATE OR REPLACE FUNCTION app_quotation_nominee(p_tenant bigint, p_quotation bigint)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO 'public'
  AS $$
    SELECT i.nominee_agent_id
      FROM quotation q
      JOIN inquiry i ON i.id = q.inquiry_id AND i.tenant_id = q.tenant_id
     WHERE q.tenant_id = p_tenant
       AND q.id = p_quotation
       AND i.deleted_at IS NULL
  $$;

REVOKE ALL ON FUNCTION app_quotation_nominee(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_quotation_nominee(bigint, bigint) TO ff_app;

-- ---------------------------------------------------------------- 3. rows
--
-- An allow-list, as 20260823090000_agent_rls and 20260920110000 wrote theirs.
-- Every policy is FOR SELECT: an agent writes nothing here. Order matters for
-- the reason it did there: RLS applies inside a policy's own subqueries, so
-- each child reaches through `shipment`, opened first.

CREATE POLICY agent_nominee_read ON "shipment" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND deleted_at IS NULL
    AND app_quotation_nominee(tenant_id, quotation_id) = app_current_agent()
  );

-- The same states the customer is shown (20261126100000): an issued or
-- cancelled order, a confirmed receipt, a sent or cancelled advise.
CREATE POLICY agent_nominee_read ON "shipping_order" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND status IN ('ISSUED', 'CANCELLED')
    AND EXISTS (
      SELECT 1 FROM "shipment" s
       WHERE s.id = "shipping_order".shipment_id
         AND s.tenant_id = "shipping_order".tenant_id
    )
  );

CREATE POLICY agent_nominee_read ON "cargo_receipt" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND status = 'CONFIRMED'
    AND EXISTS (
      SELECT 1 FROM "shipment" s
       WHERE s.id = "cargo_receipt".shipment_id
         AND s.tenant_id = "cargo_receipt".tenant_id
    )
  );

CREATE POLICY agent_nominee_read ON "cargo_receipt_line" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "cargo_receipt" cr
       WHERE cr.id = "cargo_receipt_line".cargo_receipt_id
         AND cr.tenant_id = "cargo_receipt_line".tenant_id
    )
  );

CREATE POLICY agent_nominee_read ON "shipment_advise" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND status IN ('SENT', 'CANCELLED')
    AND sent_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "shipment" s
       WHERE s.id = "shipment_advise".shipment_id
         AND s.tenant_id = "shipment_advise".tenant_id
    )
  );

-- Keyed on the booking, like customer_read: it lists which of the agent's
-- bookings one advise covers. 20261002170000 lets only one quotation's
-- bookings share an advise, so they all have the same nominee.
CREATE POLICY agent_nominee_read ON "shipment_advise_booking" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "shipment" s
       WHERE s.id = "shipment_advise_booking".shipment_id
         AND s.tenant_id = "shipment_advise_booking".tenant_id
    )
  );

-- Read only, and never a cancelled draft. The BL tab shows where the bill has
-- got to; the draft is printed on the forwarder's side (see the router).
CREATE POLICY agent_nominee_read ON "bl_draft" FOR SELECT
  USING (
    tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND status <> 'CANCELLED'
    AND EXISTS (
      SELECT 1 FROM "shipment" s
       WHERE s.id = "bl_draft".shipment_id AND s.tenant_id = "bl_draft".tenant_id
    )
  );

-- NOT opened, and the absence is deliberate: quotation, quotation_line,
-- debit_invoice, every cost and rate table, customer, shipment_schedule and
-- its legs (the carrier's booking), shipment_po (the customer's orders), clp,
-- carrier, vessel, user, employee. Port is already open to an agent.

-- ------------------------------------------------------------- 4. columns
--
-- The column boundary, one view per tab, each the customer's view with the
-- nominee predicate in place of the customer one. security_invoker = true is
-- load-bearing for the reason it is on every portal view: without it a view
-- runs as its owner, who bypasses RLS. tenant-isolation.test.ts pins it.

CREATE VIEW "agent_shipment_v" WITH (security_invoker = true) AS
  SELECT
    s.id,
    s.tenant_id,
    s.code,
    s.shipment_type,
    s.status,
    s.exporter_name,
    s.importer_name,
    s.pol_id,
    s.pod_id,
    s.etd,
    s.eta,
    s.created_at
  FROM "shipment" s
  WHERE s.deleted_at IS NULL
    AND s.tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND app_quotation_nominee(s.tenant_id, s.quotation_id) = app_current_agent();
-- Omitted: customer_id, quotation_id, carrier_id, created_by, updated_by,
-- goods_handover_date, cancel_reason, short_close_reason.

CREATE VIEW "agent_shipping_order_v" WITH (security_invoker = true) AS
  SELECT
    so.id,
    so.tenant_id,
    so.code,
    so.shipment_id,
    s.code AS booking_code,
    s.shipment_type,
    s.pol_id,
    s.pod_id,
    so.issue_date,
    so.first_vessel_name,
    so.first_flight_no,
    so.cut_off,
    so.etd,
    so.eta,
    so.warehouse_cfs,
    so.status
  FROM "shipping_order" so
  JOIN "shipment" s ON s.id = so.shipment_id AND s.tenant_id = so.tenant_id
  WHERE so.deleted_at IS NULL
    AND so.status IN ('ISSUED', 'CANCELLED')
    AND so.tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND app_quotation_nominee(s.tenant_id, s.quotation_id) = app_current_agent();

CREATE VIEW "agent_cargo_receipt_v" WITH (security_invoker = true) AS
  SELECT
    cr.id,
    cr.tenant_id,
    cr.code,
    cr.shipment_id,
    s.code AS booking_code,
    s.shipment_type,
    cr.receipt_seq,
    cr.receive_date,
    cr.status,
    t.ctn_qty,
    t.pcs_qty,
    t.gross_weight_kg,
    t.volume_cbm
  FROM "cargo_receipt" cr
  JOIN "shipment" s ON s.id = cr.shipment_id AND s.tenant_id = cr.tenant_id
  LEFT JOIN LATERAL (
    SELECT COALESCE(sum(l.received_ctn_qty), 0)::int AS ctn_qty,
           sum(l.received_pcs_qty)::int AS pcs_qty,
           sum(l.received_gross_weight_kg) AS gross_weight_kg,
           sum(l.received_volume_cbm) AS volume_cbm
      FROM "cargo_receipt_line" l
     WHERE l.cargo_receipt_id = cr.id
       AND l.tenant_id = cr.tenant_id
       AND l.deleted_at IS NULL
       AND l.line_status = 'ACCEPTED'
  ) t ON true
  WHERE cr.deleted_at IS NULL
    AND cr.status = 'CONFIRMED'
    AND cr.tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND app_quotation_nominee(s.tenant_id, s.quotation_id) = app_current_agent();

CREATE VIEW "agent_advise_v" WITH (security_invoker = true) AS
  SELECT
    a.id,
    a.tenant_id,
    a.code,
    a.shipment_id,
    s.shipment_type,
    m.booking_codes,
    a.transit_type,
    a.pol_id,
    a.pod_id,
    a.etd,
    a.eta,
    a.house_bl_no,
    a.mbl_no,
    a.status,
    a.sent_at
  FROM "shipment_advise" a
  JOIN "shipment" s ON s.id = a.shipment_id AND s.tenant_id = a.tenant_id
  LEFT JOIN LATERAL (
    SELECT string_agg(bs.code, ', ' ORDER BY bs.id) AS booking_codes
      FROM "shipment_advise_booking" b
      JOIN "shipment" bs ON bs.id = b.shipment_id AND bs.tenant_id = b.tenant_id
     WHERE b.advise_id = a.id
       AND b.tenant_id = a.tenant_id
       AND b.deleted_at IS NULL
       AND (b.released_at IS NULL OR a.status = 'CANCELLED')
  ) m ON true
  WHERE a.deleted_at IS NULL
    AND a.status IN ('SENT', 'CANCELLED')
    AND a.sent_at IS NOT NULL
    AND a.tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND app_quotation_nominee(s.tenant_id, s.quotation_id) = app_current_agent();

-- One row per bill, as customer_bill_v, plus the live draft's id so the agent
-- can print it once the customer or the forwarder has handed it over.
CREATE VIEW "agent_bill_v" WITH (security_invoker = true) AS
  SELECT
    a.id,
    a.tenant_id,
    a.shipment_id,
    s.shipment_type,
    a.house_bl_no AS bl_no,
    m.booking_codes,
    a.pol_id,
    a.pod_id,
    d.id AS draft_id,
    d.status AS draft_status,
    d.issued_at
  FROM "shipment_advise" a
  JOIN "shipment" s ON s.id = a.shipment_id AND s.tenant_id = a.tenant_id
  LEFT JOIN LATERAL (
    SELECT string_agg(bs.code, ', ' ORDER BY bs.id) AS booking_codes
      FROM "shipment_advise_booking" b
      JOIN "shipment" bs ON bs.id = b.shipment_id AND bs.tenant_id = b.tenant_id
     WHERE b.advise_id = a.id
       AND b.tenant_id = a.tenant_id
       AND b.deleted_at IS NULL
       AND b.released_at IS NULL
  ) m ON true
  LEFT JOIN LATERAL (
    SELECT bd.id, bd.status, bd.issued_at
      FROM "bl_draft" bd
     WHERE bd.advise_id = a.id
       AND bd.tenant_id = a.tenant_id
       AND bd.deleted_at IS NULL
       AND bd.status <> 'CANCELLED'
     ORDER BY bd.id DESC
     LIMIT 1
  ) d ON true
  WHERE a.deleted_at IS NULL
    AND a.status = 'SENT'
    AND a.tenant_id = app_current_tenant()
    AND app_current_agent() IS NOT NULL
    AND app_quotation_nominee(s.tenant_id, s.quotation_id) = app_current_agent();

-- Read, and only read (20260823150000 and 20261126100000 say why).
GRANT SELECT ON
  "agent_shipment_v",
  "agent_shipping_order_v",
  "agent_cargo_receipt_v",
  "agent_advise_v",
  "agent_bill_v"
TO ff_app;

REVOKE INSERT, UPDATE, DELETE ON
  "agent_shipment_v",
  "agent_shipping_order_v",
  "agent_cargo_receipt_v",
  "agent_advise_v",
  "agent_bill_v"
FROM ff_app;

-- ---------------------------------------------------------- 5. permissions
-- Shipped with the migration, as 20261126100000 did; the seed upserts the
-- same rows from the same code constant.
INSERT INTO "permission" ("module", "feature", "action", "key", "updated_at")
VALUES
  ('AGENT', 'AGENT.SHIPMENT', 'VIEW', 'AGENT.SHIPMENT.VIEW', CURRENT_TIMESTAMP),
  ('AGENT', 'AGENT.SHIPMENT', 'EXPORT_PDF', 'AGENT.SHIPMENT.EXPORT_PDF', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- An agent login that can see its inquiries sees its nominated shipments too,
-- on the day this ships. Either can still be taken away on the Roles matrix,
-- or per user with a DENY.
INSERT INTO "role_permission" ("tenant_id", "role_id", "permission_id", "created_at")
SELECT rp."tenant_id", rp."role_id", p."id", now()
  FROM "role_permission" rp
  JOIN "permission" iv ON iv."id" = rp."permission_id" AND iv."key" = 'AGENT.INQUIRY.VIEW'
  JOIN "permission" p ON p."key" IN ('AGENT.SHIPMENT.VIEW', 'AGENT.SHIPMENT.EXPORT_PDF')
ON CONFLICT ("tenant_id", "role_id", "permission_id") DO NOTHING;

INSERT INTO "user_permission" ("tenant_id", "user_id", "permission_id", "effect", "created_at", "updated_at")
SELECT up."tenant_id", up."user_id", p."id", up."effect", now(), now()
  FROM "user_permission" up
  JOIN "permission" iv ON iv."id" = up."permission_id" AND iv."key" = 'AGENT.INQUIRY.VIEW'
  JOIN "permission" p ON p."key" IN ('AGENT.SHIPMENT.VIEW', 'AGENT.SHIPMENT.EXPORT_PDF')
 WHERE up."effect" = 'ALLOW'
ON CONFLICT ("tenant_id", "user_id", "permission_id") DO NOTHING;
