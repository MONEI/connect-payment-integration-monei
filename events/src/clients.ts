import { createApiBuilderFromCtpClient } from '@commercetools/platform-sdk';
import { ClientBuilder } from '@commercetools/ts-client';
import { Monei } from '@monei-js/node-sdk';
import type { Config } from './config';

export const requestTimeout = 15_000;

export function createCommercetoolsClient({
  projectKey,
  clientId,
  clientSecret,
  authUrl,
  apiUrl,
}: Config) {
  const client = new ClientBuilder()
    .withClientCredentialsFlow({
      host: authUrl,
      projectKey,
      credentials: { clientId, clientSecret },
      httpClient: (input: string, init: RequestInit) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(requestTimeout) }),
    })
    .withHttpMiddleware({ host: apiUrl, timeout: requestTimeout })
    .build();
  return createApiBuilderFromCtpClient(client).withProjectKey({ projectKey });
}

export function createMoneiClient(apiKey: string) {
  const monei = new Monei(apiKey, {
    userAgent: `MONEI/commercetools/${process.env.npm_package_version}`,
  });
  const { defaults } = monei.client;
  // The SDK constructs ApiException from the response body alone.
  defaults.transformResponse = [
    ...[defaults.transformResponse ?? []].flat(),
    (data: unknown, _headers: unknown, status?: number) => {
      if (status === undefined || status < 400) return data;
      if (data !== null && typeof data === 'object') return { ...data, statusCode: status };
      return { statusCode: status, message: `MONEI API returned HTTP ${status}.` };
    },
  ];
  return monei;
}

export function statusCode(error: unknown): number | undefined {
  if (error instanceof Object && 'statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode;
  }
}
