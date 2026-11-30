import { ApiException } from '@monei-js/node-sdk';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { getConfig } from '../config/config';
import { log } from '../libs/logger';
import { getMoneiClient } from '../libs/monei';
import { MoneiPaymentService } from '../services/monei-payment.service';
import { MoneiPayment } from '../services/types/monei-payment.type';

type WebhookRoutesOptions = {
  paymentService: MoneiPaymentService;
};

const RAW_JSON = 'application/json';

/**
 * Receives MONEI callbacks. Registered in its own Fastify context so the JSON parser can be replaced
 * by a raw-body parser for this route only: the signature is computed over the exact bytes MONEI sent,
 * and a re-serialised body would not verify.
 */
export const webhookRoutes = async (fastify: FastifyInstance, opts: FastifyPluginOptions & WebhookRoutesOptions) => {
  fastify.removeContentTypeParser(RAW_JSON);
  fastify.addContentTypeParser(RAW_JSON, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  fastify.post<{ Body: Buffer }>('/webhooks/monei', { config: { rawBody: true } }, async (request, reply) => {
    const header = request.headers['monei-signature'];
    const signature = Array.isArray(header) ? header[0] : header;
    const rawBody = request.body?.toString('utf8') ?? '';

    let payment: MoneiPayment;
    try {
      if (!signature) throw new Error('Missing MONEI signature');
      payment = unwrap(verifyWebhookBody(rawBody, signature));
    } catch (error) {
      // The SDK verifies the signature before parsing the body.
      if (error instanceof SyntaxError) {
        return reply.status(400).send({ received: false, error: 'malformed body' });
      }
      log.warn('MONEI webhook rejected: invalid signature');
      return reply.status(401).send({ received: false, error: 'invalid signature' });
    }

    if (!payment?.id || !payment?.status) {
      return reply.status(400).send({ received: false, error: 'not a payment' });
    }

    try {
      const result = await opts.paymentService.applyMoneiPayment(payment);
      return reply.status(200).send({ received: true, ...result });
    } catch (error) {
      // A 5xx makes MONEI retry, which is what we want for transient commercetools errors.
      log.error('MONEI webhook processing failed', { moneiPaymentId: payment.id, error });
      return reply.status(500).send({ received: false });
    }
  });
};

function verifyWebhookBody(rawBody: string, signature: string): unknown {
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

/** Per-payment callbackUrl deliveries are a bare Payment; account webhooks wrap it in an event envelope. */
export function unwrap(body: unknown): MoneiPayment {
  const b = body as { object?: MoneiPayment } & Partial<MoneiPayment>;
  if (b && typeof b === 'object' && 'object' in b && b.object && typeof b.object === 'object') {
    return b.object;
  }
  return b as MoneiPayment;
}
