import express, { type ErrorRequestHandler } from 'express';
import { getPool } from './db.js';
import { createWiseReceiver, createWisePostgresStore, WISE_BODY_LIMIT } from './wiseWebhookReceiver.js';

/** Injection is a code-level test seam, never an environment-configurable key. */
export function createWiseWebhookRouter(receive = createWiseReceiver({
  store: createWisePostgresStore(getPool),
  subscriptionIds: () => process.env.WISE_WEBHOOK_SUBSCRIPTION_IDS,
  logFailure: () => console.warn('[Wise webhook] storage_unavailable'),
})) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  // Indicates endpoint/mode only, not database health or any private identifiers.
  router.get('/', (_req, res) => { res.json({ status: 'ready', mode: 'receive_only', version: 'wise-receiver-v1' }); });
  router.post('/', express.raw({ type: 'application/json', limit: WISE_BODY_LIMIT, inflate: false }), async (req, res) => {
    if (!req.is('application/json')) { res.status(415).json({ error: 'unsupported_content_type' }); return; }
    const result = await receive({ rawBody: req.body, signature: req.header('X-Signature-SHA256'),
      testNotification: req.header('X-Test-Notification'), deliveryId: req.header('X-Delivery-Id') });
    res.status(result.status).json(result.body);
  });
  const parserError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : error.status === 415 ? 415 : 400).json({ error: 'invalid_body' });
  };
  router.use(parserError);
  router.all('/', (_req, res) => { res.status(405).set('Allow', 'GET, HEAD, POST').json({ error: 'method_not_allowed' }); });
  return router;
}
export const wiseWebhookRouter = createWiseWebhookRouter();
