export function loadConfig(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is required.`);
    return value;
  };
  const moneiApiKey = required('MONEI_API_KEY');
  const keyPrefix = /^(pk|mk)_(test|live)_\S+$/.exec(moneiApiKey);
  if (!keyPrefix) {
    throw new Error(
      'MONEI_API_KEY must start with pk_test_, pk_live_, mk_test_ or mk_live_ and include a key.',
    );
  }
  const accountId = required('MONEI_ACCOUNT_ID');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) {
    throw new Error('MONEI_ACCOUNT_ID must be a UUID.');
  }
  return {
    projectKey: required('CTP_PROJECT_KEY'),
    clientId: required('CTP_CLIENT_ID'),
    clientSecret: required('CTP_CLIENT_SECRET'),
    authUrl: env.CTP_AUTH_URL?.trim() || 'https://auth.europe-west1.gcp.commercetools.com',
    apiUrl: env.CTP_API_URL?.trim() || 'https://api.europe-west1.gcp.commercetools.com',
    moneiApiKey,
    accountId,
    mode: keyPrefix[2],
    paymentInterface: env.STORED_PAYMENT_METHODS_PAYMENT_INTERFACE?.trim() || 'monei',
    port: Number(env.PORT || '8080'),
    loggerLevel: env.LOGGER_LEVEL || 'info',
  };
}

export type Config = ReturnType<typeof loadConfig>;
