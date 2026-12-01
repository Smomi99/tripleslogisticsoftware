import { Router } from 'express';

import { type ApiSuccess, billTerms, type BlSkipDto } from '@ff/shared';

import { adviseMembers, liveAdviseOf } from '../lib/advise-group';
import { liveBlDraftRow } from '../lib/bl-draft-view';
import { HttpError } from '../lib/http-error';
import { parseId } from '../lib/request';
import { transitionShipment } from '../lib/shipment-status';
import { contentTypeOf, displayNameFromKey, openFile, putFile, removeFile } from '../lib/storage';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { authenticate } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';
import { uploadSingle } from '../middleware/upload';

/**
 * Skip BL — an import's alternative to drafting one (owner request, 2026-12-01).
 *
 * An inbound booking's house bill is the overseas agent's. Staff may draft a BL
 * here carrying the agent's number (bl-draft.route), or skip it: the agent's
 * BL is uploaded instead and the booking moves ADVISED -> BL_SKIPPED, the way
 * SKIP S/O moves an import past the shipping order.
 *
 * The file is Copy Doc Upload's House BL paper (copy_document HOUSE_BL), so
 * there is one place for it whichever screen put it there. The upload is
 * required (owner): a skip with nothing on file is refused, unless a House BL
 * copy was uploaded already. Cancelling the skip returns the booking to its
 * advise and keeps the file — it is still the agent's BL.
 */
export const blSkipRouter: Router = Router();
blSkipRouter.use(authenticate);

const FEATURE = 'DOCUMENTATION.BL_DRAFT';

async function bookingOf(db: TenantDb, shipmentId: bigint) {
  const booking = await db.shipment.findFirst({
    where: { id: shipmentId, deletedAt: null },
    select: { id: true, code: true, status: true, shipmentType: true, quotation: { select: { movementType: true } } },
  });
  if (booking === null) throw HttpError.notFound('Booking not found.');
  return booking;
}

/** The agent's BL on file for a booking: its live House BL copy. */
async function houseBlOf(db: TenantDb, shipmentId: bigint) {
  return db.copyDocument.findFirst({
    where: { shipmentId, kind: 'HOUSE_BL', deletedAt: null },
    select: { id: true, fileKey: true, updatedAt: true, updatedByUser: { select: { username: true } } },
  });
}

async function skipDto(db: TenantDb, shipmentId: bigint): Promise<BlSkipDto> {
  const row = await houseBlOf(db, shipmentId);
  return {
    houseBl:
      row === null
        ? null
        : {
            fileName: displayNameFromKey(row.fileKey),
            uploadedAt: row.updatedAt.toISOString(),
            uploadedByName: row.updatedByUser?.username ?? null,
          },
  };
}

/** GET /bookings/:id/bl-skip — the agent's BL on file, for the BL tab. */
blSkipRouter.get('/bookings/:id/bl-skip', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const shipmentId = parseId(req.params.id, 'booking');
  const data = await withTenant(auth.tenantId, async (db) => {
    await bookingOf(db, shipmentId);
    return skipDto(db, shipmentId);
  });
  const payload: ApiSuccess<BlSkipDto> = { success: true, data };
  res.json(payload);
});

/** GET /bookings/:id/bl-skip/file — the agent's BL itself. */
blSkipRouter.get('/bookings/:id/bl-skip/file', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const shipmentId = parseId(req.params.id, 'booking');
  const key = await withTenant(auth.tenantId, async (db) => {
    await bookingOf(db, shipmentId);
    const row = await houseBlOf(db, shipmentId);
    if (row === null) throw HttpError.notFound("No agent's BL is on file for this booking.");
    return row.fileKey;
  });

  const { stream, sizeBytes } = await openFile(auth.tenantId, key);
  res.setHeader('Content-Disposition', `attachment; filename="${displayNameFromKey(key).replace(/"/g, '')}"`);
  res.setHeader('Content-Type', contentTypeOf(key));
  res.setHeader('Content-Length', sizeBytes);
  stream.pipe(res);
});

/**
 * POST /bookings/:id/bl-skip — `Skip BL`, with the agent's BL as `file`.
 *
 * Every booking on the advise moves with it (CR-005: one bill per advise), and
 * each is given the agent's BL as its own House BL copy.
 */
