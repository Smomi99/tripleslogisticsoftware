import { type ApiSuccess, INQUIRY_READ_TEXT_MAX, type InquiryReadResultDto } from '@ff/shared';
import { Router } from 'express';

import { loadReaderCandidates, readInquiryMessage } from '../lib/ai/inquiry-reader';
import { messageToRead, orExplainAiFailure, uploadMessageFiles } from '../lib/ai/read-request';
import { logger } from '../lib/logger';
import { withTenant } from '../lib/tenant-client';
import { requirePermission } from '../middleware/require-permission';

/**
 * Sales → Live Inquiry → "Fill from message" (owner request, 2026-12-02).
 *
 * POST /sales/inquiries/read-message takes a customer's message — pasted text,
 * files (PDF, Word, JPG, PNG), or both — and returns what the New inquiry form
 * should open with. It SAVES NOTHING and sends nothing: the person checks the
 * form and presses Save, which goes through the ordinary create route with its
 * ordinary permission, validation, routing and audit trail. Saving an inquiry
 * emails rate requests to the contacts ticked on the form, which is why this
 * route never fills those in.
 *
 * Guarded like creating an inquiry, because it is a way of starting one.
 */
const FEATURE = 'SALES.INQUIRY';

export const inquiryAiRouter: Router = Router();

inquiryAiRouter.post(
  '/inquiries/read-message',
  requirePermission(`${FEATURE}.CREATE`),
  uploadMessageFiles,
  async (req, res) => {
    const auth = req.auth!;
    const message = await messageToRead(req, {
      maxCharacters: INQUIRY_READ_TEXT_MAX,
      askFor: "Paste the customer's message or add a file first.",
    });

    // A short, tenant-scoped read, finished before the model is asked: the call
    // can take most of a minute and must not hold a transaction open.
    const candidates = await withTenant(auth.tenantId, (db) =>
      loadReaderCandidates(db, auth.tenantId),
    );
    const result = await orExplainAiFailure(readInquiryMessage({ ...message, candidates }));

    // Counts only. The message, the files' names and what was found stay out of the log.
    logger.info(
      {
        tenantId: auth.tenantId.toString(),
        userId: auth.userId.toString(),
        files: message.fileCount,
        pictures: message.attachments.images.length,
        routes: result.drafts.length,
        notMatched:
          result.notMatched.length +
          result.drafts.reduce((sum, draft) => sum + draft.notMatched.length, 0),
        newCustomer: result.newCustomer !== null,
      },
      'inquiry message read',
    );

    const payload: ApiSuccess<InquiryReadResultDto> = { success: true, data: result };
    res.json(payload);
  },
);
