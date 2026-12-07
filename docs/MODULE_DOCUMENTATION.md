# MODULE SPEC — DOCUMENTATION: SHIPMENT ADVISE & BL DRAFT — **v1, transcribed from `Design (6).xlsx`**

> **How to use.** Start a Claude Code session with:
> *"Read CLAUDE.md, then /docs/MODULE_DOCUMENTATION.md. We are building Phase A. Show me the schema
> before any migration."*
> `CLAUDE.md` governs stack, tenancy, RBAC, screen patterns and design tokens.
> **Depends on** `/docs/MODULE_BOOKING_CARGO.md` (shipment, PO, cargo line, schedule, shipping
> order, cargo receipt) and `/docs/MODULE_CLP.md` + `CR-002` (container plan, stuffing, EFR).
> **Contains change requests** against both — see §3.8 and §7.2.
> Nothing here is invented: every field comes from a sheet cell. Everything I could not find in a
> sheet is in §12 as a question, not in the schema.

---

## 0A. BUILD STATUS — 2026-09-20

| Phase | State |
|---|---|
| A · Schema | **done** — 5 tables, 3 enums, 2 shipment statuses |
| B · Migration, permissions, seed | **done** — `20260920100000_documentation_module`, registry + seed applied |
| C · Shipment Advise — Sea | **done** — worklist, prefill, PO grid, save, HBL, send, cancel |
| D · Shipment Advise — Air | **done** — same screen, `shipment_type`-driven (§3.7's default) |
| E · BL Draft + List + templates | **done** except the print document (see below) |
| F · Customer access | **done** — CR-004 steps 1–3, portal router, `/portal/shipment` |
| G · Documents and mail attachments | **done** — both PDFs, attached on send |

**Also built, after the first pass:**

- **The two PDF documents.** `shipment-advise-pdf.ts` renders the sheet's header
  block and PO grid with its totals row, landscape, the House BL number set
  where the eye lands. `bl-draft-pdf.ts` draws the bill on the boxed geometry of
  the client's sheet, **watermarked DRAFT until the draft is approved** — a page
  that can be mistaken for an original is the one way this document does real
  damage. `Download & Print` and `Print` are wired on the staff screens and on
  the customer's.
- **Mail attachments**, on §12 Q4's own default. `email_log.attachments` holds
  storage keys rather than bytes, the worker reads them at send time, and a
  missing file logs and sends the letter anyway rather than swallowing it. The
  rendered document is stored once and its key written to `pdf_file`, so what
  the customer receives is the page the operator printed.
- **A BL template screen** at `/documentation/bl-template`, reached from the BL
  Draft tab rather than the sidebar — the client's menu has `Make Templet` and
  `Use Templet` and no third item.

**Still not built, and deliberately:**

1. **The rest of the portal columns** (§7.3, §12 Q7) — Inquiry List, Quotation
   List, Shipment Booking, Shipment status, Financial Statement on the Customer
   column, and the Agent column's three. No wireframes exist for any of them.
2. **Copy Doc upload** (Menu K8) — the last screen in the Documentation module.
   **BL Print (K7) is built — §13, 2026-09-26.**

**The air waybill — §14, 2026-10-15.** An air booking now runs the whole chain
without a CLP and ends in a House Air Waybill on the client's own form, drafted,
approved, issued and printed through the BL Draft and BL Print screens.

**Two deviations worth recording.** `runtimeDatabaseUrl` no longer falls back to
the owner connection in production — CR-004 F6; it now refuses to boot, because
an API silently running with row level security switched off is the wrong thing
to be quiet about.

**And one from §4:** `bl_template` carries `TOGGLE_STATUS`
rather than `DELETE`. CR-002 keeps DELETE inside Settings and CRM, and a
permission test enforces it; a template under a transactional module retires by
going inactive instead, which is all §8's Action column ever offers.

---

## 0. SOURCE — WHAT ARRIVED

`docs/Design (6).xlsx`, 2026-09-20. Four sheets are new work; the Menu sheet moved under them.

| Sheet | Screen | State |
|---|---|---|
| `Shipment Advise.-Sea` | Documentation → Shipment Advise - Sea | **new** |
| `Shipment Advise-Air` | Documentation → Shipment Advise - Air | **new** |
| `BL Draft-outbound` | Documentation → BL Draft - Sea (staff) | **new** |
| `BL Draft-outbound-Customer` | The same document, drafted by the customer | **new** |
| `Menu` K3–K8 | `shipment Advise-Sea` · `shipment Advise-Air` · `BL Draft-Sea` · **`BL Draft List`** · `BL Print` · `Copy Doc upload` | `BL Draft List` is new; CLAUDE.md §3 did not have it |
| `Menu` V2–V6 / W2–W7 | **Agent** and **Customer** menu columns | new; of these only `AGENT.INQUIRY` exists today |

Already built and unaffected: every other sheet in the workbook.

---

## 1. WHERE THIS SITS

```
… Cargo Receipt → CLP → physical stuffing → ► SHIPMENT ADVISE ◄ → ► BL DRAFT ◄ → BL Print → EGM/SI → Debit Note
```

The Menu sheet's own chain (F17):
`Quotation > Shipment Booking > Shipment Approval > Shipping Order > Cargo Receipt > CLP > Stuffing >
Shipment Advise > EGM > SI Submission > BL Issue > Debit Note`.

Two facts follow from the chain, and they decide most of the design:

1. **The advise is the first document that needs a finalised CLP.** Its PO grid, stuffing date and
   container facts have no other source (sheet: *"PO details will pull from CLP"*).
2. **The BL draft needs the advise.** The BL Draft list carries `House BL No` and `MBL No` as
   columns, and those two numbers are born on the advise (`P18 = Auto generate`, `Q18 = entry`).
   A BL draft cannot be started before its advise exists.

---

## 2. WHAT THE SHEETS SAY

Transcribed, not summarised. Where a cell is quoted, it is the authority.

### 2.1 Shipment Advise — Sea (`Shipment Advise.-Sea`)

**List** (row 6) — one row per **booking**, with a `Search` box (N5):

`Booking NO · S/O NO · CLP NO · Customer · Exporter · Commodity · Shipment Type · POL/AOL ·
POD/AOD · Required Container · Carrier · Stuffing date · Action`

Action = **`Make Shipment Advise`** (single button, opens the form below).
Sample row: `BOO-01 · so-1 · Shafidi · Shafidi · Jute · Sea · Chittagong · Humburg ·
20STD(1) + (40HC(1) · SITC`.

**Form header** (rows 12–15):

| Cell | Field | The sheet's note |
|---|---|---|
| B12 | Carrier | `SITC` |
| B13 | Transit type | `Direct / Indirect` |
| B14 | 1st Leg Vessel · POL · POD · ETD · ETA | M14: *"Approved vessel schedule will show"* · M15: *"If required then change the approved vsl schedule"* |
| Q14 | `TSL+26+09+001` | an example number written beside the schedule block — see §12 Q3 |

**PO grid** (row 17), headed B16 *"PO details will pull from CLP"*:

`PO · Item · SKU · CTN Qty · PCS Qty · PO's Total N.WT · PO's Total G.WT · L · W · H ·
PO's Total CBM · Cargo Rvt dt · Stuffing dt · EFR No · House BL No · MBL No`

- Rows 18–20 are three PO lines; **row 21 is a totals row** — `3 PO · 780 · 11000 · 11300 · 12100 · 28`.
- **Columns M–Q are merged across all three PO rows** (`M18:M20`, `N18:N20`, `O18:O20`, `P18:P20`,
  `Q18:Q20`). Cargo Rvt dt, Stuffing dt, EFR No, House BL No and MBL No are therefore **one value
  for the whole advise**, not one per PO. This is the most load-bearing detail on the sheet — see §3.1.
- `P18 = Auto generate` (House BL No), `Q18 = entry` (MBL No).

**Footer:** B24 *"(Email id of customer. Auto fill of customer id and other will be additional)"* ·
B26 buttons **`Save` · `Save & Send` · `Download & Print`** · B29 *"Email Subject: Shipment Advise
of Booking no :"*.

### 2.2 Shipment Advise — Air (`Shipment Advise-Air`) — deltas only

- **List drops** `CLP NO` and `Required Container`; **adds** `Gross Weight` (`521 Kg`); `Carrier`
  becomes `Airlines` (`BG`); `POL/AOL → AOL`, `POD/AOD → AOD`. `Stuffing date` **stays**.
- **Header:** `Airline` (`Bangladesh Biman`) · `Transit type` · `1st Leg Flight · AOL · AOD ·
  Departure dt & time · Arrival Date & Time`. Note the air legs carry **time**; the sea legs do not.
- **PO grid adds** `Chargeable weight` (M17) and ends with `HAWB No` (auto generate) · `MAWB No` (entry).
- B16 still reads *"PO details will pull from CLP"* — but the Menu sheet says at I23
  **"No need CLP for Air Shipment."** These contradict. See §3.7 and §12 Q1.
- Same three buttons. No email-subject line was written on the air sheet.

### 2.2A Agent HBL No on an inbound advise — owner request, 2026-12-01

An import's house bill is issued by the overseas agent, not by us (inbound skips BL Draft and BL
Print, Menu F44). On an **inbound** booking the advise header gains **`Agent HBL no`** (air:
`Agent HAWB no`), typed, right after `MBL no`. Stored in `shipment_advise.agent_hbl_no`
(varchar 64, nullable — migration `20261201100000_shipment_advise_agent_hbl_no`; affects
`shipment_advise` only). The API refuses it on an outbound or cross-border booking. It is saved
with the header while the advise is a draft, and — with `MBL no` — by **`Save bill numbers`** once
it has been sent (§2.2B).