blSkipRouter.post(
  '/bookings/:id/bl-skip',
  requirePermission(`${FEATURE}.SKIP`),
  uploadSingle,
  async (req, res) => {
    const auth = req.auth!;
    const shipmentId = parseId(req.params.id, 'booking');
    const file = req.file;

    const { data, replaced } = await withTenant(auth.tenantId, async (db) => {
      const booking = await bookingOf(db, shipmentId);
      const terms = billTerms(booking.shipmentType);

      if (booking.quotation.movementType !== 'INBOUND') {
        throw new HttpError(
          409,
          'NOT_INBOUND',
          `${booking.code} is not an import. Only an import may skip the ${terms.short}: an export's is ours to draft.`,
        );
      }
      if (booking.status === 'BL_SKIPPED') {
        throw new HttpError(409, 'ALREADY_SKIPPED', `${booking.code} has already skipped the ${terms.short}.`);
      }
      const advise = await liveAdviseOf(db, shipmentId, 'SENT');
      if (advise === null) {
        throw new HttpError(409, 'NO_ADVISE', `${booking.code} has no sent shipment advise yet. Send it first.`);
      }
      const bill = await liveBlDraftRow(db, shipmentId);
      if (bill !== null) {
        throw new HttpError(
          409,
          'BL_DRAFT_EXISTS',
          `${booking.code} already has ${bill.code}. Cancel it before skipping the ${terms.short}.`,
        );
      }
      if (file === undefined && (await houseBlOf(db, shipmentId)) === null) {
        throw HttpError.badRequest(`Upload the agent's ${terms.short} to skip drafting one.`, {
          file: [`Upload the agent's ${terms.short}.`],
        });
      }

      const members = await adviseMembers(db, advise.id);
      const old: string[] = [];
      if (file !== undefined) {
        for (const m of members) {
          const stored = await putFile(auth.tenantId, 'copy-doc', file);
          const existing = await houseBlOf(db, m.id);
          if (existing === null) {
            await db.copyDocument.create({
              data: {
                tenantId: auth.tenantId,
                shipmentId: m.id,
                kind: 'HOUSE_BL',
                fileKey: stored.key,
                createdBy: auth.userId,
                updatedBy: auth.userId,
              },
            });
          } else {
            await db.copyDocument.update({
              where: { id: existing.id },
              data: { fileKey: stored.key, updatedBy: auth.userId },
            });
            old.push(existing.fileKey);
          }
        }
      }
      for (const m of members) {
        await transitionShipment(db, { shipmentId: m.id, to: 'BL_SKIPPED', userId: auth.userId });
      }
      return { data: await skipDto(db, shipmentId), replaced: old };
    });

    // Removed once the rows point at the new file, so the record never names a deleted one.
    for (const key of replaced) await removeFile(auth.tenantId, key).catch(() => undefined);

    const payload: ApiSuccess<BlSkipDto> = { success: true, data };
    res.status(201).json(payload);
  },
);

/**
 * POST /bookings/:id/bl-skip/cancel — back to the advise, to draft the BL after
 * all or skip again. The agent's BL stays on file.
 */
blSkipRouter.post(
  '/bookings/:id/bl-skip/cancel',
  requirePermission(`${FEATURE}.CANCEL`),
  async (req, res) => {
    const auth = req.auth!;
    const shipmentId = parseId(req.params.id, 'booking');

    const data = await withTenant(auth.tenantId, async (db) => {
      const booking = await bookingOf(db, shipmentId);
      if (booking.status !== 'BL_SKIPPED') {
        throw new HttpError(
          409,
          'NOT_SKIPPED',
          `${booking.code} has not skipped the ${billTerms(booking.shipmentType).short}.`,
        );
      }
      const advise = await liveAdviseOf(db, shipmentId, 'SENT');
      const members = advise === null ? [booking] : await adviseMembers(db, advise.id);
      for (const m of members) {
        if (m.status !== 'BL_SKIPPED') continue;
        await transitionShipment(db, { shipmentId: m.id, to: 'ADVISED', userId: auth.userId });
      }
      return skipDto(db, shipmentId);
    });

    const payload: ApiSuccess<BlSkipDto> = { success: true, data };
    res.json(payload);
  },
);
