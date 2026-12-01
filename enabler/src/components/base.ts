import type {
  ComponentOptions,
  PaymentComponent,
  PaymentComponentState,
} from '../payment-enabler/payment-enabler';
import type { BaseOptions } from '../payment-enabler/payment-enabler-monei';
import { ProcessorError } from '../monei/processor-client';
import type { CreatePaymentRequest, CreatePaymentResponse } from '../monei/processor-client';
import type { MoneiAccountOptions, MoneiComponent, MoneiMethod } from '../monei/types';
import styles from '../style/style.module.scss';

const SYNC_INTERVAL_MS = 5_000;
const FINAL_SYNC_TIMEOUT_MS = 15_000;

type PreparedPayment = CreatePaymentRequest & { paymentToken?: string; cardholderName?: string };

function errorMessage(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : String(error);
}

function isRetryableConfirmError(message: string): boolean {
  return (
    message === 'Invalid payment method' ||
    message === 'Expired payment method' ||
    message === "Cardholder's name is mandatory" ||
    message === 'Card numbers are not allowed in paymentMethod.card.cardholderName'
  );
}

export abstract class BaseComponent implements PaymentComponent {
  protected readonly showPayButton: boolean;
  protected wrapper?: HTMLElement;
  protected component?: MoneiComponent;

  constructor(
    protected readonly method: MoneiMethod,
    protected readonly base: BaseOptions,
    private readonly options: ComponentOptions,
  ) {
    this.showPayButton = options.showPayButton ?? false;
  }

  abstract mount(target: string | HTMLElement): Promise<void>;
  abstract submit(opts: { storePaymentDetails?: boolean }): Promise<void>;

  async destroy(): Promise<void> {
    await this.release();
  }

  protected async release(): Promise<void> {
    const { component, wrapper } = this;
    this.component = undefined;
    this.wrapper = undefined;
    wrapper?.remove();
    await component?.destroy?.();
  }

  protected accountOptions(): MoneiAccountOptions | undefined {
    const { accountId, sessionId, amount, currency, methods } = this.base.config;
    const method = methods.find((entry) => entry.method === this.method && entry.mode === 'onsite');
    if (!method) return;
    return {
      accountId,
      sessionId,
      amount,
      currency,
      transactionType: method.transactionType,
      language: this.base.locale?.slice(0, 2),
    };
  }

  async isAvailable(): Promise<boolean> {
    return this.accountOptions() !== undefined;
  }

  async getState(): Promise<PaymentComponentState> {
    return {};
  }

  protected async runPayment(prepare: () => Promise<PreparedPayment | undefined>): Promise<void> {
    const wrapper = this.wrapper;
    if (!wrapper || this.base.activePayment) return;
    this.base.activePayment = wrapper;
    const button = wrapper.querySelector<HTMLButtonElement>('[data-monei-pay]');
    if (button) button.disabled = true;
    this.showError('');
    let paymentReference: string | undefined;
    let redirecting = false;
    try {
      const payment = await prepare();
      if (!payment || this.wrapper !== wrapper) return;
      const { paymentToken, cardholderName, ...request } = payment;
      let response: CreatePaymentResponse;
      try {
        response = await this.base.processor.createPayment(request);
      } catch (error) {
        if (
          error instanceof ProcessorError &&
          error.code === 'already_paid' &&
          error.paymentReference
        ) {
          if (this.wrapper === wrapper) {
            this.base.onComplete({ isSuccess: true, paymentReference: error.paymentReference });
          }
          return;
        }
        throw error;
      }
      paymentReference = response.paymentReference;
      if (this.wrapper !== wrapper) return;

      if (paymentToken === undefined && response.redirectUrl) {
        // Stay locked until the browser leaves: a second click during a slow navigation would create another payment.
        // A page restored from the back/forward cache must be payable again.
        window.addEventListener(
          'pageshow',
          (event) => {
            if (!event.persisted) return;
            if (this.base.activePayment === wrapper) this.base.activePayment = undefined;
            if (button) button.disabled = false;
          },
          { once: true },
        );
        window.location.assign(response.redirectUrl);
        redirecting = true;
        return;
      }

      if (paymentToken === undefined) {
        if (!request.storedPaymentMethodId) throw new Error('The payment page is unavailable. Try again.');
        await this.syncPayment(response, wrapper);
        return;
      }

      const { monei } = this.base;
      if (!monei) throw new Error('MONEI.js is unavailable. Try again.');
      try {
        await monei.confirmPayment({
          paymentId: response.moneiPaymentId,
          paymentToken,
          ...(request.method === 'card' &&
            cardholderName && { paymentMethod: { card: { cardholderName } } }),
        });
      } catch (error) {
        const message = errorMessage(error);
        if (isRetryableConfirmError(message)) {
          if (this.wrapper === wrapper) this.showError(message);
          return;
        }
        // A lost response can hide a successful confirm. Sync decides the outcome.
      }

      if (this.wrapper === wrapper) await this.syncPayment(response, wrapper);
    } catch (error) {
      if (this.wrapper === wrapper) this.reportError(error, paymentReference);
    } finally {
      if (!redirecting) {
        this.base.activePayment = undefined;
        if (button) button.disabled = false;
      }
    }
  }