**BB Report** reads it for every inbound line (forms 98 and 99): `HBL No` is the sent advise's
Agent HBL no (the IGM Update HBL when that is blank), `HBL Date` is the advise's ETD, and the
advise's `MBL No` fills `MBL No`, dated with the same ETD as an outbound line's MBL is dated with
its house bill. A draft advise's numbers wait until it is sent, as the debit note's import MBL does.

**Debit note** (owner, 2026-12-01) reads it the same way: on an import the printed `HBL No`
(air: `HAWB No`) is the sent advise's Agent HBL no, never our generated house bill number, and
the line is left off until the Agent HBL is typed. The debit invoice **screen** shows `HBL No` and
`MBL No` (air: `HAWB No` / `MAWB No`) from the same lookup, so the two cannot disagree; the screen
shows a dash where the print leaves a line off.

The advise's ETD is also what **places every BB Report line in its period** (owner, 2026-12-01),
outbound and inbound alike: the advise's ETD (an inbound booking's sent advise), else the booking's
own ETD, else — with no ETD on record — the line's old date (Laden on Board, or the inbound arrival
confirmation), so no line goes missing. Which bookings qualify: an issued house bill outbound; inbound,
a sent advise or a confirmed arrival — Bangladesh Bank wants a shipment in the month of its ETD, so
the arrival is not waited for (owner, 2026-12-07). An outbound HBL is still printed with its Laden on
Board date.

### 2.2B An import's BL: the agent's HBL, or Skip BL — owner request, 2026-12-01

An import's house bill is the overseas agent's, so on an **inbound** booking (sea and air alike):

1. **The BL carries the agent's number.** `bl_draft.bl_no` is the advise's `Agent HBL no`, never
   our `house_bl_no`. With no Agent HBL on the sent advise the draft is refused (`NO_AGENT_HBL`) and
   the BL tab says to type it first (owner's choice over falling back to our number).
2. **Bill numbers on a sent advise.** `PATCH /shipment-advise/:id/bill-numbers` (Shipment Advise
   EDIT) saves `MBL no` and `Agent HBL no` on a draft or **sent** advise — on exports too, for the
   MBL — since they arrive from the carrier and the agent after the advise has gone. The rest of a
   sent advise still changes only by cancel and reissue. A BL draft not yet approved takes a new
   Agent HBL as its number; once a BL is approved its numbers are fixed (cancel the BL first).
3. **`Skip BL`** (new action `DOCUMENTATION.BL_DRAFT.SKIP`) on the BL tab of an advised import with
   no live BL draft. The agent's BL must be uploaded (owner) — unless a House BL copy is already on
   file — and is stored as Copy Doc Upload's **House BL** paper (`copy_document` HOUSE_BL), one per
   booking on the advise. Every booking on the advise moves `ADVISED → BL_SKIPPED` (new status).
   **`Cancel the skip`** (BL Draft CANCEL) returns them to `ADVISED`; the file stays on file.
   While skipped, no BL draft can be made and the advise cannot be cancelled.
4. `BL_SKIPPED` sits with the drafted and issued bills: the Shipment Advise list's *Advised* view,
   a new *Skipped* view on the BL Draft list, and Accounts' ready-to-invoice stage. BL Print never
   lists it — there is no bill of ours to issue.
5. Where an import's house bill number is shown — the BL tab, the BL Draft list's line and Copy Doc
   Upload's *House BL No* — it is the Agent HBL (Copy Doc: else IGM Update's HBL).

Migration `20261201110000_inbound_bl_skip`: `shipment_status` gains `BL_SKIPPED`; permission
`DOCUMENTATION.BL_DRAFT.SKIP`. No table changes.

### 2.3 BL Draft — Sea, staff (`BL Draft-outbound`)

Title: *"BL draft ( Only for Outbound shipment-Sea)"*. B12: *"Internal Customer Service team will use"*.

**List** = the advise list plus `Importer`, `House BL No`, `MBL No`; `Required Container` becomes
`Container Qty`; Action = **`Make BL draft`**.

**Form** — a real bill of lading, laid out as one:

| Block | Fields |
|---|---|
| Parties | `Shipper` (B13) · `Consignee` (B20) · `Notify Party` (B27) · `Also Notify Party` (G27) |
| References | `Manifest No` (G13) · `Bill of Lading Number` (L13) · `Export References` (G15) · `Forwarding Agent-References` (G20) · `Point & Country of Origin` (G26) |
| Routing | `Pre-Carriage By(mode)*` · `Place of Reciept*` (both starred = required) · `Ocean Vessel/Voyage` · `Port of Loading` · `Port of Discharge` · `Place of Delivery` |
| Delivery agent | `For Delivery of Goods Please Apply to:` (G34), with H37: *"There will be an option to select the agent."* |
| Cargo | `Marks and Numbers Container and Seal Numbers` (B40) — `container no / size` (D42), `seal` (D43), free `text input` (G43) · `Numbers and Description of Packages and Goods` (F40) · `Gross Weight ( KG)` (K40) · `Measurement(cubic meters)` (L40) |
| Foot | `Freight Payable at` · `No. of Original BL` · `Laden on Board Date` · `( email id of customer )` |
| Buttons | **`Draft` · `Make Templet` · `Save & Send` · `Print`** |

`Use Templet` sits at N13, beside the BL number.

### 2.4 BL Draft — the customer's copy (`BL Draft-outbound-Customer`) — deltas only

Same list, same form, four differences — and they are the whole feature:

1. `Shipper` is labelled **Shipper ( Exporter)**, `Notify Party` becomes **Notify Party(Importer)** —
   the customer is told which party each block means.
2. **`Pull`** appears under both (B16, B29): the customer pulls their own saved party details in
   rather than typing an address twice.
3. The internal-only notes are gone — no *"Internal Customer Service team will use"*, and no agent
   selector note. **The customer does not choose the destination agent.**
