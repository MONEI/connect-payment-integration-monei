import { ErrorAuthErrorResponse, SessionHeaderAuthenticationHook } from '@commercetools/connect-payments-sdk';
import { Type } from '@sinclair/typebox';
import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import {
  PaymentErrorSchema,
  PaymentErrorSchemaDTO,
  PaymentRequestSchema,
  PaymentRequestSchemaDTO,
  PaymentResponseSchema,
  PaymentResponseSchemaDTO,
  PaymentSyncResponseSchema,
  PaymentSyncResponseSchemaDTO,
} from '../dtos/monei-payment.dto';
import { StoredPaymentMethodsResponseSchema } from '../dtos/stored-payment-methods.dto';
import { errorHandler } from '../libs/fastify/error-handler';
import { log } from '../libs/logger';
import { MoneiPaymentService, PaymentCreateError } from '../services/monei-payment.service';

type PaymentRoutesOptions = {
  paymentService: MoneiPaymentService;
  sessionHeaderAuthHook: SessionHeaderAuthenticationHook;
};

/**
 * Enabler-facing routes. Every route is authenticated with the Checkout session (X-Session-Id), so
 * the cart, the amount and the customer come from the session, never from the request body.
 */
export const paymentRoutes = async (fastify: FastifyInstance, opts: FastifyPluginOptions & PaymentRoutesOptions) => {
  fastify.post<{ Body: PaymentRequestSchemaDTO; Reply: PaymentResponseSchemaDTO | PaymentErrorSchemaDTO }>(
    '/payments',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate()],
      schema: {
        body: PaymentRequestSchema,
        response: {
          200: PaymentResponseSchema,
          400: PaymentErrorSchema,
          409: PaymentErrorSchema,
          500: PaymentErrorSchema,
          503: PaymentErrorSchema,
        },
      },
      errorHandler: (error, request, reply) => {
        if (error instanceof ErrorAuthErrorResponse) return errorHandler(error, request, reply);
        if (error instanceof PaymentCreateError) {
          const { code, message, paymentReference, statusCode } = error;
          return reply.status(statusCode).send({ code, message, paymentReference });
        }
        const status = error.statusCode;
        if (error.validation || (status && status >= 400 && status < 500)) {
          return reply.status(status ?? 400).send({ code: 'refused', message: 'Invalid payment request.' });
        }
        log.error('Could not create a payment in commercetools');
        return reply.status(500).send({ code: 'status_unknown', message: 'The payment could not be created.' });
      },
    },
    async (request, reply) => {
      const result = await opts.paymentService.createPayment({ data: request.body });
      return reply.status(200).send(result);
    },
  );

  /** Amount the enabler must present to wallet / Bizum components; always read from the session's cart. */
  fastify.get<{ Reply: { centAmount: number; currencyCode: string; fractionDigits: number } }>(
    '/payment-amount',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate()],
      schema: {
        response: {
          200: Type.Object({ centAmount: Type.Number(), currencyCode: Type.String(), fractionDigits: Type.Number() }),
        },
      },
    },
    async (_request, reply) => {
      const amount = await opts.paymentService.getPaymentAmount();
      return reply.status(200).send(amount);
    },
  );

  fastify.post<{ Params: { ref: string }; Reply: PaymentSyncResponseSchemaDTO }>(
    '/payments/:ref/sync',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate()],
      schema: {
        params: Type.Object({ ref: Type.String() }),
        response: { 200: PaymentSyncResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await opts.paymentService.syncPayment(request.params.ref);
      return reply.status(200).send(result);
    },
  );

  fastify.get(
    '/stored-payment-methods',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate()],
      schema: { response: { 200: StoredPaymentMethodsResponseSchema } },
    },
    async (_request, reply) => reply.send(await opts.paymentService.getStoredPaymentMethods()),
  );

  fastify.delete<{ Params: { id: string } }>(
    '/stored-payment-methods/:id',
    {
      preHandler: [opts.sessionHeaderAuthHook.authenticate()],
      schema: { params: Type.Object({ id: Type.String({ format: 'uuid' }) }) },
    },
    async (request, reply) => {
      await opts.paymentService.deleteStoredPaymentMethod(request.params.id);
      return reply.status(200).send();
    },
  );
};
