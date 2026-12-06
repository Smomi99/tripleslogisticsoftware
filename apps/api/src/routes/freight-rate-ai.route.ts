import { type ApiSuccess, RATE_READ_TEXT_MAX, type RateMode, type RateReadResultDto } from '@ff/shared';
import { Router } from 'express';

import { loadRateCandidates, readRateOffer } from '../lib/ai/rate-reader';
import { messageToRead, orExplainAiFailure, uploadMessageFiles } from '../lib/ai/read-request';
import { logger } from '../lib/logger';
import { withTenant } from '../lib/tenant-client';
import { requireModePermission } from './freight-rate.route';

/**
 * Purchase → Sea Freight (FCL), Sea Freight (LCL), Air Freight Purchase, "Fill
 * from message" (owner request, 2026-12-03).
 *
 * POST /purchase/rates/read-message?mode=SEA_FCL takes an offer — pasted text,
 * files, or both — and returns one draft rate per lane for the screen's add
 * row. It SAVES NOTHING: each rate is added by the person, through the same
 * create route as one typed by hand, with its permission, its checks and its
 * refusal of a second published rate on one lane.
 *
 * Guarded like adding a rate on that screen, because it is a way of starting
 * one. The mode is in the query so the guard can read it before the upload.
 */
export const freightRateAiRouter: Router = Router();

freightRateAiRouter.post(
  '/rates/read-message',
  requireModePermission('CREATE'),
  uploadMessageFiles,
  async (req, res) => {
    const auth = req.auth!;
    // The guard has already refused anything that is not a mode.
    const mode = req.query['mode'] as RateMode;
    const message = await messageToRead(req, {
      maxCharacters: RATE_READ_TEXT_MAX,
      askFor: 'Paste the offer or add a file first.',
    });

    const candidates = await withTenant(auth.tenantId, (db) =>
      loadRateCandidates(db, auth.tenantId, mode),
    );
    const result = await orExplainAiFailure(readRateOffer({ ...message, candidates }));

    // Counts only: what a carrier offered, and to whom, stays out of the log.
    logger.info(
      {
        tenantId: auth.tenantId.toString(),
        userId: auth.userId.toString(),
        mode,
        files: message.fileCount,
        pictures: message.attachments.images.length,
        rates: result.drafts.length,
        chargesToSettle: result.charges.length,
      },
      'freight offer read',
    );

    const payload: ApiSuccess<RateReadResultDto> = { success: true, data: result };
    res.json(payload);
  },
);
