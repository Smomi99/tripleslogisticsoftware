import {
  type ApiSuccess,
  BL_READ_TEXT_MAX,
  type BlDraftDto,
  type BlDraftPrefillDto,
  type BlReadResultDto,
  freightTermsOf,
} from '@ff/shared';
import { Router } from 'express';

import { AI_CONFIG } from '../config/env';
import { type BlReaderContext, readShippingInstruction } from '../lib/ai/bl-reader';
import { messageToRead, orExplainAiFailure, uploadMessageFiles } from '../lib/ai/read-request';
import { blDraftPrefill, loadLiveBlDraft } from '../lib/bl-draft-view';
import { HttpError } from '../lib/http-error';
import { logger } from '../lib/logger';
import { excludeInactive, inactiveMasters } from '../lib/master-visibility';
import { parseId } from '../lib/request';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { type AuthContext, authenticate } from '../middleware/authenticate';
import { requireAnyPermission } from '../middleware/require-permission';
import { assertBlEditable } from './bl-draft.route';

/**
 * Documentation → BL Draft → "Fill from shipping instruction" (owner request,
 * 2026-12-06).
 *
 * POST /bookings/:id/bl-draft/read-message takes the shipper's instruction —
 * pasted text, files, or both — and returns what the BL draft form should
 * hold, with what differs from the booking named. It SAVES NOTHING and sends
 * nothing: the person checks the form and presses Draft or Save changes, the
 * ordinary routes with their ordinary permission, validation and audit trail.
 *
 * Guarded like what it leads to: creating the draft when the booking has none,
 * editing it when it has one. A draft that is approved, sent or cancelled is
 * not filled, as it cannot be saved.
 */
const FEATURE = 'DOCUMENTATION.BL_DRAFT';

export const blDraftAiRouter: Router = Router();

const guard = requireAnyPermission(`${FEATURE}.CREATE`, `${FEATURE}.EDIT`);

/** GET /bl-draft-reader — whether the button shows: no AI key, no button (CLAUDE.md §14). */
blDraftAiRouter.get('/bl-draft-reader', authenticate, guard, (_req, res) => {
  const payload: ApiSuccess<{ aiEnabled: boolean }> = { success: true, data: { aiEnabled: AI_CONFIG !== null } };
  res.json(payload);
});

const holds = (auth: AuthContext, key: string): boolean => auth.isSuperadmin || auth.permissions.has(key);

/** The bill being filled, as the form opens on it: the live draft, or the booking's prefill. */
async function readerContext(db: TenantDb, auth: AuthContext, shipmentId: bigint): Promise<BlReaderContext> {
  let bill: BlDraftDto | BlDraftPrefillDto;
  const draft = await loadLiveBlDraft(db, shipmentId);
  if (draft !== null) {
    if (!holds(auth, `${FEATURE}.EDIT`)) throw HttpError.forbidden('You do not have permission to do this.');
    assertBlEditable(draft);
    bill = draft;
  } else {
    if (!holds(auth, `${FEATURE}.CREATE`)) throw HttpError.forbidden('You do not have permission to do this.');
    const prefill = await blDraftPrefill(db, shipmentId);
    if (prefill.blockedReason !== null) throw new HttpError(409, 'BL_NOT_READY', prefill.blockedReason);
    bill = prefill;
  }

  const inactive = await inactiveMasters(db);
  const portSelect = { id: true, name: true, portCode: true, country: true } as const;
  const [ports, billPorts, modes, shipment] = await Promise.all([
    db.port.findMany({
      where: { ...excludeInactive(inactive, 'port'), deletedAt: null, isActive: true },
      select: portSelect,
    }),
    // The bill's own, whether or not they are still offered in the pickers.
    db.port.findMany({ where: { id: { in: [BigInt(bill.polId), BigInt(bill.podId)] } }, select: portSelect }),
    db.mode.findMany({
      where: { ...excludeInactive(inactive, 'mode'), deletedAt: null, isActive: true },
      select: { id: true, code: true, name: true },
    }),
    db.shipment.findFirst({ where: { id: BigInt(bill.shipmentId) }, select: { tos: { select: { code: true } } } }),
  ]);

  const port = (row: (typeof ports)[number]) => ({
    id: row.id.toString(),
    name: row.name,
    portCode: row.portCode,
    country: row.country,
  });
  const billPort = (id: string) => {
    const row = billPorts.find((p) => p.id.toString() === id);
    if (row === undefined) throw HttpError.notFound('Port not found.');
    return port(row);
  };
  const tosCode = shipment?.tos?.code ?? null;

  return {
    shipmentType: bill.shipmentType,
    pol: billPort(bill.polId),
    pod: billPort(bill.podId),
    ports: ports.map(port),
    modes: modes.map((m) => ({ id: m.id.toString(), code: m.code, name: m.name })),
    containers: bill.containers.map((c) => ({ containerNo: c.containerNo, sealNo: c.sealNo, ctnQty: c.ctnQty })),
    tosCode,
    freightTerms: freightTermsOf(tosCode),
  };
}

blDraftAiRouter.post(
  '/bookings/:id/bl-draft/read-message',
  authenticate,
  guard,
  uploadMessageFiles,
  async (req, res) => {
    const auth = req.auth!;
    const shipmentId = parseId(req.params['id'], 'booking');

    // Checked before the message is read, so a refusal costs no AI call and no turn of the hourly limit.
    const context = await withTenant(auth.tenantId, (db) => readerContext(db, auth, shipmentId));
    const message = await messageToRead(req, {
      maxCharacters: BL_READ_TEXT_MAX,
      askFor: "Paste the shipper's instruction or add a file first.",
    });
    const result = await orExplainAiFailure(readShippingInstruction({ ...message, context }), {
      read: 'that instruction',
      instead: 'fill the form by hand',
    });

    // Counts only. The instruction, the files' names and what was found stay out of the log.
    logger.info(
      {
        tenantId: auth.tenantId.toString(),
        userId: auth.userId.toString(),
        files: message.fileCount,
        pictures: message.attachments.images.length,
        fields: Object.keys(result.values).length,
        notes: result.notes.length,
        instructions: result.instructions.length,
      },
      'shipping instruction read',
    );

    const payload: ApiSuccess<BlReadResultDto> = { success: true, data: result };
    res.json(payload);
  },
);
