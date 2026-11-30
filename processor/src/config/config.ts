const DEFAULT_METHODS = 'card:onsite,bizum:onsite,paypal:onsite,applePay:onsite,googlePay:onsite';
const HOSTED_ONLY_METHODS = new Set(['mbway', 'multibanco']);
const METHODS = new Set(['card', 'bizum', 'paypal', 'applePay', 'googlePay', ...HOSTED_ONLY_METHODS]);

type PaymentMethodMode = 'onsite' | 'hosted';

function parseMethods(value: string | undefined): ReadonlyMap<string, PaymentMethodMode> {
  const methods = new Map<string, PaymentMethodMode>();
  for (const entry of (value?.trim() || DEFAULT_METHODS).split(',')) {
    const [method, mode, extra] = entry.split(':').map((part) => part.trim());
    if (
      !METHODS.has(method) ||
      (mode !== 'onsite' && mode !== 'hosted') ||
      extra !== undefined ||
      methods.has(method) ||
      (HOSTED_ONLY_METHODS.has(method) && mode !== 'hosted')
    ) {
      throw new Error('MONEI_METHODS must list unique method:mode pairs. MB WAY and Multibanco require hosted mode.');
    }
    methods.set(method, mode);
  }
  return methods;
}

function parseTransactionType(value: string | undefined): 'SALE' | 'AUTH' {
  const type = value?.trim().toUpperCase() || 'SALE';
  if (type !== 'SALE' && type !== 'AUTH') {
    throw new Error('MONEI_TRANSACTION_TYPE must be SALE or AUTH.');
  }
  return type;
}

function parseOptionalUrl(value: string | undefined, key: string): string | undefined {
  const url = value?.trim();
  if (!url) return undefined;
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${key} must be an absolute HTTP or HTTPS URL.`);
  }
  return url;
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const moneiApiKey = env.MONEI_API_KEY?.trim() ?? '';
  const keyPrefix = /^(pk|mk)_(test|live)_\S+$/.exec(moneiApiKey);
  if (!keyPrefix) {
    throw new Error('MONEI_API_KEY must start with pk_test_, pk_live_, mk_test_ or mk_live_ and include a key.');
  }
  const scopedKey = keyPrefix[1] === 'mk';
  const moneiMode: 'test' | 'live' = keyPrefix[2] === 'live' ? 'live' : 'test';

  const moneiSigningSecrets = env.MONEI_SIGNING_SECRET?.trim()
    ? env.MONEI_SIGNING_SECRET.split(',').map((secret) => secret.trim())
    : [];
  if (
    (scopedKey && moneiSigningSecrets.length === 0) ||
    moneiSigningSecrets.some((secret) => !/^mksec_\S+$/.test(secret))
  ) {
    throw new Error(
      'MONEI_SIGNING_SECRET must be a comma-separated list of mksec_ secrets and is required for mk_ keys.',
    );
  }

  const moneiAccountId = env.MONEI_ACCOUNT_ID?.trim() ?? '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(moneiAccountId)) {
    throw new Error('MONEI_ACCOUNT_ID must be a UUID.');
  }

  const storedPaymentMethodsEnabled = env.STORED_PAYMENT_METHODS_ENABLED?.trim() || 'false';
  if (storedPaymentMethodsEnabled !== 'true' && storedPaymentMethodsEnabled !== 'false') {
    throw new Error('STORED_PAYMENT_METHODS_ENABLED must be true or false.');
  }

  return {
    // Required by Payment SDK
    projectKey: env.CTP_PROJECT_KEY || 'payment-integration',
    clientId: env.CTP_CLIENT_ID || 'xxx',
    clientSecret: env.CTP_CLIENT_SECRET || 'xxx',
    jwksUrl: env.CTP_JWKS_URL || 'https://mc-api.europe-west1.gcp.commercetools.com/.well-known/jwks.json',
    jwtIssuer: env.CTP_JWT_ISSUER || 'https://mc-api.europe-west1.gcp.commercetools.com',
    authUrl: env.CTP_AUTH_URL || 'https://auth.europe-west1.gcp.commercetools.com',
    apiUrl: env.CTP_API_URL || 'https://api.europe-west1.gcp.commercetools.com',
    sessionUrl: env.CTP_SESSION_URL || 'https://session.europe-west1.gcp.commercetools.com/',
    checkoutUrl: env.CTP_CHECKOUT_URL || 'https://checkout.europe-west1.gcp.commercetools.com',
    healthCheckTimeout: parseInt(env.HEALTH_CHECK_TIMEOUT || '5000'),
    loggerLevel: env.LOGGER_LEVEL || 'info',

    moneiApiKey,
    moneiSigningSecrets,
    moneiAccountId,
    moneiMode,
    moneiApiUrl: parseOptionalUrl(env.MONEI_API_URL, 'MONEI_API_URL'),
    moneiMethods: parseMethods(env.MONEI_METHODS),
    moneiTransactionType: parseTransactionType(env.MONEI_TRANSACTION_TYPE),

    // Connect injects CONNECT_SERVICE_URL for the per-payment callback URL.
    connectServiceUrl: env.CONNECT_SERVICE_URL || '',
    merchantReturnUrl: parseOptionalUrl(env.MERCHANT_RETURN_URL, 'MERCHANT_RETURN_URL'),
    storedPaymentMethodsEnabled: storedPaymentMethodsEnabled === 'true',
    storedPaymentMethodsPaymentInterface: env.STORED_PAYMENT_METHODS_PAYMENT_INTERFACE?.trim() || 'monei',
  };
}

export const config = loadConfig(process.env);

export const getConfig = () => config;

export const getEnabledPaymentMethods = (): string[] => [...getConfig().moneiMethods.keys()];