4. The third button is **`Save & Submit`**, not `Save & Send`. The customer hands the draft to the
   forwarder; the forwarder is the one who sends anything outward.

### 2.5 Menu sheet — the two portal columns

| Agent (V) | Customer (W) |
|---|---|
| RFQ (Live Inquiry) — **built** | Inquiry List |
| Nomination | Quotation List |
| Shipment status | Shipment Booking — Y5: *"Shipment booking + List + Approval will be in one page with link"* |
| Financial Statement | Shipment status |
| | Financial Statement |

**The customer column does not list BL Draft**, yet a customer BL-draft screen exists on its own
sheet. See §12 Q6 — my reading is that it opens from the customer's own shipment row, which is
exactly the child-screen pattern of CLAUDE.md §8, not a menu item.

---

## 3. ARCHITECTURAL DECISIONS

### 3.1 One advise per booking. One House BL per booking.

The merged M–Q columns say so, and it agrees with what the client already confirmed for the CLP:
CR-002 Addendum H reads *"one, `EFR-001` (\"1 HBL\")"* for an FCL booking and *"one per booking"*
for LCL. So:

- **HBL is per booking**, never per container. An LCL box holding three bookings produces three
  HBLs — one per booking — and one MBL.
- A booking whose cartons span two containers still has **one** advise and **one** HBL.

`shipment_advise` therefore hangs off `shipment`, and the container is a detail inside it.

> **Amended by CR-005 (2026-10-02).** Bookings of one quotation received under the **same EFR**
> share **one** advise, **one** House BL and **one** BL draft. An advise now covers a set of
> bookings (`shipment_advise_booking`); `shipment_advise.shipment_id` is the booking it was made
> from. A booking with no EFR, or with more than one, still gets an advise of its own, as above.
> See [CR-005-one-advise-per-efr.md](CR-005-one-advise-per-efr.md).

### 3.2 The advise is a snapshot, not a live view of the CLP

The advise is a letter that went to a customer at a moment in time. If a CLP is cancelled and
rebuilt next week, the advise the customer is holding must not silently change underneath them —
this is the rule `email_log` already follows (*"rendered when queued, not when sent"*).

So `shipment_advise_line` **stores** the pulled values (PO, item, SKU, cartons, pcs, weights,
dimensions, CBM, chargeable weight, EFR, stuffing date, cargo-receipt date, source CLP) rather than
joining them at read time. The pull is a build step: re-runnable while the advise is `DRAFT`, frozen
the moment it is sent.

### 3.3 The advise allocates the House BL number; the BL draft reads it

`P18 = Auto generate` sits on the advise, and the BL Draft list shows `House BL No` as a column it
already has. So the number is allocated when the advise is **created** — not when it is sent, because
the BL Draft list has to show it and a draft advise is still a real record.

`MBL No` is typed on the advise (`Q18 = entry`) and is nullable — the carrier often issues it later.

### 3.4 The BL's party blocks are free text, and the document owns them

A bill of lading's Shipper / Consignee / Notify blocks are addresses as they must appear on the
document, line breaks included — never a foreign key rendered at print time. They are **pulled once**
from the shipment (exporter / importer name and address, which `shipment` already stores as text)
and then belong to the draft. A later correction to the customer master must not rewrite a BL that
has been sent to a carrier.

### 3.5 `Make Templet` / `Use Templet` is a reusable party block

`bl_template` stores the blocks a forwarder retypes on every shipment for the same customer —
shipper, consignee, notify, also-notify, freight payable at, number of originals, delivery agent.
Scoped to a customer when saved from that customer's draft; workspace-wide when not.

### 3.6 The customer's BL draft is the same row, in a different state

Not a second table, not a copy. One `bl_draft`, with:

- `origin ENUM('STAFF','CUSTOMER')` — who started it, which is what the two sheets differ on;
- a status that carries the hand-off: the customer's `Save & Submit` moves `DRAFT → SUBMITTED`, and
  from there it is the forwarder's document to finish.

Two tables would mean two schemas, two PDFs and two sets of validation drifting apart, for one
document that only ever has one final version.

### 3.7 Air: the CLP contradiction

`MODULE_CLP.md` §9 already ruled that air is ULD build-up and **a separate, unbuilt module**; the
Menu sheet agrees (*"No need CLP for Air Shipment"*); the air advise sheet says the grid pulls from
the CLP. Until the client rules (§12 Q1), the **working default** is:

- the air PO grid is built from **confirmed cargo receipts** (`ACCEPTED` lines) — the same pool the
  CLP itself allocates from, so the numbers are identical either way;
- `EFR No` comes from those receipts, exactly as `lib/clp-efr.ts` already resolves it;
- `Stuffing dt` is a **typed field** on the air advise, because with no CLP nothing else knows it.

### 3.8 Two new shipment statuses — a change request against `MODULE_BOOKING_CARGO`

Both new screens are worklists of bookings, and every worklist in this product is
`SHIPMENT_WORKLISTS` narrowed by `shipment.status`. The status machine stops at `CARGO_RECEIVED`
today — finalising a CLP moves nothing — so neither queue can be expressed without adding:

```
CARGO_RECEIVED ─► ADVISED ─► BL_DRAFTED         (+ CANCELLED / SHORT_CLOSED from each)
```

- `ADVISED` — set when the advise is **sent**, not when it is saved. A draft advise is not an event
  the customer has seen.
- `BL_DRAFTED` — set when a BL draft reaches `APPROVED`. `BL_ISSUED` came with BL Print (§13).

The alternative, if the client would rather not grow the enum: derive both queues from document
existence (*has a FINAL CLP and no SENT advise*). It works, but the booking list's Status column then
stops telling the truth after cargo receipt, and §5.1's *"an explicit enum, never a set of booleans"*
is the rule this codebase has followed everywhere else. **Recommendation: add the two.**

---

## 4. SCHEMA

Every table takes the CLAUDE.md §4 standard columns (`tenant_id` first and indexed, `id`, `code`,
`is_active`, `created_at/by`, `updated_at/by`, `deleted_at`) and the §4 rule 10 composite FKs. Listed
below is only what is specific to this module.

