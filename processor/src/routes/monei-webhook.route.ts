import { ApiException } from '@monei-js/node-sdk';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { getConfig } from '../config/config';
import { log } from '../libs/logger';
import { getMoneiClient } from '../libs/monei';
import { MoneiPaymentService } from '../services/monei-payment.service';

type WebhookRoutesOptions = {
  paymentService: MoneiPaymentService;
};

const RAW_JSON = 'application/json';
const MONEI_REQUEST_TIMEOUT_MS = 15_000;
type CallbackBody = { id?: unknown } | null;

/**
 * Receives MONEI callbacks. Registered in its own Fastify context so the JSON parser can be replaced
 * by a raw-body parser for this route only: the signature is computed over the exact bytes MONEI sent,
 * and a re-serialised body would not verify.
 */
export const webhookRoutes = async (fastify: FastifyInstance, opts: FastifyPluginOptions & WebhookRoutesOptions) => {
  fastify.removeContentTypeParser(RAW_JSON);
  fastify.addContentTypeParser(RAW_JSON, { parseAs: 'string' }, (_req, body, done) => done(null, body));

  fastify.post<{ Body: string }>('/webhooks/monei', async (request, reply) => {
    const header = request.headers['monei-signature'];
    const signature = Array.isArray(header) ? header[0] : header;
    const rawBody = typeof request.body === 'string' ? request.body : '';

    let callback: CallbackBody;
    try {
      if (!signature) throw new Error('Missing MONEI signature');
      callback = verifyWebhookBody(rawBody, signature);
    } catch (error) {
      // The SDK verifies the signature before parsing the body.
      if (error instanceof SyntaxError) {
        return reply.status(400).send({ received: false, error: 'malformed body' });
      }
      log.warn('MONEI webhook rejected: invalid signature');
      return reply.status(401).send({ received: false, error: 'invalid signature' });
    }

    const moneiPaymentId = callback?.id;
    if (typeof moneiPaymentId !== 'string' || !moneiPaymentId) {
      return reply.status(400).send({ received: false, error: 'not a payment' });
    }

    try {
      const payment = await getMoneiClient()
        .payments.get(moneiPaymentId, { timeout: MONEI_REQUEST_TIMEOUT_MS })
        .catch((error: unknown) => {
          if (error instanceof ApiException && error.statusCode === 404) return undefined;
          throw error;
        });
      if (!payment) {
        log.warn('MONEI webhook for a payment missing at MONEI', { moneiPaymentId });
        return reply.status(200).send({ received: true, applied: false });
      }

      const result = await opts.paymentService.applyMoneiPayment(payment);
      return reply.status(200).send({ received: true, ...result });
    } catch {
      // MONEI retries a 5xx after an upstream failure or an unfinished callback hook.
      log.error('MONEI webhook processing failed', { moneiPaymentId });
      return reply.status(500).send({ received: false });
    }
  });
};

function verifyWebhookBody(rawBody: string, signature: string): CallbackBody {
  const monei = getMoneiClient();
  const { moneiApiKey, moneiSigningSecrets } = getConfig();
  if (moneiApiKey.startsWith('pk_')) return monei.verifySignature(rawBody, signature);
  for (const secret of moneiSigningSecrets) {
    try {
      return monei.verifySignature(rawBody, signature, secret);
    } catch (error) {
      if (!(error instanceof ApiException)) throw error;
    }
  }
  throw new Error('Invalid MONEI signature');
}
