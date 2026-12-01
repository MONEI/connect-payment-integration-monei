import { loadMonei } from '../monei/load-monei';
import { ProcessorClient } from '../monei/processor-client';
import type { ProcessorConfig } from '../monei/processor-client';
import type { MoneiSdk } from '../monei/types';
import { readReturnedPaymentReference } from '../monei/outcome';
import { CardBuilder } from '../components/payment-methods/card/card';
import { BizumBuilder } from '../components/payment-methods/bizum/bizum';
import { PayPalBuilder } from '../components/payment-methods/paypal/paypal';
import { ApplePayBuilder, GooglePayBuilder } from '../components/payment-methods/wallet/wallet';
import { HostedPaymentBuilder } from '../components/hosted';
import { StoredCardBuilder } from '../components/payment-methods/card/stored-card';
import { DropinEmbeddedBuilder } from '../dropin/dropin-embedded';
import {
  DropinType,
  EnablerOptions,
  PaymentComponentBuilder,
  PaymentDropinBuilder,
  PaymentEnabler,
  PaymentExpressBuilder,
  PaymentResult,
  StoredComponentBuilder,
  StoredPaymentMethod,
} from './payment-enabler';

export type BaseOptions = {
  monei?: MoneiSdk;
  /** Resolves when MONEI.js is loaded. Only onsite builders wait for it, so a CDN failure never blocks hosted methods. */
  moneiReady?: Promise<MoneiSdk>;
  processor: ProcessorClient;
  config: ProcessorConfig;
  locale?: string;
  countryCode?: string;
  onComplete: (result: PaymentResult) => void;
  onError: (error: unknown, context?: { paymentReference?: string }) => void;
  activePayment?: HTMLElement;
  getStorePaymentDetails?: () => boolean;
};

export const SUPPORTED_COMPONENTS = {
  card: CardBuilder,
  bizum: BizumBuilder,
  paypal: PayPalBuilder,
  applePay: ApplePayBuilder,
  googlePay: GooglePayBuilder,
} as const;

/**
 * MONEI enabler for commercetools Checkout.
 *
 *   const enabler = new Enabler({ processorUrl, sessionId, onComplete, onError });
 *   const builder = await enabler.createComponentBuilder('bizum');
 *   builder.build({ showPayButton: true }).mount('#bizum');
 *
 * Card data is collected inside MONEI-hosted iframes (MONEI.js), so the storefront stays out of PCI scope.
 * MONEI.js handles onsite confirmation, including any challenge. The processor syncs the result.
 */
export class MoneiPaymentEnabler implements PaymentEnabler {
  readonly setupData: Promise<{ baseOptions: BaseOptions }>;
  private storePaymentDetails = false;

  constructor(
    options: EnablerOptions,
    deps: { loadMonei?: typeof loadMonei; processor?: ProcessorClient } = {},
  ) {
    this.setupData = MoneiPaymentEnabler.setup(options, deps, () => this.storePaymentDetails);
  }

  private static async setup(
    options: EnablerOptions,
    deps: { loadMonei?: typeof loadMonei; processor?: ProcessorClient },
    getStorePaymentDetails: () => boolean,
  ): Promise<{ baseOptions: BaseOptions }> {
    const processor =
      deps.processor ?? new ProcessorClient(options.processorUrl, options.sessionId);
    const config = await processor.getConfig();

    const baseOptions: BaseOptions = {
      processor,
      config,
      locale: options.locale,
      countryCode: options.countryCode,
      onComplete: options.onComplete ?? (() => {}),
      onError: options.onError ?? (() => {}),
      getStorePaymentDetails,
    };

    await MoneiPaymentEnabler.handleRedirectReturn(baseOptions);
    if (config.methods.some(({ mode }) => mode === 'onsite')) {
      baseOptions.moneiReady = (deps.loadMonei ?? loadMonei)().then((monei) => {
        baseOptions.monei = monei;
        return monei;
      });
      // Only onsite builders await it; this keeps a failed load from surfacing as an unhandled rejection.
      baseOptions.moneiReady.catch(() => {});
    }
    return { baseOptions };
  }

  /**
   * After a redirect method the shopper lands back on the checkout page with the CT payment reference in
   * the URL. Re-read the payment through the processor (which syncs it with MONEI) and report the outcome.
   */
  static async handleRedirectReturn(
    baseOptions: BaseOptions,
    href: string | undefined = typeof window !== 'undefined' ? window.location.href : undefined,
  ): Promise<void> {
    const paymentReference = href ? readReturnedPaymentReference(href) : undefined;
    if (!paymentReference) return;
    try {
      const { outcome } = await baseOptions.processor.getPaymentStatus(paymentReference);
      if (outcome === 'processing') return;
      baseOptions.onComplete({ isSuccess: outcome === 'success', paymentReference });
    } catch (error) {
      baseOptions.onError(error, { paymentReference });
    }
  }

  async createComponentBuilder(type: string): Promise<PaymentComponentBuilder | never> {
    const { baseOptions } = await this.setupData;
    const hosted = baseOptions.config.methods.find(
      ({ method, mode }) => method === type && mode === 'hosted',
    );
    if (hosted) return new HostedPaymentBuilder(hosted.method, baseOptions);

    const Builder = Object.prototype.hasOwnProperty.call(SUPPORTED_COMPONENTS, type)
      ? SUPPORTED_COMPONENTS[type as keyof typeof SUPPORTED_COMPONENTS]
      : undefined;
    if (!Builder) {
      throw new Error(
        `Component type not supported: ${type}. Supported types: ${Object.keys(SUPPORTED_COMPONENTS).join(', ')}`,
      );
    }
    await baseOptions.moneiReady;
    return new Builder(baseOptions);
  }

  async createDropinBuilder(type: DropinType): Promise<PaymentDropinBuilder | never> {
    const { baseOptions } = await this.setupData;
    if (type !== DropinType.embedded) {
      throw new Error(`Drop-in type not supported: ${type}. Supported types: embedded`);
    }
    await baseOptions.moneiReady;
    return new DropinEmbeddedBuilder(baseOptions);
  }

  async createStoredPaymentMethodBuilder(type: string): Promise<StoredComponentBuilder | never> {
    const { baseOptions } = await this.setupData;
    if (type !== 'card' || !baseOptions.config.storedPaymentMethodsConfig?.isEnabled) {
      throw new Error(`Stored payment method is unavailable: ${type}`);
    }
    return new StoredCardBuilder(baseOptions);
  }

  async createExpressBuilder(type: string): Promise<PaymentExpressBuilder | never> {
    throw new Error(`Express checkout is not supported yet (requested: ${type})`);
  }

  async isStoredPaymentMethodsEnabled(): Promise<boolean> {
    const { baseOptions } = await this.setupData;
    return baseOptions.config.storedPaymentMethodsConfig?.isEnabled ?? false;
  }

  async getStoredPaymentMethods({ allowedMethodTypes }: { allowedMethodTypes: string[] }): Promise<{
    storedPaymentMethods: StoredPaymentMethod[];
  }> {
    const { baseOptions } = await this.setupData;
    if (!baseOptions.config.storedPaymentMethodsConfig?.isEnabled || !allowedMethodTypes.includes('card')) {
      return { storedPaymentMethods: [] };
    }
    const { storedPaymentMethods } = await baseOptions.processor.getStoredPaymentMethods();
    return { storedPaymentMethods: storedPaymentMethods.filter(({ type }) => allowedMethodTypes.includes(type)) };
  }

  setStorePaymentDetails(enabled: boolean): void {
    this.storePaymentDetails = enabled;
  }
}