```
enum advise_status        DRAFT | SENT | CANCELLED
enum bl_draft_status      DRAFT | SUBMITTED | APPROVED | SENT | CANCELLED
enum bl_draft_origin      STAFF | CUSTOMER

shipment_advise                                        -- one per booking (§3.1)
  shipment_id        FK → shipment      UNIQUE(tenant_id, shipment_id) WHERE deleted_at IS NULL
  code               'SA-2026-000001'   (formatDocumentNo, prefix SA)
  series_year
  schedule_id        FK → shipment_schedule   -- the APPROVED one it was built from; nullable
  carrier_id         FK → carrier             -- sea: Carrier · air: Airline
  transit_type       DIRECT | INDIRECT        -- existing enum
  first_vessel_id    FK → vessel   nullable   -- sea
  voyage_no          text          nullable   -- sea
  first_flight_no    text          nullable   -- air
  pol_id / pod_id    FK → port                -- POL/AOL, POD/AOD: an overridable copy of the schedule
  etd / eta          timestamptz              -- sea shows the date, air shows date & time (§2.2)
  stuffing_date      date          nullable   -- air only; sea reads it from the CLP (§3.7)
  house_bl_no        text                     -- allocated on create (§3.3) — HBL or HAWB
  mbl_no             text          nullable   -- typed — MBL or MAWB
  status             advise_status
  sent_at / sent_by / email_log_id
  pdf_file           text          nullable
  -- totals, frozen with the lines (row 21 of the sheet)
  total_po_count, total_ctn_qty, total_pcs_qty,
  total_net_weight_kg, total_gross_weight_kg, total_volume_cbm,
  total_chargeable_wt_kg                                -- air

shipment_advise_line                                    -- one per cargo line, in PO order
  advise_id              FK → shipment_advise
  shipment_po_id         FK → shipment_po
  shipment_cargo_line_id FK → shipment_cargo_line
  clp_id                 FK → clp      nullable         -- null on air (§3.7)
  po_no, item_code, sku
  ctn_qty, pcs_qty, net_weight_kg, gross_weight_kg,
  carton_length_cm, carton_width_cm, carton_height_cm,
  volume_cbm, chargeable_wt_kg
  cargo_receipt_date     date nullable
  stuffing_date          date nullable                  -- the CLP's load_datetime
  efr_no                 text nullable

bl_draft
  shipment_id        FK → shipment
  advise_id          FK → shipment_advise               -- §3.3, where the BL number came from
  code               'BLD-2026-000001'
  series_year
  origin             bl_draft_origin
  bl_no              text                               -- = advise.house_bl_no, copied at create
  manifest_no        text nullable
  shipper_text       text                               -- §3.4, free text with line breaks
  consignee_text     text
  notify_text        text
  also_notify_text   text nullable
  export_references           text nullable
  forwarding_agent_references text nullable
  point_country_of_origin     text nullable
  pre_carriage_by_mode_id     FK → mode   NOT NULL      -- starred on the sheet
  place_of_receipt            text        NOT NULL      -- starred on the sheet
  delivery_agent_id           FK → agent  nullable      -- staff-only field (§2.4 rule 3)
  delivery_agent_text         text nullable
  ocean_vessel_voyage         text nullable
  pol_id / pod_id             FK → port
  place_of_delivery           text nullable
  packages_description        text nullable             -- F40, free text
  marks_and_numbers           text nullable             -- G43, free text beside the container list
  gross_weight_kg             numeric(18,3)
  measurement_cbm             numeric(18,4)
  freight_payable_at          text nullable
  original_bl_count           int  nullable
  laden_on_board_date         date nullable
  status                      bl_draft_status
  submitted_at / submitted_by                           -- the customer's Save & Submit
  approved_at / approved_by
  sent_at / sent_by / email_log_id
  pdf_file                    text nullable

bl_draft_container                                      -- the B40 block, pulled from the CLPs
  bl_draft_id        FK → bl_draft
  clp_id             FK → clp   nullable
  container_no, container_size, seal_no
  ctn_qty, gross_weight_kg, measurement_cbm

bl_template
  customer_id        FK → customer  nullable            -- null = workspace-wide (§3.5)
  name
  shipper_text, consignee_text, notify_text, also_notify_text,
  freight_payable_at, original_bl_count, delivery_agent_id
```

**Migration boilerplate — every new table needs all five.** This is where new tables have gone wrong
here before:

1. `ENABLE ROW LEVEL SECURITY` + `CREATE POLICY tenant_isolation … USING (tenant_id =
   app_staff_tenant())` — the **new** single-comparison form from
   `20260917090000_rls_estimable_tenant_check`, never the old `AND app_current_agent() IS NULL`.
2. `GRANT SELECT, INSERT, UPDATE ON TABLE … TO ff_app` and `GRANT USAGE, SELECT ON SEQUENCE …`.
3. `CREATE TRIGGER "<table>_audit" AFTER INSERT OR UPDATE OR DELETE … EXECUTE FUNCTION
   app_audit_row()` — the audit trail is a trigger in this codebase, not Prisma middleware.
4. `app_assert_parent_tenant` guards on every FK to a **system-capable** master (`port`, `carrier`,
   `vessel`, `mode`) — a plain FK would happily accept another workspace's private row.
5. The customer-facing policies of §7.2, on `bl_draft`, `bl_draft_container` and `bl_template`.

---

## 5. LIFECYCLE

```
SHIPMENT ADVISE
  (none) ──Make Shipment Advise──► DRAFT ──Save & Send──► SENT ──► (shipment → ADVISED)
                                     │
                                     └── re-pull from the CLP allowed while DRAFT only (§3.2)
  SENT is terminal except CANCELLED (reason mandatory; the HBL number is retained forever)

BL DRAFT
  staff:     (none) ─Make BL draft─► DRAFT ─Save & Send──► SENT
  customer:  (none) ─Make BL draft─► DRAFT ─Save & Submit─► SUBMITTED ─staff APPROVE─► APPROVED ─Save & Send─► SENT
  APPROVED sets shipment → BL_DRAFTED.  A SUBMITTED draft is read-only to the customer.
  A staff draft SENT before approval (to be checked) can still be APPROVED, once (§13.9).

BL PRINT (§13)
  BL_DRAFTED ─Issue BL─► BL_ISSUED        originals print from here; a copy prints from approval
  cancelling the approved or issued draft ─► ADVISED   (the issue is voided, kept on the record)
```

Rules:

1. **No advise before a finalised CLP** (sea). The API refuses and says why, rather than returning a
   bare 400.
2. **No BL draft before an advise exists** — the BL number comes from it (§3.3).
3. A `SENT` advise and an `APPROVED` BL draft are **immutable**. Corrections are cancel-and-reissue,
   the rule `MODULE_BOOKING_CARGO` §5.4 rule 2 already gives the shipping order.
4. Every status move goes through the status service — never a bare `data: { status }` in a route.

---

## 6. PERMISSIONS — registry diff

`packages/shared/src/permissions.ts`. Existing keys are **kept**, never pruned: production
`role_permission` rows point at them.

```diff
 ACTIONS
+  'BUILD'            // re-pull the PO grid from the CLP; separate from EDIT because it
+                     // discards typed corrections
 FEATURES
-  DOCUMENTATION.SHIPMENT_ADVISE   actions: MASTER
+  DOCUMENTATION.SHIPMENT_ADVISE   actions: [...MASTER, 'BUILD', 'SEND', 'EXPORT_PDF', 'CANCEL']
-  DOCUMENTATION.BL_DRAFT          actions: MASTER_APPROVE
+  DOCUMENTATION.BL_DRAFT          actions: [...MASTER_APPROVE, 'SEND', 'EXPORT_PDF', 'CANCEL']
+  DOCUMENTATION.BL_TEMPLATE       actions: ['VIEW','CREATE','EDIT','DELETE']   // Make/Use Templet
+ MODULE 'CUSTOMER'
+  CUSTOMER.BL_DRAFT               actions: ['VIEW','CREATE','EDIT','SUBMIT','EXPORT_PDF']
                                   childScreen: true      // §2.5 — reached from a shipment row
```

`SEND`, `EXPORT_PDF`, `SUBMIT`, `APPROVE`, `CANCEL` and `DELETE` already exist in `ACTIONS`; only
`BUILD` is new.

Why `SEND` is separate from `EDIT`, in this module's terms: composing an advise and putting it in
front of a customer are different acts, and the reasoning the registry already applies to a quotation
applies here with more force — the advise is what the customer plans their receiving week around.

---

## 7. CUSTOMER ACCESS — the third kind of user

### 7.1 What already exists

More than you would expect. `user` carries `agent_id | customer_id | vendor_id` with only one ever
set; `user_type = CUSTOMER` is already a creatable account on the CRM → User screen; and
`authenticateAs('STAFF')` already refuses **any** external account (`isExternal`), so no staff route
is reachable by a customer today. `MODULE 'AGENT'` is the working precedent for *"everything an
outside company can see is one line of `permissions.ts`"*.

### 7.2 What is missing — and the one thing that is dangerous

**`app_staff_tenant()` must learn about customers before a customer session is ever opened.**

```sql
-- today
CREATE FUNCTION app_staff_tenant() RETURNS BIGINT AS
  $$ SELECT CASE WHEN app_current_agent() IS NULL THEN app_current_tenant() END $$;
```

A customer session that sets `app.tenant_id` and leaves `app.agent_id` empty looks exactly like a
staff session to that function — so **every `tenant_isolation` policy in the database would admit
it**. The API layer would still refuse (§7.1), but RLS is meant to be the net under the API, and on
the day somebody adds a customer route that net would not be there. Required, in this order:

