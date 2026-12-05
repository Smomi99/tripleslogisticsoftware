import {
  ASSISTANT_PERMISSIONS,
  ASSISTANT_PRICE_LIST_FEATURE,
  ASSISTANT_TOPICS,
  type ApiSuccess,
  type AssistantAnswerDto,
  assistantAskSchema,
  type AssistantInfoDto,
  type AssistantTopic,
  assistantTopicPermissions,
  RATE_MODES,
  type RateMode,
} from '@ff/shared';
import { Router } from 'express';

import { AI_CONFIG } from '../config/env';
import { askAssistant, loadAssistantCandidates } from '../lib/ai/assistant-reader';
import { assistantLimiter } from '../lib/ai/rate-limit';
import { orExplainAiFailure } from '../lib/ai/read-request';
import { HttpError } from '../lib/http-error';
import { logger } from '../lib/logger';
import { withTenant } from '../lib/tenant-client';
import { dayIn, tenantZoneOf } from '../lib/tenant-day';
import { authenticate, type AuthContext } from '../middleware/authenticate';
import { requireAnyPermission } from '../middleware/require-permission';

/**
 * The Assistant (owner request, 2026-12-05) — packages/shared/src/assistant.ts.
 *
 * POST /assistant/ask turns a question into a search on one list. It returns
 * no rows: the person's screen runs the search on the list's own endpoint,
 * which applies that list's permission, row scope and workspace exactly as its
 * screen does. So this route can widen nobody's view, and the model is never
 * shown a row. What it reads of the workspace — its time zone, and the ports,
 * staff, carriers and FCL tiers the question's words are matched to — stays on
 * this server.
 *
 * Open to anyone who may open at least one of the lists — the Overview's rule
 * — and the model is offered only the lists this person may open.
 */
export const assistantRouter: Router = Router();
assistantRouter.use(authenticate);

const guard = requireAnyPermission(...ASSISTANT_PERMISSIONS);

const holds = (auth: AuthContext, key: string) => auth.isSuperadmin || auth.permissions.has(key);

function topicsOf(auth: AuthContext): AssistantTopic[] {
  return ASSISTANT_TOPICS.filter((topic) => assistantTopicPermissions(topic).some((key) => holds(auth, key)));
}

function rateModesOf(auth: AuthContext): RateMode[] {
  return RATE_MODES.filter((mode) => holds(auth, `${ASSISTANT_PRICE_LIST_FEATURE[mode]}.VIEW`));
}

/**
 * Lists whose "mine" is narrower than what the person sees: the row-scoped
 * ones with VIEW_ALL, and the follow-ups, which every viewer sees in full.
 */
const WIDER_THAN_MINE = [
  'SALES.INQUIRY.VIEW_ALL',
  'CUSTOMER_SERVICE.QUOTATION.VIEW_ALL',
  'CUSTOMER_SERVICE.CARGO_BOOKING.VIEW_ALL',
  'SALES.SALES_LEAD_FOLLOWUP.VIEW',
];

/** Whether to show the Ask button, the examples to offer, and today for My day. */
assistantRouter.get('/', guard, async (req, res) => {
  const auth = req.auth!;
  const { today, employeeId } = await withTenant(auth.tenantId, async (db) => ({
    today: dayIn(await tenantZoneOf(db, auth.tenantId))(new Date()),
    employeeId: (await db.user.findFirst({ where: { id: auth.userId }, select: { employeeId: true } }))?.employeeId,
  }));
  const payload: ApiSuccess<AssistantInfoDto> = {
    success: true,
    data: {
      enabled: AI_CONFIG !== null,
      topics: topicsOf(auth),
      rateModes: rateModesOf(auth),
      today,
      // Mine means the person's employee record; without one there is nothing to narrow to.
      myDayMine: employeeId != null && WIDER_THAN_MINE.some((key) => holds(auth, key)),
    },
  };
  res.json(payload);
});

assistantRouter.post('/ask', guard, async (req, res) => {
  const auth = req.auth!;
  if (AI_CONFIG === null) {
    throw new HttpError(
      503,
      'AI_NOT_CONFIGURED',
      'The Assistant is not set up on this server. Open the list from the menu instead.',
    );
  }
  const input = assistantAskSchema.parse(req.body ?? {});

  const turn = assistantLimiter.take(`${auth.tenantId}:${auth.userId}`);
  if (!turn.ok) {
    const minutes = Math.max(1, Math.ceil(turn.retryAfterSeconds / 60));
    throw new HttpError(
      429,
      'RATE_LIMITED',
      `You have asked a lot of questions in the last hour. Try again in ${minutes} minutes, or open the list from the menu.`,
    );
  }

  const topics = topicsOf(auth);
  const rateModes = rateModesOf(auth);

  // A short, tenant-scoped read, finished before the model is asked. "This
  // month" is the workspace's month, not the server's.
  const { today, candidates } = await withTenant(auth.tenantId, async (db) => ({
    today: dayIn(await tenantZoneOf(db, auth.tenantId))(new Date()),
    candidates: await loadAssistantCandidates(db, topics, rateModes),
  }));

  const answer = await orExplainAiFailure(
    askAssistant({
      question: input.question,
      previous: input.previous,
      topics,
      rateModes,
      candidates,
      today,
      config: AI_CONFIG,
    }),
    { read: 'that question', instead: 'open the list from the menu' },
  );

  // Which list it became, never the question or the words searched for.
  logger.info(
    {
      tenantId: auth.tenantId.toString(),
      userId: auth.userId.toString(),
      topic: answer.kind === 'SEARCH' ? answer.plan.topic : null,
      notes: answer.kind === 'SEARCH' ? answer.notes.length : 0,
      followUp: input.previous !== null,
    },
    'assistant question read',
  );

  const payload: ApiSuccess<AssistantAnswerDto> = { success: true, data: answer };
  res.json(payload);
});