  private async syncPayment(
    { paymentReference, expireAt }: CreatePaymentResponse,
    wrapper: HTMLElement,
  ): Promise<void> {
    let { outcome } = await this.base.processor.getPaymentStatus(paymentReference);
    if (this.wrapper !== wrapper) return;

    const status = wrapper.querySelector<HTMLElement>('[data-monei-status]')!;
    const deadline = expireAt === undefined ? Date.now() : expireAt * 1_000;
    try {
      while (outcome === 'processing' && Date.now() < deadline) {
        status.textContent = 'Payment in progress';
        const delay = Math.min(SYNC_INTERVAL_MS, deadline - Date.now());
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (this.wrapper !== wrapper) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          ({ outcome } = await this.base.processor.getPaymentStatus(
            paymentReference,
            AbortSignal.timeout(remaining),
          ));
        } catch {
          // A failed poll leaves the payment in progress until the next sync or the deadline.
        }
        if (this.wrapper !== wrapper) return;
      }
      if (outcome === 'processing' && expireAt !== undefined) {
        ({ outcome } = await this.base.processor.getPaymentStatus(
          paymentReference,
          AbortSignal.timeout(FINAL_SYNC_TIMEOUT_MS),
        ));
        if (this.wrapper !== wrapper) return;
      }
    } finally {
      status.textContent = '';
    }

    const isSuccess = outcome === 'success';
    if (!isSuccess) this.showError('The payment could not be completed. Try again.');
    this.base.onComplete({ isSuccess, paymentReference });
  }

  protected async mountWrapper(target: string | HTMLElement, markup: string): Promise<HTMLElement> {
    const container =
      typeof target === 'string' ? document.querySelector<HTMLElement>(target) : target;
    if (!container) throw new Error(`Mount target not found: ${target}`);
    const release = this.release();
    const wrapper = document.createElement('div');
    wrapper.className = styles.wrapper;
    wrapper.innerHTML =
      markup +
      '<div data-monei-error role="alert"></div><div data-monei-status role="status"></div>';
    container.prepend(wrapper);
    this.wrapper = wrapper;
    await release;
    return wrapper;
  }

  protected showError(message: string): void {
    const errorEl = this.wrapper?.querySelector<HTMLElement>('[data-monei-error]');
    if (errorEl) errorEl.textContent = message;
  }

  protected reportError(error: unknown, paymentReference?: string): void {
    this.showError(errorMessage(error));
    this.base.onError(error, paymentReference ? { paymentReference } : undefined);
  }

  protected async beforeSubmit(): Promise<{ storePaymentDetails?: boolean }> {
    return (await this.options.onPayButtonClick?.()) ?? {};
  }

  protected shouldStoreCard(requested?: boolean): boolean {
    return this.method === 'card' && !!this.base.config.storedPaymentMethodsConfig?.isEnabled &&
      (requested ?? this.base.getStorePaymentDetails?.() ?? false);
  }
}
