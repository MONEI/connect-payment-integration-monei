import Fastify, { LogController } from 'fastify';
import { createCommercetoolsClient, createMoneiClient } from './clients';
import type { Config } from './config';
import { CustomerDeletion } from './customer-deletion';

type Event = { type: string; resource?: { typeId?: string; id?: string } };
const invalidMessage = '[MONEI Customers] Invalid Pub/Sub message';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readEvent(body: unknown): Event {
  const data = (body as { message?: { data?: unknown } } | null)?.message?.data;
  if (typeof data !== 'string') throw new Error(invalidMessage);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new Error(invalidMessage);
  const message: Event | null = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (typeof message?.type !== 'string') throw new Error(invalidMessage);
  return message;
}

export function buildApp(config: Config) {
  const app = Fastify({
    logger: { level: config.loggerLevel },
    logController: new LogController({ disableRequestLogging: true }),
  });
  const deletion = new CustomerDeletion(
    createCommercetoolsClient(config),
    createMoneiClient(config.moneiApiKey),
    config,
  );

  app.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      request.log.error(invalidMessage);
      return reply.code(204).send();
    }
    request.log.error('[MONEI Customers] Could not process Pub/Sub message');
    return reply.code(500).send();
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.post('/events', async (request, reply) => {
    let event: Event;
    try {
      event = readEvent(request.body);
      if (event.type !== 'CustomerDeleted') return reply.code(204).send();
      if (
        event.resource?.typeId !== 'customer' ||
        typeof event.resource.id !== 'string' ||
        !uuid.test(event.resource.id)
      ) {
        throw new Error(invalidMessage);
      }
    } catch {
      request.log.error(invalidMessage);
      return reply.code(204).send();
    }
    return reply.code(await deletion.handle(event.resource.id, request.log)).send();
  });
  return app;
}