1. `app_current_customer()`, mirroring `app_current_agent()`.
2. Redefine `app_staff_tenant()` to return the tenant only when **both** are null.
3. `withCustomer(tenantId, customerId, fn)` in `lib/tenant-client.ts`, setting `app.customer_id` and
   clearing `app.agent_id` — mirroring the existing `withAgent`.
4. `authenticateCustomer = authenticateAs('CUSTOMER')`, and extend the kind check so `'AGENT'` and
   `'CUSTOMER'` each refuse the other.
5. `customer_read` / `customer_rw` policies on exactly three tables — `bl_draft`,
   `bl_draft_container`, `bl_template` — plus `customer_read` on `shipment` (their own bookings
   only) and on the master lookups the form renders (`port`, `mode`, and the agent's name only).
6. The §7A rule 4 isolation test, in the shape `agent-rls.test.ts` already has: seed two customers in
   one tenant plus a second tenant, sign in as customer A, and assert every endpoint returns zero
   rows of customer B **and** zero rows of tenant B.

### 7.3 Scope boundary

This spec builds **one** customer screen: the BL draft of §2.4. The rest of the Menu's Customer
column (Inquiry List, Quotation List, Shipment Booking, Shipment status, Financial Statement) and
the Agent column's three new items are a portal-sized piece of work with no wireframes in this
workbook — §12 Q7. The user-kind plumbing above is built once and carries all of them.

### 7.4 My Shipments tabs — built 2026-11-26 (owner request)

The customer's My Shipments page (`/portal/shipment`) is now nine tabs, each listing the signed-in
customer's own records of one kind: **Inquiry · Quotation · Booking · Awaiting approval · Shipping
Order · Cargo Receipt · Shipment Advise · BL · Invoice**. Owner's answers: a tab per kind of
record (a booking appears in several as it moves); Awaiting approval is **view only** (C/S still
decides on Shipment Approval); each issued document has **Print**.

| Tab | Shows | Print | Permission |
|---|---|---|---|
| Inquiry | all their inquiries; RFQ_SENT / PRICED / OPEN read as "In progress" | — | `CUSTOMER.INQUIRY` |
| Quotation | every revision **sent** to them (never a draft) | the quotation PDF | `CUSTOMER.QUOTATION` |
| Booking | their bookings | — | `CUSTOMER.SHIPMENT` |
| Awaiting approval | bookings in `VESSEL_PROPOSED`: leg 1 voyage/flight, cut-off, ETD/ETA, PO counts | — | `CUSTOMER.APPROVAL` |
| Shipping Order | ISSUED and CANCELLED (not SKIPPED) | issued only | `CUSTOMER.SHIPPING_ORDER` |
| Cargo Receipt | CONFIRMED receipts, accepted lines summed | — | `CUSTOMER.CARGO_RECEIPT` |
| Shipment Advise | SENT and cancelled-after-sending | sent only | `CUSTOMER.ADVISE` |
| BL | one row per sent advise: draft status, issue date; opens the §2.4 draft | **copy only**, once issued | `CUSTOMER.BL_DRAFT` |
| Invoice | ISSUED and CANCELLED debit invoices (never a draft) | issued only | `CUSTOMER.INVOICE` |

**Database** (migration `20261126100000_customer_portal_tabs`). `customer_read` policies open
`inquiry`, `quotation`, `shipment_schedule`, `shipment_schedule_leg`, `shipment_po`,
`shipping_order`, `cargo_receipt`, `cargo_receipt_line` and `debit_invoice` to the customer's own
rows, with the state gates above **in the policy**, not only in the view. One
`security_invoker` view per tab (`customer_*_v`) names the columns a customer may see; the
portal reads only the views. Still closed: every priced-line and cost table, carrier, vessel,
CLP, rates, users, audit.

**Printing** runs in two sessions (`printOwned` in `customer-portal.route.ts`): the customer
session proves through the view that the document is theirs and printable, then a staff session
renders that one id with the staff renderer, which needs letterhead, carrier, bank and line
tables no customer session may read. Renderers write nothing.

**Rollout.** The migration grants every new permission to each role (and each user ALLOW) that
already holds `CUSTOMER.SHIPMENT.VIEW`, so existing customer logins see the tabs at once. Untick
a tab on the Roles matrix to hide it.

Tests: `routes/customer-portal.test.ts` (two customers in one workspace plus a second workspace,
through sign-in), `lib/customer-rls.test.ts`, and the view pin in `lib/tenant-isolation.test.ts`.

---

## 8. API

`{ success, data, meta?, error? }`, `page/limit/search/sortBy/sortOrder`, every route guarded.

| Method | Route | Permission |
|---|---|---|
| GET | `/shipment-advise/worklist` | `DOCUMENTATION.SHIPMENT_ADVISE.VIEW` |
| GET | `/shipments/:id/advise/prefill` | `…SHIPMENT_ADVISE.CREATE` |
| POST | `/shipments/:id/advise` | `…SHIPMENT_ADVISE.CREATE` (allocates the HBL) |
| GET / PATCH | `/shipment-advise/:id` | `…VIEW` / `…EDIT` |
| POST | `/shipment-advise/:id/build` | `…BUILD` (re-pull; DRAFT only) |
| POST | `/shipment-advise/:id/send` | `…SEND` |
| POST | `/shipment-advise/:id/cancel` | `…CANCEL` (reason required) |
| GET | `/shipment-advise/:id/pdf` | `…EXPORT_PDF` |
| GET | `/bl-drafts` | `DOCUMENTATION.BL_DRAFT.VIEW` — the new `BL Draft List` menu item |
| POST | `/shipments/:id/bl-draft` | `…BL_DRAFT.CREATE` |
| GET / PATCH | `/bl-drafts/:id` | `…VIEW` / `…EDIT` |
| POST | `/bl-drafts/:id/approve` | `…APPROVE` |
| POST | `/bl-drafts/:id/send` | `…SEND` |
| GET | `/bl-drafts/:id/pdf` | `…EXPORT_PDF` |
| GET/POST/PATCH/DELETE | `/bl-templates[/:id]` | `DOCUMENTATION.BL_TEMPLATE.*` |
| GET | `/customer/shipments` | `CUSTOMER.BL_DRAFT.VIEW` — `authenticateCustomer` |
| POST | `/customer/shipments/:id/bl-draft` | `CUSTOMER.BL_DRAFT.CREATE` |
| GET / PATCH | `/customer/bl-drafts/:id` | `CUSTOMER.BL_DRAFT.VIEW` / `.EDIT` (DRAFT only) |
| POST | `/customer/bl-drafts/:id/submit` | `CUSTOMER.BL_DRAFT.SUBMIT` |

The customer routes are a **separate router** under `authenticateCustomer` and `withCustomer` — never
a staff route that branches on who is calling.

---

## 9. DOCUMENTS AND EMAIL

- **PDF:** two renderers beside the existing `quotation-pdf.ts`, `shipping-order-pdf.ts` and
  `clp-print.ts` — `shipment-advise-pdf.ts` and `bl-draft-pdf.ts`. The BL renders on the standard BL
  geometry of the sheet; the advise renders the header block plus the PO grid and its totals row.
- **Email templates** (seeded, `email_template.key`): `SHIPMENT_ADVISE_SENT`, subject taken from the
  sheet — *"Shipment Advise of Booking no : {bookingNo}"* — plus `BL_DRAFT_SENT` and
  `BL_DRAFT_SUBMITTED` (to the C/S team when a customer submits one).
- **Recipients** come from `customer_pic` emails, prefilled and editable, matching B24's note.
- **Attachments do not exist yet.** `queueMail` takes a rendered body and inline images only; the
  quotation's "Save & Send" sends a body and leaves the PDF to a download link. A BL draft sent to a
  customer for confirmation with no BL attached is half a letter, so this module needs
  `attachments: { filename, content }[]` added to `QueueMailInput`, to `email_log` and to the worker.
  Roughly half a day, and flagged rather than assumed — §12 Q4.

---

## 10. TESTS — before either screen ships

1. **Tenant isolation**, per §7A rule 4, for `shipment_advise`, `bl_draft` and `bl_template`.
2. **Customer isolation** — §7.2 step 6. Not optional, and not a variant of the agent test: it is the
   first time `app_staff_tenant()` has had to be right for two reasons at once.
3. **Phase-seam tests.** Fixtures in this repo build their own state, which is exactly where the
   joins between modules have hidden bugs before. So: build an advise from a **genuinely finalised
   CLP** (not a hand-inserted `clp` row), and a BL draft from a **genuinely sent advise**, asserting
   that the PO grid, the EFR list and the container block match what the CLP and the receipts hold.
4. **Immutability** — a `SENT` advise and an `APPROVED` BL refuse every write path.
5. **Permission matrix** — `SEND` without `EDIT`, `EDIT` without `SEND`, a customer without `SUBMIT`.

---

## 11. PHASE PLAN

One session each. Schema phases **stop and wait** for review before the migration is generated.

| Phase | Work | Done when |
|---|---|---|
| **A** | Schema for §4 — six tables, three enums, the two `shipment_status` values. **Show the schema; do not migrate.** | Schema reviewed by hand |
| **B** | The migration + the §6 permission registry + the seed, together. RLS in the new single-comparison form, grants, audit triggers, tenant guards. | `db:deploy` clean; isolation test green |
| **C** | Shipment Advise — Sea, end to end: worklist, prefill from the CLP, form, PO grid with totals, save, HBL allocation, PDF, send. **This is the reference implementation.** | One advise sent, PDF correct |
| **D** | Shipment Advise — Air: the same screen, `shipment_type`-driven, per §2.2 and §3.7. | Air advise sent |
| **E** | BL Draft (staff) + BL Draft List + templates: form, container block pulled from the CLPs, approve, send, print. | One BL sent |
| **F** | Customer access: §7.2 steps 1–6, then the customer BL draft screen and `Save & Submit`. | Customer isolation test green; a customer-submitted draft lands in the C/S queue |
| **G** | `attachments` on the mail queue, if §12 Q4 says yes. | The advise PDF arrives attached |

Rough size: A–B one session, C two, D one, E two, F two, G half. C and E are where the estimate will
move, because both are full-page forms with a printed document behind them.

---

## 12. OPEN QUESTIONS — for the client

Nothing below is guessed at in the schema. Each has a working default so the build is not held up.

| # | Question | Working default |
|---|---|---|
| 1 | **Air and the CLP.** The air advise sheet says *"PO details will pull from CLP"*; the Menu sheet says *"No need CLP for Air Shipment"*. Which? | **Answered 2026-10-15:** no CLP for air — the grid comes from the confirmed receipts (§3.7, §14) |
| 2 | **`Stuffing date` on the air list.** With no CLP and no ULD module, who types it and when? | A field on the air advise |
| 3 | **House BL format.** `Q14` on the sea sheet reads `TSL+26+09+001` — is that the HBL format: company prefix + 2-digit year + 2-digit month + a serial that resets monthly? And is `TSL` per workspace? | `{TENANT_PREFIX}{YY}{MM}{NNN}`, the prefix configurable in Settings |
| 4 | **Should `Save & Send` attach the PDF?** Today nothing in the product attaches a file to an email (§9). | Yes, for both documents — build the attachment support |
| 5 | **Who may set `MBL No`?** It is typed on the advise, but it arrives from the carrier, often after the advise has gone out. | Editable on a `SENT` advise by `EDIT` holders — the one exception to §5 rule 3, recorded in the audit log |
| 6 | **Where does the customer reach their BL draft?** The Customer menu column does not list BL Draft (§2.5). | From the Action column of the customer's own shipment row |
| 7 | **The rest of the portal columns.** Customer: Inquiry List, Quotation List, Shipment Booking, Shipment status, Financial Statement. Agent: Nomination, Shipment status, Financial Statement. No wireframes in this workbook. | Out of scope here; §7.2's plumbing is built so each becomes a screen, not a re-architecture |
| 8 | **Inbound BL.** Both BL sheets say *"Only for Outbound shipment-Sea"*. Does an inbound shipment get a BL screen at all, and is there an air equivalent (HAWB draft)? | **Air answered 2026-10-15:** yes — the House Air Waybill, §14. Inbound still has none |
| 9 | **`Also Notify Party` and `Forwarding Agent-References`** — free text, or pulled from the agent master? | Free text, with the agent's details pullable into it |
| 10 | **The two new shipment statuses** (§3.8) — confirm `ADVISED` and `BL_DRAFTED`, or keep the queues derived. | Add them |

---

## 13. BL PRINT (Menu K7) — built 2026-09-26

### 13.1 What the workbook says

There is **no BL Print sheet** in `Design.xlsx`. What the workbook does say:

| Cell | Says |
|---|---|
| Menu K7 | `- BL Print` — the menu item, under Documentation, after `BL Draft List` |
| Menu F22 | *"… Shipment Advise > EGM > SI Submission > **BL Issue** > Debit Note"* |
| Menu B44 / D44 / F44 / G44 | `BL Draft & Print` — Outbound **Yes**, Inbound **skip**, *"For inbound Arrnage to upload a file"* |
| BL Draft-outbound D56 | `No. of Original BL` |
| BL Draft-outbound E61 | `Print` — the draft's own print, built in phase E and unchanged |

So BL Print is the chain's **BL Issue**: the approved draft becomes the issued bill, and its
originals are printed. Everything below that is not in those cells is a default, and each one is in
§13.10.

### 13.2 Decisions

1. **A worklist of bookings, like its neighbours.** Rows are bookings whose BL draft is approved,
   in two tabs: **To issue** (`BL_DRAFTED`) and **Issued** (`BL_ISSUED`). Same screen component,
   columns and search as BL Draft; the detail column gives the House BL, the MBL and how many
   originals — or says the draft left the count empty.
2. **`BL_ISSUED` is a shipment status**, after `BL_DRAFTED` — §3.8's reasoning again: a worklist is
   the status enum narrowed, and the Booking List's status column should keep telling the truth.
3. **The issue is recorded on the draft**: `bl_draft.issued_at` / `issued_by`. No new table — the
   issued bill *is* the approved draft; nothing about it changes but the fact that it was issued.
4. **The printed bill is the approved page**, drawn by the same renderer as the draft, plus a
   marking under the foot. Nothing on it is retyped at print time.

### 13.3 Rules

1. **Only an approved draft is issued or printed** (`approved_at` set). A CHECK makes `issued_at`
   impossible without `approved_at`.
2. **Issuing is one-way.** A second issue is refused. A wrong bill is corrected the way every issued
   document here is (§5 rule 3): cancel the draft on the BL Draft screen and draft it again.
   Cancelling an issued draft voids the issue — the booking goes back to `ADVISED`, the cancelled
   row keeps its `issued_at` — and the replacement draft carries the same House BL number.
3. **The number of originals is the approved draft's** (D56). `Issue BL` asks for it only when the
   draft left it empty, because a bill has to say how many originals exist and the approved draft
   can no longer be edited. It is never changed at issue — that would be editing the approved bill.
4. **Originals print only once issued.** Before that, only a non-negotiable copy prints.
5. **Outbound sea only**, as BL Draft is (§12 Q8). Inbound's *"arrange to upload a file"* (G44)
   belongs to Copy Doc upload, not this screen.

### 13.4 The printed document

- `ORIGINAL`: one page per original, each stamped **ORIGINAL** with **`n of N`**, the date of issue
  (in the workspace's time zone) and a signature line *"For {company} — authorised signatory"*.
- `COPY`: one page stamped **COPY · NON-NEGOTIABLE**, with a faint diagonal *COPY* — the draft's
  *DRAFT* reasoning again: a copy must never pass for an original.
- Neither carries the *DRAFT* watermark.
- **Layout (2026-10-05):** the client's own bill of lading, answering Q1 below — logo, name and
  `SL.NO.` top left, a QR in the middle — the bill's particulars as readable lines (B/L no, what the
  page is: draft, ORIGINAL n of N or copy, issuer, bookings, shipper and consignee names,
  vessel/voyage, POL, POD, delivery, the first three containers, packages, weight, CBM, on-board and
  issue dates, originals), one code per page — *BILL OF LADING* top
  right with the ORIGINAL / COPY mark under it; one ruled grid; the containers under the marks;
  the clause text on the right of the foot and *Signed as Agent For the Carrier* under it. The letterhead carries no address line — that line was the email
  signature block, and the client asked for it off the bill. Draft, BL Print and the customer
  portal all print this one layout.
- Filled from the record: `SL.NO.` is the draft's own number (`BLD-…`). *Total Freight* and
  *FREIGHT/CHARGES* print empty — nothing records them (Q8).
- **Revised 2026-10-05 (client):**
  - *Pre-Carriage By(mode)* prints the first leg's vessel and voyage, as the advise recorded them,
    when the route transships; a direct sailing leaves it empty (2026-10-06). *Place of Receipt*
    prints the port of loading. Both are read at print time; the draft's own mode and place of
    receipt no longer print.
  - The BL draft form fills *Ocean Vessel/Voyage* with the vessel that crosses (2026-10-06): on a
    route that transships, the last leg of the advise's schedule — the mother vessel, since the
    first leg prints as pre-carriage; on a direct sailing, the first and only vessel. It stays an
    editable field.
  - *For Delivery of Goods Please Apply to:* prints the chosen agent's own *Delivery agent details*
    from CRM → Agent, as written — not its address (2026-10-06). The agent's name goes above them
    when they do not already open with it; an agent with no details prints its name alone. Text
    typed on the draft for that block still prints instead, as written.
  - Every gross weight and measurement prints to two decimals (2026-10-06) — the total columns,
    the container lines, the attached sheet and the QR: `5400` prints `5400.00`, `23.7300` prints
    `23.73`. Half rounds up, in decimal arithmetic.
  - The *Purchase order number / Item Number* column is gone. Its width went to *Marks and Numbers
    Container and Seal Numbers*.
  - The containers print as plain lines, not a boxed table, in *Marks and Numbers Container and
    Seal Numbers* under the merchant's marks (2026-10-06): a `CONTAINER/SIZE/SEAL NO` heading, then
    two lines each — `TEMU1006375/20' Standard/M2604875` over `23.73 CBM, 5981.50 KGS`.
  - When they do not all fit, the column reads *N CONTAINERS — AS PER ATTACHED SHEET* and every
    container is listed on an **attached sheet** printed after the page: the bill's number, vessel
    and ports, then SL, container, size, seal, CBM and gross weight per line, and the bill's own
    totals. Each original and each copy is followed by its own sheet, marked as that page is (DRAFT
    and COPY carry their watermark); fifty containers to a sheet, more running onto further
    sheets.
  - *Point and Country of origin* sits under *Forwarding Agent-References*, and *Also Notify, Routing
    and instructions* takes the full height beside the notify party.
  - *Laden on Board Date* is the date alone; *Place and date of issue* is `<PORT OF LOADING>,
    DD/MM/YYYY` with that same on-board date. The day BL Print issued the bill stays in the QR.
  - Prepaid or collect follows the booking's TOS (Q8): EXW, FCA, FAS and FOB print **COLLECT** with
    *Freight Payable at* `DESTINATION`; every C and D term prints **PREPAID**, payable at the port of
    loading. A booking with no TOS marks neither column and prints what the draft typed.
  - Solid black Helvetica throughout. The form's blue labels and rules and its Courier printed as
    broken dots on a black-and-white printer; any colour is halftoned there, and Courier's hairline
    strokes break up at this size.

### 13.5 Schema — migration `20260926140000_bl_print`

```
ALTER TYPE shipment_status ADD VALUE 'BL_ISSUED' AFTER 'BL_DRAFTED'
bl_draft
  + issued_at  timestamptz NULL
  + issued_by  bigint NULL -> user   (indexed)
  CHECK bl_draft_issue_has_issuer      (issued_at IS NULL) = (issued_by IS NULL)
  CHECK bl_draft_issue_needs_approval  issued_at IS NULL OR approved_at IS NOT NULL
```

Affects `shipment` (a new enum value) and `bl_draft` (two nullable columns). Nothing is renamed or
dropped; every existing row satisfies both CHECKs. RLS, grants and the audit trigger already cover
`bl_draft`.

### 13.6 Permissions — registry diff

```diff
-  DOCUMENTATION.BL_PRINT   actions: READ_ONLY                                 // VIEW, EXPORT
+  DOCUMENTATION.BL_PRINT   actions: [...READ_ONLY, 'ISSUE', 'EXPORT_PDF']
```

`ISSUE` and `EXPORT_PDF` already exist in `ACTIONS`. **After deploy: `pnpm db:seed`** for the two new
keys, then grant them on the Roles screen.

### 13.7 API

| Method | Route | Permission |
|---|---|---|
| GET | `/documentation/bl-print` — the worklist, `view` = `TO_ISSUE` or `ISSUED` | `DOCUMENTATION.BL_PRINT.VIEW` |
| GET | `/documentation/bookings/:id/bl` | `…BL_PRINT.VIEW` |
| POST | `/documentation/bookings/:id/bl/issue` — body `{ originalBlCount? }` | `…BL_PRINT.ISSUE` |
| GET | `/documentation/bookings/:id/bl/pdf` — `kind` = `ORIGINAL` or `COPY` | `…BL_PRINT.EXPORT_PDF` |

### 13.8 Screens

- **Documentation → BL Print** (`/documentation/bl-print`): the worklist, with `Issue BL`,
  `Print originals` and `Print copy` in the Action column. `Issue BL` opens a confirmation showing
  the booking, House BL, MBL, route, laden-on-board date and the count (asked for when empty); on
  success the originals open for printing.
- **The BL tab on the booking** carries the same three actions once the draft is approved, shows
  *"BL issued {date}"*, and its cancel dialog warns when the bill being cancelled was issued.
- The Booking List's action for `BL_DRAFTED` is now **Issue BL**, opening the BL tab.

### 13.9 Found on the way — fixed

1. **A draft sent before approval was stuck.** `Save & Send` works on a draft that is not yet
   approved (it goes out watermarked, for the customer to check), but `Approve` then refused it as
   "sent", and `Cancel` asked the booking to move `ADVISED -> ADVISED` and was refused too — so that
   booking could never reach BL Print. Approve now accepts a sent, unapproved draft (once), and
   cancel moves the booking back only when the draft had been approved.
2. **The test PDF reader dropped every other stream** — it resumed inside the word `endstream`.
   Invisible on one-page documents; found by the first multi-page one.
3. The Booking List's documentation actions opened the Overview tab; they now open the tab that
   does the work.

### 13.10 Open questions — for the client

| # | Question | Working default |
|---|---|---|
| 1 | Is there a BL layout (pre-printed stationery, a carrier's form) the print must fit? | **Answered 2026-10-05:** the client's own bill of lading — see §13.4 |
| 2 | Should non-negotiable copies print with the originals (e.g. 3 + 3)? | Copies print on their own, one at a time |
| 3 | May originals be reprinted after issue, and should a reprint be logged or marked? | Reprint allowed to `EXPORT_PDF` holders, not logged |
| 4 | Express release / seaway bill: is `No. of Original BL = 0` how those are recorded? | 0 is accepted; nothing prints as original, copies only |
| 5 | Must `Laden on Board Date` be set before a bill is issued? | Not required; the Issue dialog warns when it is empty |
| 6 | Does the customer see the issued bill, and its date, in their portal? | The portal's draft data carries `issuedAt`; nothing new is drawn |
| 7 | Inbound's *"arrange to upload a file"* (G44) | Belongs to Copy Doc upload (K8), not built |
| 8 | The client's form has *Prepaid*, *Collect* (their sample: *AS ARRANGED*), *Total Freight* and *FREIGHT/CHARGES · RATE BASIS*. Where do they come from — typed on the BL draft, or from the quotation / Incoterms? | **Answered 2026-10-05:** Prepaid / Collect from the booking's TOS (see §13.4); *Total Freight* and *FREIGHT/CHARGES* still print empty |
| 9 | *Place and date of issue*: is the place the port of loading (as on their sample), the issuing office, or typed? | **Answered 2026-10-05:** the port of loading and the laden-on-board date |
| 10 | The form's *SL.NO.*: the BL draft's own number, or a serial of pre-printed stationery? | The BL draft number (`BLD-…`) |
| 11 | The clause text (*RECEIVED by the carrier…*, *In witness whereof…*, *Excess Value Declaration*) was transcribed from their sample with obvious typos corrected. Confirm the wording, and whether it varies by workspace. | Fixed text, with the number of originals filled in |

---

## 14. THE AIR SHIPMENT AND ITS HOUSE AIR WAYBILL — built 2026-10-15

### 14.1 What the client said

*"For the air shipment please make BL like this … their no no to CLP."* With it, a
sample House Air Waybill of their own (booking to Vienna via Sharjah on Air Arabia,
HAWB `TSLHBL2607100305`). That answers §12 Q1 — **air has no CLP**, as Menu I23
already said — and the air half of §12 Q8: an air booking's bill is a HAWB.

### 14.2 The air chain

```
Booking (Air) → Flight booking → Approval → Shipping Order → Cargo Receipt
  → Shipment Advise - Air (from the confirmed receipts; HAWB number allocated, MAWB typed)
  → HAWB draft (BL Draft screen) → Approve → BL Print: Issue HAWB → three originals
```

What changed to make that true:

| Where | Before | Now |
|---|---|---|
| Cargo Receipt list | *Make CLP* on every row | Sea rows only |
| Available stock | Air bookings listed, waiting for a CLP forever | Sea only — the list is *"ready for make CLP"* |
| `POST /ops/bookings/:id/clps` | Accepted an air booking | `409 AIR_NO_CLP` |
| Shipment Advise - Air | *"No finalised load plan yet"* | *"12 CTN received — air needs no load plan, ready to advise"* |
| BL Draft, BL Print | `409 SEA_ONLY` | The HAWB, below |
| Booking file | *Vessel Schedule*, *Stuffing*, *BL* tabs | *Flight Schedule*, no Stuffing, *HAWB* |
| Booking list actions | *Make BL draft*, *Issue BL* | *Make HAWB draft*, *Issue HAWB* on air |

### 14.3 Decisions

1. **One row, two documents.** The HAWB is the same `bl_draft`, with the same
   lifecycle, permissions, customer hand-off and cancel rules (§3.6, §5, §13). Only
   the form and the printed page differ, by `shipment.shipment_type`.
2. **The flights are read, not typed** — from the advise (first flight, departure,
   AOL, AOD) and the legs of the schedule it was built from, as the sea bill already
   reads its pre-carriage (§13.4). The draft form shows them; a wrong flight is
   corrected on the advise.
3. **The figures start from the advise's totals** — pieces (`total_ctn_qty`), gross
   and chargeable weight, volume — and stay editable until approval, like the sea
   bill's gross weight.
4. **Three originals, fixed.** The sample says *"COPIES OF 1,2 & 3 … ARE ORIGINAL"*.
   An air draft is never asked; each original names whose it is at its foot:
   `1-ISSUING CARRIER`, `2-CONSIGNEE`, `3-SHIPPER`. A copy says *COPY — NOT
   NEGOTIABLE*.
5. **Executed on (Date)** is the draft's `laden_on_board_date`, labelled for air —
   the one date each bill is issued under. It opens on the departure until a
   *Departed* milestone confirms one.

### 14.4 The printed HAWB

The client's sample, box for box, in solid black Helvetica (§13.4's reason):

- **Header:** *MASTER AIR WAY BILL NO* (the advise's MAWB), the QR, *HOUSE AIR WAY
  BILL NUMBER* (the HAWB).
- **Left:** shipper, consignee, notify party; *AIRPORT OF DEPARTURE* as
  `<airport>, <country> . DAC-SHJ-VIE`; the *to / By First Carrier / to / by / to /
  by* boxes — airport codes, the second stop spelled out as on the sample, and the
  airline's designator from the flight number (`G9 507` → `G9`), or its name.
- **Right:** logo and name; the **issuer details** (address, AIN, FF licence,
  enlistment no.) from *Settings → Notifications → Air waybill*; the IATA
  conditions; *FREIGHT COLLECT / PREPAID*; *Currency* (the currency the booking's
  quotation lines are priced in); *CHGS CODE* and the *WT/VAL* and *OTHER* marks
  (`CC` / `PP`); *N.V.D* and *As Per Invoice*.
- **Across:** airport of destination; two *Flight/Date* boxes (`G9 507/10-Jul-26`);
  *Booked* and *Amount of Insurance*, empty as on the sample; the insurance clause.
- **Goods:** pieces, gross weight with `K`, chargeable weight, *AS ARRANGED* for the
  rate and total, and the nature of goods — the typed description, then
  `VOLUME: n CBM`, then *Delivery Agent :* and the chosen agent's delivery details.
- **Foot:** *Prepaid / Air Freight / Collect* with *AS ARRANGED* in the TOS's column
  (both when there is no TOS, as the sample); the sample's charge lines; the
  shipper's certification; *Executed on (Date)* · *At (Place)* — where the freight
  is payable, `DESTINATION` on a collect booking, as the sample — · *Signature of
  issuing agent office* as `<HBL prefix>/<AOL code>` (`TSL/DAC`).
- Clause wording is the sample's with its typos corrected, as §13.10 Q11 did.

### 14.5 Schema — migration `20261015100000_house_air_waybill`

```
bl_draft
  pre_carriage_by_mode_id, place_of_receipt   DROP NOT NULL (sea still requires both, in the route)
  + package_count         int            NULL   CHECK >= 0
  + chargeable_weight_kg  numeric(18,3)  NULL   CHECK >= 0
notification_setting
  + awb_issuer_details    text           NULL
```

Affects `bl_draft` and `notification_setting` only. Nothing renamed or dropped; RLS,
grants and audit triggers already cover both; the tenant guard on the mode column
passes a NULL through. No new permissions.

### 14.6 Open questions — for the client

| # | Question | Working default |
|---|---|---|
| 1 | The sample prints *AS ARRANGED* under both Prepaid and Collect on a freight-collect bill. One column, or both? | The column the booking's TOS names; both only when there is no TOS |
| 2 | *At (Place)* reads `DESTINATION` on the sample — the freight-payable place. Should it be the place of issue (Dhaka) instead? | Where the freight is payable, as the sample |
| 3 | The sample leaves *Chargeable Weight* empty. Print it, or hide it as the rate is hidden? | Printed |
| 4 | *Currency*: the quotation's currency, or always USD? | The currency the quotation's lines are priced in |
| 5 | A customer printing their own HAWB draft cannot read the airline, the tenant settings or the quotation (CR-004), so their draft prints without the issuer lines and the currency. Widen the customer's read? | No — the customer's copy is a draft for checking; the one that goes out is printed by staff |
