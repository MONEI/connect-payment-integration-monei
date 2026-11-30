import { ApiException, Monei } from '@monei-js/node-sdk';
import packageJSON from '../../package.json';
import { getConfig } from '../config/config';

let moneiClient: Monei | undefined;

export function getMoneiClient(): Monei {
  if (moneiClient) return moneiClient;

  const { moneiApiKey, moneiApiUrl } = getConfig();
  const monei = new Monei(moneiApiKey, {
    baseURL: moneiApiUrl,
    userAgent: `MONEI/commercetools/${packageJSON.version}`,
  });

  // The SDK constructs ApiException from the response body alone.
  const { defaults } = monei.client;
  defaults.transformResponse = [
    ...[defaults.transformResponse ?? []].flat(),
    (data: unknown, _headers: unknown, status?: number) => {
      if (status === undefined || status < 400) return data;
      if (data !== null && typeof data === 'object') {
        return (data as { statusCode?: unknown }).statusCode === undefined ? { ...data, statusCode: status } : data;
      }
      return { statusCode: status, message: `MONEI API returned HTTP ${status}.` };
    },
  ];

  // Transport errors can contain the outgoing Authorization header.
  monei.client.interceptors.response.use(undefined, (error: unknown) => {
    throw error instanceof ApiException ? error : new Error('MONEI API request failed.');
  });

  moneiClient = monei;
  return moneiClient;
}
