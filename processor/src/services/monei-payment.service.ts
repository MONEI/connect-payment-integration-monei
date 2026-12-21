import { createHmac, randomUUID } from 'node:crypto';
import {
  Cart,
  ErrorGeneral,
  ErrorInvalidField,
  ErrorInvalidOperation,
  ErrorRequiredField,
  ErrorResourceNotFound,
  Errorx,
  GenerateCardDetailsCustomFieldsDraft,
  healthCheckCommercetoolsPermissions,
  statusHandler,
} from '@commercetools/connect-payments-sdk';
import { Payment, PaymentMethod, Transaction } from '@commercetools/platform-sdk';
import {
  ApiException,
  Monei,
  CreatePaymentRequest as MoneiCreatePaymentRequest,
  PaymentStatus,
} from '@monei-js/node-sdk';
import packageJSON from '../../package.json';
import { getConfig, getEnabledPaymentMethods } from '../config/config';
import { getStoredPaymentMethodsConfig } from '../config/stored-payment-methods.config';
import {
  PaymentErrorSchemaDTO,
  PaymentMethodType,
  PaymentRequestSchemaDTO,
  PaymentResponseSchemaDTO,
  PaymentSyncResponseSchemaDTO,
} from '../dtos/monei-payment.dto';
import { SupportedPaymentComponentsSchemaDTO } from '../dtos/operations/payment-componets.dto';
import { AmountSchemaDTO, PaymentModificationStatus } from '../dtos/operations/payment-intents.dto';
import { TransactionDraftDTO, TransactionResponseDTO } from '../dtos/operations/transaction.dto';
import { StoredPaymentMethodsResponse } from '../dtos/stored-payment-methods.dto';
import { hasStatusCode, isCustomObjectCreateConflict } from '../libs/ct-errors';
import { createCustomObject, readCustomObject, writeCustomObject } from '../libs/custom-objects';
import {
  getCartIdFromContext,
  getCheckoutTransactionItemIdFromContext,
  getMerchantReturnUrlFromContext,
  getProcessorUrlFromContext,
} from '../libs/fastify/context/context';
import { acquireLease, holdsLease, Lease, releaseLease } from '../libs/lease';
import { log } from '../libs/logger';
import { getMoneiClient } from '../libs/monei';
import { computeTransactionActions, writeTransactions } from '../libs/write-transactions';
import { appLogger, paymentSDK } from '../payment-sdk';
import { AbstractPaymentService } from './abstract-payment.service';
import { applyMoneiPayment, applyMoneiPaymentToCtPayment } from './apply-monei-payment';
import { CustomerService } from './customer.service';
import {
  deleteSequence,
  getRecurringFrequency,
  getRecurringJobByKey,
  readSequence,
  saveSequence,
  SEQUENCE_CONTAINER,
} from './recurring-payment';
import {
  buildRecurringOutcome,
  buildRecurringResponse,
  readRecurringTransaction,
  RECURRING_TRANSACTION_CONTAINER,
  RecurringOutcome,
  settleRecurringTransaction,
} from './recurring-transaction';
import {
  CancelPaymentRequest,
  CapturePaymentRequest,
  ConfigResponse,
  PaymentProviderModificationResponse,
  RefundPaymentRequest,
  ReversePaymentRequest,
  StatusResponse,
} from './types/operation.type';
import { CreatePaymentRequest, MoneiPayment, MoneiPaymentServiceOptions } from './types/monei-payment.type';

export const MONEI_PAYMENT_INTERFACE = 'monei';

const REFERENCE_METHODS = new Set<string>([PaymentMethodType.MBWAY, PaymentMethodType.MULTIBANCO]);
const SALE_ONLY_METHODS = new Set<string>([PaymentMethodType.BIZUM, ...REFERENCE_METHODS]);
const UNKNOWN_CREATE_WINDOW_MS = 2 * 60 * 60 * 1000;
const MONEI_REQUEST_TIMEOUT_MS = 15_000;
const LEASED_MONEI_DEADLINE_MS = 90_000;
const SYNC_TIMEOUT_MS = 10_000;
const SYNC_INTERVAL_MS = 1000;
const HOOK_MARKER_CONTAINER = 'monei-hooks';

type PaymentMetadata = {
  saveCard?: boolean;
  recurringFirstPayment?: boolean;
  recurringFrequency?: number;
  storedPaymentMethodId?: string;
  recurringCharge?: boolean;
  checkoutTransactionItemId?: string;
};
type PaymentCreateCode = PaymentErrorSchemaDTO['code'];

type PaymentOperation = {
  payment: Payment;
  moneiPayment: MoneiPayment;
  options: { signal: AbortSignal; timeout: number };
  assertLease: () => Promise<void>;
};

type OperationTransaction = Pick<Transaction, 'type' | 'state'> & {
  interactionId: string;
  amount: AmountSchemaDTO;
};

function getMoneiTransactionType(method: string, { isRecurring }: { isRecurring: boolean }): 'SALE' | 'AUTH' {
  return isRecurring || SALE_ONLY_METHODS.has(method) ? 'SALE' : getConfig().moneiTransactionType;
}

function successfulAmount(payment: Payment, type: Transaction['type']): number {
  return payment.transactions
    .filter((row) => row.type === type && row.state === 'Success')
    .reduce((amount, row) => amount + row.amount.centAmount, 0);
}

function validOperationAmount(amount: AmountSchemaDTO, currency: string, maximum: number): boolean {
  return (
    Number.isSafeInteger(amount.centAmount) &&
    amount.centAmount > 0 &&
    amount.centAmount <= maximum &&
    amount.currencyCode === currency
  );
}

function operationResult(
  pspReference: string,
  success: boolean,
  message?: string,
): PaymentProviderModificationResponse {
  return {
    pspReference,
    outcome: success ? PaymentModificationStatus.APPROVED : PaymentModificationStatus.REJECTED,
    ...(message && { message }),
  };
}

function operationTransactionActions(payment: Payment, transaction: OperationTransaction) {
  // The SDK's fallback matches Initial rows by amount when there is no interfaceId.
  const transactions = payment.transactions.filter((row) => row.interactionId === transaction.interactionId);
  return computeTransactionActions({ ...payment, transactions }, transaction);
}

// MONEI words its duplicate-order refusals differently ("has already been paid", "is already being processed").
function isDuplicateOrderMessage(message: string): boolean {
  return /\border\b.*\balready\b/i.test(message);
}

export class PaymentCreateError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: PaymentCreateCode,
    message: string,
    public readonly paymentReference?: string,
  ) {
    super(message);
  }
}

function sessionId(cartId: string, apiKey: string): string {
  const key = createHmac('sha256', apiKey).update('commercetools:monei:session').digest();
  return createHmac('sha256', key).update(cartId).digest('hex').slice(0, 40);
}

function isPaidInFull(error: unknown): boolean {
  return error instanceof ErrorInvalidOperation && error.message === 'The cart has already been paid in full';
}

/** PAID_OUT is a later state of a successful capture, so it settles a capture like SUCCEEDED. */
function isCaptured(status: string): boolean {
  return status === 'SUCCEEDED' || status === 'PAID_OUT';
}

/** A failed capture attempt does not count: MONEI may still have completed that capture later. */
function hasLiveCharge(payment: Payment): boolean {
  return payment.transactions.some(({ type, state }) => type === 'Charge' && state !== 'Failure');
}

function isApproved(status: PaymentStatus): boolean {
  return status === 'SUCCEEDED' || status === 'AUTHORIZED' || status === 'PAID_OUT';
}

function isPending(status: PaymentStatus): boolean {
  return status === 'PENDING' || status === 'PENDING_PROCESSING';
}

function inProgress(): PaymentCreateError {
  return new PaymentCreateError(
    409,
    'in_progress',
    'A payment for this cart is still in progress. Try again in a few minutes.',
  );
}

function unknownStatus(): PaymentCreateError {
  return new PaymentCreateError(503, 'status_unknown', 'The payment status could not be checked. Try again later.');
}

function operationInProgress(message = 'A payment operation is still in progress.'): Errorx {
  return new Errorx({ httpErrorStatus: 409, code: 'in_progress', message });
}

function coveredAmount(payment: Payment): number {
  const settled = payment.transactions.filter(({ state }) => state === 'Success' || state === 'Pending');
  const base = settled.some(({ type }) => type === 'Charge') ? 'Charge' : 'Authorization';
  return settled.reduce((amount, transaction) => {
    if (transaction.type === base) return amount + transaction.amount.centAmount;
    if (transaction.type === 'Refund' || transaction.type === 'CancelAuthorization') {
      return amount - transaction.amount.centAmount;
    }
    return amount;
  }, 0);
}

export class MoneiPaymentService extends AbstractPaymentService {
  private readonly moneiClient: Monei;
  private readonly customerService: CustomerService;

  constructor(opts: MoneiPaymentServiceOptions) {
    super(opts.ctCartService, opts.ctPaymentService, opts.ctPaymentMethodService, opts.ctRecurringPaymentJobService);
    this.moneiClient = opts.moneiClient ?? getMoneiClient();
    this.customerService = new CustomerService(this.moneiClient);
  }

  // ---------------------------------------------------------------------------------------------
  // Operations API (/operations/*)
  // ---------------------------------------------------------------------------------------------

  public async config(): Promise<ConfigResponse> {
    const config = getConfig();
    const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    const amount = await this.ctCartService.getPaymentAmount({ cart }).catch((error: unknown) => {
      if (!isPaidInFull(error)) throw error;
      return { centAmount: 0, currencyCode: (cart.taxedPrice?.totalGross ?? cart.totalPrice).currencyCode };
    });
    const isRecurring = this.ctCartService.isRecurringCart(cart);
    return {
      accountId: config.moneiAccountId,
      sessionId: sessionId(cart.id, config.moneiApiKey),
      amount: amount.centAmount,
      currency: amount.currencyCode,
      methods: [...config.moneiMethods]
        .filter(([method]) => !isRecurring || (config.storedPaymentMethodsEnabled && method === PaymentMethodType.CARD))
        .map(([method, mode]) => ({
          method,
          mode,
          transactionType: getMoneiTransactionType(method, { isRecurring }),
        })),
      storedPaymentMethodsConfig: {
        isEnabled:
          getStoredPaymentMethodsConfig().enabled &&
          !!cart.customerId &&
          config.moneiMethods.has(PaymentMethodType.CARD),
      },
    };
  }

  public async status(): Promise<StatusResponse> {
    const cfg = getConfig();
    const requiredPermissions = [
      'manage_orders',
      'manage_payments',
      'manage_payment_methods',
      ...(cfg.storedPaymentMethodsEnabled ? ['manage_recurring_payment_jobs'] : []),
      'manage_types',
      'view_customers',
      'view_sessions',
      'introspect_oauth_tokens',
    ];

    const handler = await statusHandler({
      timeout: cfg.healthCheckTimeout,
      log: appLogger,
      checks: [
        healthCheckCommercetoolsPermissions({
          requiredPermissions,
          ctAuthorizationService: paymentSDK.ctAuthorizationService,
          projectKey: cfg.projectKey,
        }),
        async () => {
          const name = 'MONEI API';
          try {
            await this.moneiClient.paymentMethods.getAllowed();
          } catch (error) {
            const statusCode = error instanceof ApiException ? error.statusCode : undefined;
            const refused = statusCode === 401 || statusCode === 403;
            return {
              name,
              status: 'DOWN',
              message: refused ? 'MONEI refused MONEI_API_KEY.' : 'MONEI key check failed.',
              details: { statusCode },
            };
          }
          return {
            name,
            status: 'UP',
            message: 'MONEI accepted the API key.',
            details: {
              environment: cfg.moneiMode,
              paymentMethods: getEnabledPaymentMethods(),
            },
          };
        },
      ],
      metadataFn: async () => ({
        name: packageJSON.name,
        description: packageJSON.description,
        '@commercetools/connect-payments-sdk': packageJSON.dependencies['@commercetools/connect-payments-sdk'],
      }),
    })();

    return handler.body;
  }

  public async getSupportedPaymentComponents(): Promise<SupportedPaymentComponentsSchemaDTO> {
    const enabled = getEnabledPaymentMethods();
    return {
      dropins: [{ type: 'embedded' }],
      components: enabled.map((type) => ({ type })),
      express: [],
    };
  }

  public async capturePayment(request: CapturePaymentRequest): Promise<PaymentProviderModificationResponse> {
    const { amount } = request;
    return this.withPaymentLease(
      request.payment.id,
      (operation) => this.capture(operation, amount),
      (payment) => {
        const authorized = successfulAmount(payment, 'Authorization');
        if (
          payment.paymentMethodInfo.method === PaymentMethodType.PAYPAL &&
          amount.centAmount < authorized &&
          validOperationAmount(amount, payment.amountPlanned.currencyCode, authorized)
        ) {
          return 'PayPal payments can only be captured in full';
        }
      },
    );
  }

  private async capture(
    operation: PaymentOperation,
    amount: AmountSchemaDTO,
  ): Promise<PaymentProviderModificationResponse> {
    const { moneiPayment, options } = operation;
    const { id, status } = moneiPayment;
    const { payment, completed } = await this.reconcileCapture(operation);
    if (completed) {
      return operationResult(id, false, `A previous capture of ${completed.centAmount} completed.`);
    }
    if (payment.transactions.some(({ type, state }) => type === 'Charge' && state === 'Success')) {
      return operationResult(id, false, 'This payment has already been captured.');
    }
    if (isCaptured(status) && !hasLiveCharge(payment)) {
      const row = {
        type: 'Charge',
        state: 'Success',
        interactionId: `${id}:capture:${randomUUID()}`,
        amount: { centAmount: moneiPayment.amount, currencyCode: moneiPayment.currency },
      } as const;
      const { applied } = await writeTransactions(
        payment.id,
        (current) => {
          if (hasLiveCharge(current)) return [];
          return operationTransactionActions(current, row);
        },
        operation.assertLease,
      );
      if (applied) {
        log.warn('Recorded a capture already completed at MONEI.', { ctPaymentId: payment.id, moneiPaymentId: id });
      }
      return operationResult(id, false, 'This payment has already been captured.');
    }
    if (status !== 'AUTHORIZED') return operationResult(id, false, 'The payment must be authorized to capture.');

    if (!validOperationAmount(amount, payment.amountPlanned.currencyCode, successfulAmount(payment, 'Authorization'))) {
      return operationResult(id, false, 'The capture amount must be positive and within the authorized amount.');
    }

    const row = { type: 'Charge', interactionId: `${id}:capture:${randomUUID()}`, amount } as const;
    await this.startOperationTransaction(operation, payment, row);
    const result = await this.callMoneiOperation(operation, () =>
      this.moneiClient.payments.capture(id, { amount: amount.centAmount }, options),
    );
    const settled = await this.settleCapture(operation, row, result.payment);
    return operationResult(id, settled.completed !== undefined);
  }

  public async cancelPayment(request: CancelPaymentRequest): Promise<PaymentProviderModificationResponse> {
    return this.withPaymentLease(request.payment.id, (operation) => this.cancelAuthorization(operation));
  }

  public async refundPayment(request: RefundPaymentRequest): Promise<PaymentProviderModificationResponse> {
    return this.withPaymentLease(request.payment.id, (operation) => this.refund(operation, request.amount));
  }

  public async reversePayment(request: ReversePaymentRequest): Promise<PaymentProviderModificationResponse> {
    return this.withPaymentLease(request.payment.id, async (operation) => {
      let { payment } = await this.reconcileCapture(operation);
      const { moneiPayment, assertLease } = operation;
      const { id, status } = moneiPayment;
      const openSale = payment.transactions.some(
        ({ type, state, interactionId }) =>
          type === 'Charge' && interactionId === id && (state === 'Initial' || state === 'Pending'),
      );
      if (openSale && (status === 'SUCCEEDED' || status === 'PAID_OUT')) {
        const applied = await applyMoneiPaymentToCtPayment(moneiPayment, payment.id, assertLease);
        if (applied.mismatch) return operationResult(id, false, 'The payment does not match the MONEI payment.');
        payment = applied.payment;
      }
      if (successfulAmount(payment, 'Charge') > 0) return this.refund({ ...operation, payment });
      if (status === 'AUTHORIZED' || successfulAmount(payment, 'Authorization') > 0) {
        return this.cancelAuthorization({ ...operation, payment });
      }
      if (!payment.transactions.some(({ state }) => state === 'Initial' || state === 'Pending')) {
        return operationResult(id, false, 'There is no payment transaction to reverse.');
      }
      // The base transaction already records an open payment. Apply closes that row.
      if (status === 'CANCELED') return this.applyPendingReversal(operation, moneiPayment);
      if (status !== 'PENDING') return operationResult(id, false, 'This payment cannot be canceled.');

      const result = await this.callMoneiOperation(operation, () =>
        this.moneiClient.payments.cancel(id, {}, operation.options),
      );
      if (result.payment?.status === 'CANCELED') return this.applyPendingReversal(operation, result.payment);

      log.error('MONEI refused to cancel the pending payment', { ctPaymentId: payment.id, moneiPaymentId: id });
      return operationResult(id, false);
    });
  }

  public async handleTransaction(draft: TransactionDraftDTO): Promise<TransactionResponseDTO> {
    if (draft.type !== 'Recurring') throw new ErrorInvalidField('type', draft.type || 'not-provided', 'Recurring');
    const key = draft.checkoutTransactionItemId;
    const lease = await acquireLease(`rtx-${key}`);
    if (!lease) return buildRecurringResponse('Pending');

    try {
      const existing = await readRecurringTransaction(key);
      const started = existing
        ? { record: existing, isRetry: true }
        : await this.startRecurringTransaction(draft, lease);
      if ('transactionStatus' in started) return started;
      const { record, isRetry } = started;
      const { value } = record;
      if (value.state !== 'charging') {
        if (value.state !== 'Pending') return buildRecurringResponse(value.state, value.ctPaymentId, value.message);
        // Records written before the PSP id was stored may still have it on the CT Payment.
        const moneiId =
          value.moneiPaymentId ?? (await this.ctPaymentService.getPayment({ id: value.ctPaymentId })).interfaceId;
        if (!moneiId) return buildRecurringResponse('Pending', value.ctPaymentId);
        const result = await this.reconcileRecurringPayment(moneiId, value.ctPaymentId);
        const settled = await settleRecurringTransaction(key, record, result);
        return buildRecurringResponse(settled.state, value.ctPaymentId, settled.message);
      }

      const payment = await this.ctPaymentService.getPayment({ id: value.ctPaymentId });
      const cart = await this.ctCartService.getCart({ id: value.cartId });
      if (!cart.paymentInfo?.payments.some(({ id }) => id === payment.id)) {
        await this.ctCartService.addPayment({
          resource: { id: cart.id, version: cart.version },
          paymentId: payment.id,
        });
      }
      if (!(await holdsLease(lease))) return buildRecurringResponse('Pending', payment.id);

      const result = payment.interfaceId
        ? await this.reconcileRecurringPayment(payment.interfaceId, payment.id)
        : await this.chargeRecurringPayment(key, value.sequenceId, payment, { isRetry });
      const settled = await settleRecurringTransaction(key, record, result);
      return buildRecurringResponse(settled.state, payment.id, settled.message);
    } finally {
      await releaseLease(lease).catch(() =>
        log.error('Could not release the recurring charge lease', { checkoutTransactionItemId: key }),
      );
    }
  }

  private async startRecurringTransaction(draft: TransactionDraftDTO, lease: Lease) {
    if (!getStoredPaymentMethodsConfig().enabled) throw new ErrorInvalidOperation('Saved cards are disabled.');
    const { cartId, paymentMethodId, checkoutTransactionItemId } = draft;
    if (!paymentMethodId) throw new ErrorRequiredField('paymentMethodId');

    const cart = await this.ctCartService.getCart({ id: cartId });
    const { customerId } = cart;
    if (!customerId) throw new ErrorInvalidOperation('A recurring charge requires a customer on the cart.');
    const cartAmount = await this.ctCartService.getPaymentAmount({ cart });
    const amountPlanned = draft.amount ?? cartAmount;
    if (amountPlanned.currencyCode !== cartAmount.currencyCode) {
      throw new ErrorInvalidField('amount.currencyCode', amountPlanned.currencyCode, cartAmount.currencyCode);
    }
    if (!validOperationAmount(amountPlanned, cartAmount.currencyCode, cartAmount.centAmount)) {
      throw new ErrorInvalidField(
        'amount.centAmount',
        String(amountPlanned.centAmount),
        `an integer from 1 to ${cartAmount.centAmount}`,
      );
    }

    const method = await this.getStoredCard(paymentMethodId, customerId);
    if (!method.token?.value || method.paymentMethodStatus !== 'Active') {
      return buildRecurringResponse('Failed', undefined, 'The saved card is unavailable.');
    }
    const sequence = await readSequence(method.id, amountPlanned.currencyCode);
    if (!sequence)
      return buildRecurringResponse('Failed', undefined, 'The saved card has no recurring payment sequence.');
    if (!(await holdsLease(lease))) return buildRecurringResponse('Pending');

    const paymentKey = `monei-rtx-${checkoutTransactionItemId}`;
    const payment = await this.getOrCreateRecurringPayment(paymentKey, {
      key: paymentKey,
      amountPlanned,
      checkoutTransactionItemId,
      paymentMethodInfo: { paymentInterface: MONEI_PAYMENT_INTERFACE, method: PaymentMethodType.CARD },
      customer: { typeId: 'customer', id: customerId },
    });
    const value = { ctPaymentId: payment.id, state: 'charging', cartId, sequenceId: sequence.sequenceId } as const;
    try {
      const record = await writeCustomObject(RECURRING_TRANSACTION_CONTAINER, checkoutTransactionItemId, 0, value);
      return { record, isRetry: false };
    } catch (error) {
      if (!isCustomObjectCreateConflict(error)) throw error;
      const record = await readRecurringTransaction(checkoutTransactionItemId);
      if (record) return { record, isRetry: true };
      throw error;
    }
  }

  private async getOrCreateRecurringPayment(
    key: string,
    draft: Parameters<typeof this.ctPaymentService.createPayment>[0],
  ) {
    const resource = paymentSDK.ctAPI.client.payments().withKey({ key });
    try {
      return (await resource.get().execute()).body;
    } catch (error) {
      if (!hasStatusCode(error, 404)) throw error;
    }
    return this.ctPaymentService.createPayment(draft);
  }

  private async chargeRecurringPayment(
    checkoutTransactionItemId: string,
    sequenceId: string,
    payment: Payment,
    { isRetry }: { isRetry: boolean },
  ): Promise<RecurringOutcome> {
    const ctPaymentId = payment.id;
    const callbackUrl = this.getCallbackUrl();
    let moneiPayment: MoneiPayment;
    try {
      moneiPayment = await this.moneiClient.payments.recurring(
        sequenceId,
        {
          orderId: ctPaymentId,
          amount: payment.amountPlanned.centAmount,
          transactionType: 'SALE',
          callbackUrl,
          metadata: { ctPaymentId, recurringCharge: true, checkoutTransactionItemId },
        },
        { timeout: MONEI_REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      if (
        !(error instanceof ApiException) ||
        error.statusCode < 400 ||
        error.statusCode >= 500 ||
        [408, 409, 425, 429].includes(error.statusCode)
      )
        throw error;
      if (error.statusCode === 400 && isRetry && isDuplicateOrderMessage(error.message)) {
        // An earlier attempt already owns the order id. Its callback can supply the PSP id.
        return { ctPaymentId, state: 'Pending' };
      }
      return { ctPaymentId, state: 'Failed', message: error.message };
    }

    return this.applyRecurringPaymentResult(moneiPayment, ctPaymentId);
  }

  private async reconcileRecurringPayment(moneiPaymentId: string, ctPaymentId: string): Promise<RecurringOutcome> {
    const moneiPayment = await this.moneiClient.payments.get(moneiPaymentId, { timeout: MONEI_REQUEST_TIMEOUT_MS });
    return this.applyRecurringPaymentResult(moneiPayment, ctPaymentId);
  }

  private async applyRecurringPaymentResult(
    moneiPayment: MoneiPayment,
    ctPaymentId: string,
  ): Promise<RecurringOutcome> {
    const applied = await applyMoneiPaymentToCtPayment(moneiPayment, ctPaymentId);
    if (applied.mismatch) throw new Error('MONEI returned a mismatched recurring payment.');
    const outcome = buildRecurringOutcome(ctPaymentId, moneiPayment);
    if (!outcome) throw new Error('MONEI returned an unexpected recurring payment status.');
    return outcome;
  }

  // ---------------------------------------------------------------------------------------------
  // /payments — called by the enabler inside a Checkout session
  // ---------------------------------------------------------------------------------------------

  public async createPayment({ data }: CreatePaymentRequest): Promise<PaymentResponseSchemaDTO> {
    const config = getConfig();
    const mode = config.moneiMethods.get(data.method);
    if (!mode) throw new PaymentCreateError(400, 'refused', 'This payment method is unavailable.');
    const merchantReturnUrl = getMerchantReturnUrlFromContext() ?? config.merchantReturnUrl;
    if (mode === 'hosted' && !merchantReturnUrl) {
      log.error('A return URL is required for hosted payments');
      throw new PaymentCreateError(400, 'refused', 'This payment method is unavailable.');
    }

    const cartId = getCartIdFromContext();
    const lease = await acquireLease(`cart-${cartId}`);
    if (!lease) throw inProgress();

    try {
      // Stop PSP calls before the cart lease can expire, including time spent in the guard.
      const moneiOptions = { signal: AbortSignal.timeout(LEASED_MONEI_DEADLINE_MS), timeout: MONEI_REQUEST_TIMEOUT_MS };
      const ctCart = await this.ctCartService.getCart({ id: cartId });
      const { customerId } = ctCart;
      const { storePaymentMethod, storedPaymentMethodId } = data;
      const isRecurring = this.ctCartService.isRecurringCart(ctCart);
      if (isRecurring && (!config.storedPaymentMethodsEnabled || data.method !== PaymentMethodType.CARD)) {
        throw new PaymentCreateError(400, 'refused', 'Recurring carts require saved cards and a card payment.');
      }
      const stored = getStoredPaymentMethodsConfig();
      let paymentToken: string | undefined;
      if (storePaymentMethod || storedPaymentMethodId) {
        if (
          !stored.enabled ||
          !customerId ||
          data.method !== PaymentMethodType.CARD ||
          (storePaymentMethod && storedPaymentMethodId)
        ) {
          throw new PaymentCreateError(400, 'refused', 'This saved card request is unavailable.');
        }
        if (storedPaymentMethodId) {
          const method = await this.getStoredCard(storedPaymentMethodId, customerId).catch((error: unknown) => {
            if (!(error instanceof ErrorResourceNotFound)) throw error;
            throw new PaymentCreateError(400, 'refused', 'This saved card is unavailable.');
          });
          paymentToken = method.token?.value;
          if (!paymentToken || method.paymentMethodStatus !== 'Active') {
            throw new PaymentCreateError(400, 'refused', 'This saved card is unavailable.');
          }
        }
      }
      const frequency = isRecurring
        ? await this.selectRecurringFrequency(cartId, ctCart.totalPrice.currencyCode, storedPaymentMethodId)
        : undefined;
      await this.guardCartPayments(ctCart, moneiOptions);

      const amountPlanned = await this.ctCartService.getPaymentAmount({ cart: ctCart }).catch((error: unknown) => {
        if (!isPaidInFull(error)) throw error;
        throw new PaymentCreateError(409, 'nothing_to_pay', 'There is nothing left to pay.');
      });
      if (moneiOptions.signal.aborted) throw unknownStatus();
      const checkoutTransactionItemId = getCheckoutTransactionItemIdFromContext();
      const ctPayment = await this.ctPaymentService.createPayment({
        amountPlanned,
        paymentMethodInfo: { paymentInterface: MONEI_PAYMENT_INTERFACE, method: data.method },
        checkoutTransactionItemId,
        ...(ctCart.customerId && { customer: { typeId: 'customer', id: ctCart.customerId } }),
        ...(!ctCart.customerId && ctCart.anonymousId && { anonymousId: ctCart.anonymousId }),
      });
      await this.ctCartService.addPayment({
        resource: { id: ctCart.id, version: ctCart.version },
        paymentId: ctPayment.id,
      });

      const transactionType = getMoneiTransactionType(data.method, { isRecurring });
      const moneiCustomerId = customerId
        ? await this.customerService.getOrCreateCustomerId(
            customerId,
            undefined,
            undefined,
            ctCart.billingAddress?.phone,
          )
        : null;
      const request = this.buildMoneiRequest({
        ctCart,
        ctPayment,
        method: data.method,
        mode,
        transactionType,
        merchantReturnUrl,
        paymentToken,
      });
      const moneiRequest: MoneiCreatePaymentRequest = {
        ...request,
        ...(frequency !== undefined && { sequence: { type: 'recurring', recurring: { frequency } } }),
        metadata: {
          ...request.metadata,
          ...(isRecurring && {
            recurringFirstPayment: true,
            storedPaymentMethodId,
            recurringFrequency: frequency,
            // The MONEI callback has no Checkout session.
            checkoutTransactionItemId,
          }),
        },
      };
      const type = transactionType === 'AUTH' ? 'Authorization' : 'Charge';
      const refusal = new PaymentCreateError(400, 'refused', 'The payment was refused. Try another payment method.');
      const recordCreateFailure = () =>
        writeTransactions(ctPayment.id, (payment) =>
          computeTransactionActions(payment, { type, amount: amountPlanned, state: 'Failure' }),
        );
      if (moneiOptions.signal.aborted) {
        await recordCreateFailure();
        throw new PaymentCreateError(503, 'refused', 'The payment could not be started. Try again.');
      }

      let moneiPayment: MoneiPayment;
      try {
        moneiPayment = await this.createMoneiPayment(moneiRequest, moneiOptions, {
          customerId,
          moneiCustomerId,
          shouldSaveCard: !!storePaymentMethod || isRecurring,
          isRecurring,
        });
      } catch (error) {
        if (error instanceof PaymentCreateError) {
          await recordCreateFailure();
          throw error;
        }
        const status = error instanceof ApiException ? error.statusCode : undefined;
        if (typeof status === 'number' && status >= 400 && status < 500) {
          await recordCreateFailure();
          throw refusal;
        }
        log.error('MONEI create result is unknown', { ctPaymentId: ctPayment.id, cartId, status });
        throw unknownStatus();
      }

      const { id: moneiPaymentId, status } = moneiPayment;
      try {
        await writeTransactions(ctPayment.id, (payment) => [
          ...(!payment.interfaceId ? [{ action: 'setInterfaceId' as const, interfaceId: moneiPaymentId }] : []),
          ...computeTransactionActions(payment, {
            type,
            amount: amountPlanned,
            state: status === 'FAILED' ? 'Failure' : 'Initial',
            interactionId: moneiPaymentId,
            interfaceId: moneiPaymentId,
          }),
        ]);
      } catch {
        log.error('Could not record MONEI create in commercetools', {
          ctPaymentId: ctPayment.id,
          moneiPaymentId,
          status,
        });
        if (status === 'PENDING') {
          try {
            const canceled = await this.moneiClient.payments.cancel(
              moneiPaymentId,
              {},
              { timeout: MONEI_REQUEST_TIMEOUT_MS },
            );
            if (canceled.status !== 'CANCELED') throw new Error('MONEI did not cancel the payment.');
          } catch {
            log.error('Could not cancel MONEI payment after the commercetools write failed', { moneiPaymentId });
          }
        }
        throw new PaymentCreateError(500, 'status_unknown', 'The payment could not be recorded. Try again later.');
      }

      if (status === 'FAILED') throw refusal;
      const action = moneiPayment.nextAction;
      const redirectUrl = action?.redirectUrl;
      const shouldRedirect = storedPaymentMethodId ? action?.type !== 'COMPLETE' : mode === 'hosted';
      return {
        paymentReference: ctPayment.id,
        moneiPaymentId,
        ...(moneiRequest.expireAt !== undefined && { expireAt: moneiRequest.expireAt }),
        ...(shouldRedirect && redirectUrl && { redirectUrl }),
      };
    } finally {
      try {
        await releaseLease(lease);
      } catch {
        log.error('Could not release the cart payment lease', { cartId });
      }
    }
  }

  private async selectRecurringFrequency(
    cartId: string,
    currency: string,
    storedPaymentMethodId?: string,
  ): Promise<number | undefined> {
    const [cart, existing] = await Promise.all([
      this.ctCartService.getCart({
        id: cartId,
        expand: ['lineItems[*].recurrenceInfo.recurrencePolicy', 'customLineItems[*].recurrenceInfo.recurrencePolicy'],
      }),
      storedPaymentMethodId ? readSequence(storedPaymentMethodId, currency) : undefined,
    ]);
    const frequency = getRecurringFrequency(cart);
    if (!existing) return frequency;
    // One day is compatible with every order that can already use an older, unmeasured mapping.
    if (existing.frequency === undefined) return 1;
    if (existing.frequency > frequency) return frequency;
  }

  private async createMoneiPayment(
    request: MoneiCreatePaymentRequest,
    options: { signal: AbortSignal; timeout: number },
    {
      customerId,
      moneiCustomerId,
      shouldSaveCard,
      isRecurring,
    }: {
      customerId?: string;
      moneiCustomerId: string | null;
      shouldSaveCard: boolean;
      isRecurring: boolean;
    },
  ): Promise<MoneiPayment> {
    if (!customerId || !moneiCustomerId) {
      if (isRecurring)
        throw new PaymentCreateError(400, 'refused', 'A MONEI customer is required for recurring payments.');
      return this.moneiClient.payments.create(request, options);
    }

    try {
      return await this.moneiClient.payments.create(
        {
          ...request,
          customerId: moneiCustomerId,
          ...(shouldSaveCard && { generatePaymentToken: true, metadata: { ...request.metadata, saveCard: true } }),
        },
        options,
      );
    } catch (error) {
      if (!(error instanceof ApiException && error.statusCode === 404 && error.message === 'Customer not found')) {
        throw error;
      }
      try {
        await this.retireStoredCards(customerId);
        await this.customerService.forgetCustomerId(customerId, moneiCustomerId);
      } catch {
        // Retain the stale customer link so another payment can retry cleanup.
        log.error('Could not retire saved cards of a deleted MONEI customer', { customerId });
      }
      if (isRecurring) {
        throw new PaymentCreateError(400, 'refused', 'The MONEI customer is unavailable. Try again with a new card.');
      }
      return this.moneiClient.payments.create(request, options);
    }
  }

  // The tokens died with the MONEI customer, so checkout must stop offering these cards.
  private async retireStoredCards(customerId: string): Promise<void> {
    const lease = await acquireLease(`hook-${customerId}-save-card`);
    if (!lease) throw new Error('A saved card update is still in progress.');

    try {
      const methods: PaymentMethod[] = [];
      for await (const method of this.findStoredPaymentMethods(customerId)) methods.push(method);
      for (const { id, version } of methods) {
        if (!(await holdsLease(lease))) throw new Error('The saved card cleanup lost its lease.');
        // Keep the card discoverable for cleanup if deleting its mapping fails.
        await deleteSequence(id);
        await this.ctPaymentMethodService.delete({ id, version, customerId });
      }
    } finally {
      await releaseLease(lease);
    }
  }

  private async guardCartPayments(cart: Cart, moneiOptions: { signal: AbortSignal; timeout: number }): Promise<void> {
    const references = cart.paymentInfo?.payments ?? [];
    const payments = await Promise.all(
      references.map(({ id, obj }) => obj ?? this.ctPaymentService.getPayment({ id })),
    );
    const candidates: Payment[] = [];
    for (const payment of payments) {
      if (payment.paymentMethodInfo.paymentInterface !== MONEI_PAYMENT_INTERFACE) continue;
      if (payment.transactions.length === 0) {
        if (Date.now() - Date.parse(payment.createdAt) < UNKNOWN_CREATE_WINDOW_MS) throw inProgress();
        log.error('MONEI payment still has no transaction after two hours', {
          cartId: cart.id,
          ctPaymentId: payment.id,
        });
      }
      if (
        payment.transactions.some(
          ({ type, state }) => (type === 'Charge' || type === 'Authorization') && state !== 'Failure',
        )
      ) {
        candidates.push(payment);
      }
    }

    let approvedReference: string | undefined;
    let partlyRefunded = false;
    const pending: { payment: Payment; moneiPayment: MoneiPayment }[] = [];
    for (const payment of candidates) {
      let moneiPayment: MoneiPayment;
      try {
        moneiPayment = await this.moneiClient.payments.get(this.requireInterfaceId(payment), moneiOptions);
      } catch {
        log.error('Could not check the existing MONEI payment', { cartId: cart.id, ctPaymentId: payment.id });
        throw unknownStatus();
      }
      const result = await applyMoneiPaymentToCtPayment(moneiPayment, payment.id);
      if (result.mismatch) throw unknownStatus();

      if (moneiPayment.status === 'PARTIALLY_REFUNDED') partlyRefunded = true;
      if (isApproved(moneiPayment.status)) approvedReference ??= payment.id;
      if (isPending(moneiPayment.status)) pending.push({ payment: result.payment, moneiPayment });
    }

    if (partlyRefunded) throw this.cartChanged(cart.id);

    for (const { payment, moneiPayment } of pending) {
      if (moneiPayment.status !== 'PENDING' || REFERENCE_METHODS.has(payment.paymentMethodInfo.method ?? '')) {
        throw inProgress();
      }
      let canceled: MoneiPayment;
      try {
        canceled = await this.moneiClient.payments.cancel(moneiPayment.id, {}, moneiOptions);
      } catch {
        throw inProgress();
      }
      if (canceled.status !== 'CANCELED') throw inProgress();
      const result = await applyMoneiPaymentToCtPayment(canceled, payment.id);
      if (result.mismatch) throw unknownStatus();
    }

    if (approvedReference) {
      await this.refusePaidCart(cart, payments, approvedReference);
    }
  }

  private async refusePaidCart(cart: Cart, payments: Payment[], approvedReference: string): Promise<never> {
    const leases: Lease[] = [];
    try {
      for (const payment of payments) {
        if (payment.paymentMethodInfo.paymentInterface !== MONEI_PAYMENT_INTERFACE) continue;
        const lease = await acquireLease(`payment-${payment.id}`);
        if (!lease) throw inProgress();
        leases.push(lease);
      }
      const current = await Promise.all(payments.map(({ id }) => this.ctPaymentService.getPayment({ id })));
      const held = await Promise.all(leases.map(holdsLease));
      if (!held.every(Boolean) || leases.some(({ expiresAt }) => expiresAt <= Date.now())) throw inProgress();
      if (
        current.some(
          (payment) =>
            payment.paymentMethodInfo.paymentInterface === MONEI_PAYMENT_INTERFACE &&
            payment.transactions.some(({ type, state }) => type === 'Refund' && state === 'Initial'),
        )
      )
        throw inProgress();
      const covered = current.reduce((amount, payment) => amount + coveredAmount(payment), 0);
      const total = cart.taxedPrice?.totalGross ?? cart.totalPrice;
      if (covered !== total.centAmount) throw this.cartChanged(cart.id);
      if (cart.cartState !== 'Ordered') log.warn('Paid cart has no order', { cartId: cart.id });
      throw new PaymentCreateError(409, 'already_paid', 'This cart has already been paid.', approvedReference);
    } finally {
      const releases = await Promise.allSettled(leases.map(releaseLease));
      if (releases.some(({ status }) => status === 'rejected')) {
        log.error('Could not release payment leases after checking cart coverage', { cartId: cart.id });
      }
    }
  }

  private cartChanged(cartId: string): PaymentCreateError {
    log.error('Cart changed after MONEI payment', { cartId });
    return new PaymentCreateError(409, 'cart_changed', 'The cart changed after payment.');
  }

  /** Amount for the current session's cart, for components that must display it before a payment exists. */
  public async getPaymentAmount(): Promise<{ centAmount: number; currencyCode: string; fractionDigits: number }> {
    const ctCart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    const amount = await this.ctCartService.getPaymentAmount({ cart: ctCart });
    return {
      centAmount: amount.centAmount,
      currencyCode: amount.currencyCode,
      fractionDigits: amount.fractionDigits ?? 2,
    };
  }

  public async syncPayment(ctPaymentId: string): Promise<PaymentSyncResponseSchemaDTO> {
    const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    if (!cart.paymentInfo?.payments.some(({ id }) => id === ctPaymentId)) {
      throw new ErrorResourceNotFound(ctPaymentId);
    }
    const payment = await this.ctPaymentService.getPayment({ id: ctPaymentId });
    if (payment.paymentMethodInfo.paymentInterface !== MONEI_PAYMENT_INTERFACE) {
      throw new ErrorResourceNotFound(ctPaymentId);
    }

    const moneiId = this.requireInterfaceId(payment);
    const referenceMethod = REFERENCE_METHODS.has(payment.paymentMethodInfo.method ?? '');
    let moneiPayment = await this.moneiClient.payments.get(moneiId, { timeout: MONEI_REQUEST_TIMEOUT_MS });
    if (!referenceMethod && isPending(moneiPayment.status)) {
      const deadline = Date.now() + SYNC_TIMEOUT_MS;
      while (isPending(moneiPayment.status) && Date.now() < deadline) {
        const pause = Math.min(SYNC_INTERVAL_MS, deadline - Date.now());
        await new Promise<void>((resolve) => setTimeout(resolve, pause));
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          moneiPayment = await this.moneiClient.payments.get(moneiId, { timeout: remaining });
        } catch (error) {
          if (Date.now() < deadline) throw error;
          break;
        }
      }
    }

    const applied = await applyMoneiPaymentToCtPayment(moneiPayment, ctPaymentId);
    if (applied.mismatch) throw new ErrorGeneral('The payment could not be verified.');
    const metadata = moneiPayment.metadata as PaymentMetadata | undefined;
    if (metadata?.recurringCharge === true) {
      await this.settleRecurringPaymentFromMetadata(moneiPayment, ctPaymentId, metadata.checkoutTransactionItemId);
    }

    const { status } = moneiPayment;
    if (isApproved(status) || (referenceMethod && status === 'PENDING')) return { status, outcome: 'success' };
    if (isPending(status)) return { status, outcome: 'processing' };
    return { status, outcome: 'failure' };
  }

  public async applyMoneiPayment(moneiPayment: MoneiPayment): Promise<{ ctPaymentId?: string; applied: boolean }> {
    const result = await applyMoneiPayment(moneiPayment);
    if (!result) {
      log.warn('MONEI webhook for unknown payment', { moneiPaymentId: moneiPayment.id });
      return { applied: false };
    }
    if (!result.mismatch) {
      const metadata = moneiPayment.metadata as PaymentMetadata | undefined;
      if (metadata?.recurringCharge === true) {
        await this.settleRecurringPaymentFromMetadata(
          moneiPayment,
          result.payment.id,
          metadata.checkoutTransactionItemId,
        );
      } else {
        const methodId = await this.saveCardAfterSuccess(moneiPayment, result.payment, metadata);
        if (
          moneiPayment.status === 'SUCCEEDED' &&
          metadata?.recurringFirstPayment === true &&
          metadata.checkoutTransactionItemId
        ) {
          await this.createRecurringJobAfterSuccess(result.payment, methodId);
        }
      }
    }
    return { ctPaymentId: result.payment.id, applied: result.applied };
  }

  private async settleRecurringPaymentFromMetadata(
    moneiPayment: MoneiPayment,
    ctPaymentId: string,
    key?: string,
  ): Promise<void> {
    const outcome = buildRecurringOutcome(ctPaymentId, moneiPayment);
    if (!key || !outcome) return;
    const record = await readRecurringTransaction(key);
    if (record?.value.ctPaymentId === ctPaymentId) await settleRecurringTransaction(key, record, outcome);
  }

  private async createRecurringJobAfterSuccess(payment: Payment, methodId?: string): Promise<void> {
    const { id: ctPaymentId, amountPlanned } = payment;
    const markerKey = `${ctPaymentId}-recurring-job`;
    const lease = await acquireLease(`hook-${ctPaymentId}-recurring-job`);
    if (!lease) throw new Error('The recurring job hook is still in progress.');

    try {
      if (await readCustomObject(HOOK_MARKER_CONTAINER, markerKey)) return;
      const cart = await this.ctCartService.getCartByPaymentId({ paymentId: ctPaymentId });
      if (!this.ctCartService.isRecurringCart(cart)) return;
      let job = await getRecurringJobByKey(ctPaymentId);
      if (!job) {
        if (!methodId || !(await readSequence(methodId, amountPlanned.currencyCode)))
          throw new Error('The recurring payment has no saved card sequence.');
        if (!(await holdsLease(lease))) throw new Error('The recurring job hook lost its lease.');
        const draft = {
          originPayment: { typeId: 'payment', id: ctPaymentId },
          paymentMethod: { typeId: 'payment-method', id: methodId },
          key: ctPaymentId,
        };
        job =
          (await this.ctRecurringPaymentJobService.createRecurringPaymentJobIfApplicable(draft)) ??
          (await getRecurringJobByKey(ctPaymentId));
        if (!job) throw new Error('Could not create the recurring payment job.');
      }
      await createCustomObject(HOOK_MARKER_CONTAINER, markerKey, { jobId: job.id });
    } finally {
      await releaseLease(lease);
    }
  }

  private async saveCardAfterSuccess(
    moneiPayment: MoneiPayment,
    payment: Payment,
    metadata?: PaymentMetadata,
  ): Promise<string | undefined> {
    const {
      enabled,
      config: { paymentInterface, interfaceAccount },
    } = getStoredPaymentMethodsConfig();
    const { status, paymentToken, paymentMethod, sequenceId } = moneiPayment;
    const customerId = payment.customer?.id;
    const storedPaymentMethodId = metadata?.storedPaymentMethodId;
    const isRecurring = metadata?.recurringFirstPayment === true;
    if (
      !enabled ||
      !customerId ||
      payment.paymentMethodInfo.paymentInterface !== MONEI_PAYMENT_INTERFACE ||
      payment.paymentMethodInfo.method !== PaymentMethodType.CARD ||
      (status !== 'SUCCEEDED' && status !== 'AUTHORIZED') ||
      metadata?.saveCard !== true ||
      (!paymentToken && !storedPaymentMethodId)
    )
      return;

    const key = `${payment.id}-save-card`;
    // Customer scope: serialize saves for the same token and the buyer's delete guard.
    const lease = await acquireLease(`hook-${customerId}-save-card`);
    if (!lease) throw new Error('The saved card hook is still in progress.');

    try {
      const marker = await readCustomObject<{ paymentMethodId?: string }>(HOOK_MARKER_CONTAINER, key);
      if (marker) return marker.value.paymentMethodId;

      try {
        await paymentSDK.ctAPI.client.customers().withId({ ID: customerId }).get().execute();
      } catch (error) {
        if (!hasStatusCode(error, 404)) throw error;
        return;
      }

      let methodId = storedPaymentMethodId && (await this.getStoredCard(storedPaymentMethodId, customerId)).id;
      if (!methodId) {
        for await (const method of this.findStoredPaymentMethods(customerId)) {
          if (method.token?.value !== paymentToken) continue;
          methodId = method.id;
          break;
        }
      }
      if (!(await holdsLease(lease))) throw new Error('The saved card hook lost its lease.');
      if (!methodId && paymentToken) {
        const card = paymentMethod?.card;
        const expiry = card?.expiration ? new Date(card.expiration * 1000) : undefined;
        const saved = await paymentSDK.ctAPI.paymentMethod.create({
          customer: { typeId: 'customer', id: customerId },
          paymentInterface,
          interfaceAccount,
          method: PaymentMethodType.CARD,
          paymentMethodStatus: 'Active',
          default: false,
          token: { value: paymentToken },
          custom: GenerateCardDetailsCustomFieldsDraft({
            brand: card?.brand,
            lastFour: card?.last4,
            expiryMonth: expiry && expiry.getUTCMonth() + 1,
            expiryYear: expiry?.getUTCFullYear(),
          }),
        });
        methodId = saved.id;
      }
      if (isRecurring && methodId) {
        const frequency = metadata.recurringFrequency;
        const currency = payment.amountPlanned.currencyCode;
        if (sequenceId) {
          await saveSequence(methodId, currency, { sequenceId, frequency });
        } else if (frequency !== undefined || !(await readSequence(methodId, currency))) {
          throw new Error('MONEI did not return a recurring payment sequence.');
        }
      }
      await createCustomObject(HOOK_MARKER_CONTAINER, key, {
        done: true,
        ...(isRecurring && { paymentMethodId: methodId }),
      });
      return methodId;
    } finally {
      await releaseLease(lease);
    }
  }

  public async getStoredPaymentMethods(): Promise<StoredPaymentMethodsResponse> {
    const stored = getStoredPaymentMethodsConfig();
    if (!stored.enabled) return { storedPaymentMethods: [] };
    const { customerId } = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    if (!customerId) return { storedPaymentMethods: [] };

    const storedPaymentMethods: StoredPaymentMethodsResponse['storedPaymentMethods'] = [];
    for await (const method of this.findStoredPaymentMethods(customerId)) {
      if (method.method !== PaymentMethodType.CARD || method.paymentMethodStatus !== 'Active' || !method.token?.value)
        continue;
      const { id, createdAt, default: isDefault, custom } = method;
      const { brand, lastFour, expiryMonth, expiryYear } = custom?.fields ?? {};
      storedPaymentMethods.push({
        id,
        type: PaymentMethodType.CARD,
        createdAt,
        isDefault,
        displayOptions: {
          ...(typeof brand === 'string' && { brand: { key: brand } }),
          endDigits: typeof lastFour === 'string' ? lastFour : undefined,
          expiryMonth: typeof expiryMonth === 'number' ? expiryMonth : undefined,
          expiryYear: typeof expiryYear === 'number' ? expiryYear : undefined,
        },
      });
    }
    return { storedPaymentMethods };
  }

  public async deleteStoredPaymentMethod(id: string): Promise<void> {
    if (!getStoredPaymentMethodsConfig().enabled) throw new ErrorResourceNotFound(id);
    const { customerId } = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    if (!customerId) throw new ErrorResourceNotFound(id);

    const method = await this.getStoredCard(id, customerId);
    const lease = await acquireLease(`hook-${customerId}-save-card`);
    if (!lease) throw operationInProgress('A saved card update is still in progress.');
    try {
      if (await readCustomObject(SEQUENCE_CONTAINER, id)) {
        throw new Errorx({
          httpErrorStatus: 409,
          code: 'recurring_card',
          message: 'This card is linked to recurring payments. Contact the merchant to remove it.',
        });
      }
      if (!(await holdsLease(lease))) throw operationInProgress('The saved card update lost its lease.');
      const deleted = await this.ctPaymentMethodService.delete({ id: method.id, version: method.version, customerId });
      if (deleted.token?.value) await this.customerService.deletePaymentMethod(customerId, deleted.token.value);
    } finally {
      await releaseLease(lease);
    }
  }

  private async getStoredCard(id: string, customerId: string): Promise<PaymentMethod> {
    const { paymentInterface, interfaceAccount } = getStoredPaymentMethodsConfig().config;
    const method = await paymentSDK.ctAPI.client
      .paymentMethods()
      .withId({ ID: id })
      .get()
      .execute()
      .then(({ body }) => body)
      .catch((error: unknown) => {
        if (hasStatusCode(error, 404)) throw new ErrorResourceNotFound(id);
        throw error;
      });
    if (
      method.customer?.id !== customerId ||
      method.paymentInterface !== paymentInterface ||
      method.interfaceAccount !== interfaceAccount ||
      method.method !== PaymentMethodType.CARD
    ) {
      throw new ErrorResourceNotFound(id);
    }
    return method;
  }

  private async *findStoredPaymentMethods(customerId: string): AsyncGenerator<PaymentMethod> {
    const { paymentInterface, interfaceAccount } = getStoredPaymentMethodsConfig().config;
    const paymentMethods = paymentSDK.ctAPI.client.paymentMethods();
    const owned =
      'customer(id=:customerId) and paymentInterface=:paymentInterface and interfaceAccount=:interfaceAccount';
    const limit = 100;
    let lastId: string | undefined;
    for (;;) {
      const {
        body: { results },
      } = await paymentMethods
        .get({
          queryArgs: {
            where: lastId ? `${owned} and id > :lastId` : owned,
            'var.customerId': customerId,
            'var.paymentInterface': paymentInterface,
            'var.interfaceAccount': interfaceAccount,
            ...(lastId && { 'var.lastId': lastId }),
            sort: 'id asc',
            withTotal: false,
            limit,
          },
        })
        .execute();
      yield* results;
      if (results.length < limit) return;
      lastId = results[results.length - 1].id;
    }
  }

  private buildMoneiRequest(args: {
    ctCart: Cart;
    ctPayment: Payment;
    method: PaymentRequestSchemaDTO['method'];
    mode: 'onsite' | 'hosted';
    transactionType: 'SALE' | 'AUTH';
    merchantReturnUrl?: string;
    paymentToken?: string;
  }): MoneiCreatePaymentRequest {
    const { ctCart, ctPayment, method, mode, transactionType, merchantReturnUrl, paymentToken } = args;
    const cfg = getConfig();
    const billing = ctCart.billingAddress;
    const shipping = ctCart.shippingAddress;
    const name = [billing?.firstName, billing?.lastName].filter(Boolean).join(' ') || undefined;
    const callbackUrl = this.getCallbackUrl();
    const returnUrl = merchantReturnUrl ? new URL(merchantReturnUrl) : undefined;
    returnUrl?.searchParams.set('ctPaymentReference', ctPayment.id);

    return {
      amount: ctPayment.amountPlanned.centAmount,
      currency: ctPayment.amountPlanned.currencyCode,
      orderId: ctPayment.id,
      description: `commercetools cart ${ctCart.id}`,
      allowedPaymentMethods: [method],
      transactionType,
      ...(paymentToken && { paymentToken }),
      ...(mode === 'onsite' && {
        sessionId: sessionId(ctCart.id, cfg.moneiApiKey),
        expireAt: Math.floor(Date.now() / 1000) + 30 * 60,
      }),
      customer: {
        email: ctCart.customerEmail ?? billing?.email,
        name,
        phone: billing?.phone ?? billing?.mobile,
      },
      ...(billing && {
        billingDetails: {
          name,
          email: billing.email,
          phone: billing.phone ?? billing.mobile,
          address: {
            line1: [billing.streetName, billing.streetNumber].filter(Boolean).join(' ') || undefined,
            line2: billing.additionalStreetInfo,
            city: billing.city,
            state: billing.region ?? billing.state,
            zip: billing.postalCode,
            country: billing.country,
          },
        },
      }),
      ...(shipping && {
        shippingDetails: {
          name: [shipping.firstName, shipping.lastName].filter(Boolean).join(' ') || undefined,
          address: {
            line1: [shipping.streetName, shipping.streetNumber].filter(Boolean).join(' ') || undefined,
            line2: shipping.additionalStreetInfo,
            city: shipping.city,
            state: shipping.region ?? shipping.state,
            zip: shipping.postalCode,
            country: shipping.country,
          },
        },
      }),
      ...(callbackUrl && { callbackUrl }),
      ...(returnUrl && {
        completeUrl: returnUrl.href,
        cancelUrl: returnUrl.href,
        failUrl: returnUrl.href,
      }),
      metadata: { ctPaymentId: ctPayment.id, transactionType },
    };
  }

  private getCallbackUrl(): string | undefined {
    const processorUrl = getConfig().connectServiceUrl || getProcessorUrlFromContext();
    return processorUrl ? `${processorUrl.replace(/\/$/, '')}/webhooks/monei` : undefined;
  }

  private requireInterfaceId(payment: Payment): string {
    if (!payment.interfaceId) {
      throw new ErrorInvalidOperation(`Payment ${payment.id} has no MONEI payment id (interfaceId).`);
    }
    return payment.interfaceId;
  }

  private async withPaymentLease(
    paymentId: string,
    run: (operation: PaymentOperation) => Promise<PaymentProviderModificationResponse>,
    getRejectionMessage?: (payment: Payment) => string | undefined,
  ): Promise<PaymentProviderModificationResponse> {
    const lease = await acquireLease(`payment-${paymentId}`);
    if (!lease) throw operationInProgress();
    const assertLease = async () => {
      if (!(await holdsLease(lease))) throw operationInProgress();
    };

    try {
      const options = { signal: AbortSignal.timeout(LEASED_MONEI_DEADLINE_MS), timeout: MONEI_REQUEST_TIMEOUT_MS };
      const payment = await this.ctPaymentService.getPayment({ id: paymentId });
      const id = this.requireInterfaceId(payment);
      const rejectionMessage = getRejectionMessage?.(payment);
      if (rejectionMessage) return operationResult(id, false, rejectionMessage);
      const moneiPayment = await this.moneiClient.payments.get(id, options);
      return await run({ payment, moneiPayment, options, assertLease });
    } finally {
      try {
        await releaseLease(lease);
      } catch {
        log.error('Could not release the payment operation lease', { ctPaymentId: paymentId });
      }
    }
  }

  private async callMoneiOperation(
    { moneiPayment, options, assertLease }: PaymentOperation,
    call: () => Promise<MoneiPayment>,
  ): Promise<{ payment?: MoneiPayment; refetched?: true }> {
    await assertLease();
    try {
      return { payment: await call() };
    } catch (error) {
      if (error instanceof ApiException && error.statusCode >= 400 && error.statusCode < 500) return {};
      // If the read also fails, the caller leaves the Initial row for a later request to reconcile.
      return { payment: await this.moneiClient.payments.get(moneiPayment.id, options), refetched: true };
    }
  }

  private startOperationTransaction(
    { assertLease }: PaymentOperation,
    payment: Payment,
    row: Omit<OperationTransaction, 'state'>,
  ) {
    return writeTransactions(
      payment.id,
      (current) => {
        // The baseline was computed before reading MONEI. A concurrent write requires a fresh operation.
        if (current.version !== payment.version) throw operationInProgress();
        return operationTransactionActions(current, { ...row, state: 'Initial' });
      },
      assertLease,
    );
  }

  private writeOperationTransaction({ payment, assertLease }: PaymentOperation, row: OperationTransaction) {
    return writeTransactions(payment.id, (current) => operationTransactionActions(current, row), assertLease);
  }

  private async settleCapture(
    operation: PaymentOperation,
    row: Omit<OperationTransaction, 'state'>,
    captured?: MoneiPayment,
  ): Promise<{ payment: Payment; completed?: AmountSchemaDTO }> {
    const completed =
      captured && isCaptured(captured.status)
        ? { centAmount: captured.amount, currencyCode: captured.currency }
        : undefined;
    if (
      !completed ||
      (completed.centAmount === row.amount.centAmount && completed.currencyCode === row.amount.currencyCode)
    ) {
      const { payment } = await this.writeOperationTransaction(operation, {
        ...row,
        state: completed ? 'Success' : 'Failure',
      });
      return { payment, completed };
    }

    // commercetools transaction amounts are immutable, so settle the provisional row and add the actual charge together.
    const confirmed: OperationTransaction = {
      type: 'Charge',
      interactionId: `${operation.moneiPayment.id}:capture:${randomUUID()}`,
      amount: completed,
      state: 'Success',
    };
    const { payment } = await writeTransactions(
      operation.payment.id,
      (current) => {
        if (
          !current.transactions.some(
            ({ interactionId, state }) => interactionId === row.interactionId && state === 'Initial',
          )
        ) {
          return [];
        }
        return [
          ...operationTransactionActions(current, { ...row, state: 'Failure' }),
          ...operationTransactionActions(current, confirmed),
        ];
      },
      operation.assertLease,
    );
    return { payment, completed };
  }

  private async reconcileCapture(
    operation: PaymentOperation,
  ): Promise<{ payment: Payment; completed?: AmountSchemaDTO }> {
    const { payment, moneiPayment } = operation;
    const { id, status } = moneiPayment;
    if (!isCaptured(status) && status !== 'AUTHORIZED') return { payment };
    const row = payment.transactions.find(
      ({ type, state, interactionId }) =>
        type === 'Charge' && state === 'Initial' && interactionId?.startsWith(`${id}:capture:`),
    );
    if (!row?.interactionId) return { payment };

    return this.settleCapture(
      operation,
      {
        type: 'Charge',
        interactionId: row.interactionId,
        amount: row.amount,
      },
      moneiPayment,
    );
  }

  private async cancelAuthorization(operation: PaymentOperation): Promise<PaymentProviderModificationResponse> {
    const {
      payment,
      moneiPayment: { id, status },
      options,
    } = operation;
    const previous = payment.transactions.find((row) => row.type === 'CancelAuthorization' && row.interactionId === id);
    if (status === 'CANCELED' && previous?.state === 'Initial') {
      await this.writeOperationTransaction(operation, {
        type: 'CancelAuthorization',
        amount: previous.amount,
        interactionId: id,
        state: 'Success',
      });
    }
    if (status !== 'AUTHORIZED' || previous?.state === 'Success') {
      return operationResult(id, false, 'The payment must be authorized to cancel.');
    }

    const authorization = payment.transactions.find((row) => row.type === 'Authorization' && row.state === 'Success');
    const { centAmount, currencyCode } = authorization?.amount ?? payment.amountPlanned;
    const row = { type: 'CancelAuthorization', amount: { centAmount, currencyCode }, interactionId: id } as const;
    await this.startOperationTransaction(operation, payment, row);
    const result = await this.callMoneiOperation(operation, () => this.moneiClient.payments.cancel(id, {}, options));
    const success = result.payment?.status === 'CANCELED';
    await this.writeOperationTransaction(operation, { ...row, state: success ? 'Success' : 'Failure' });
    return operationResult(id, success);
  }

  private async applyPendingReversal({ payment, assertLease }: PaymentOperation, moneiPayment: MoneiPayment) {
    const applied = await applyMoneiPaymentToCtPayment(moneiPayment, payment.id, assertLease);
    return operationResult(moneiPayment.id, !applied.mismatch);
  }

  private async refund(
    operation: PaymentOperation,
    requestedAmount?: AmountSchemaDTO,
  ): Promise<PaymentProviderModificationResponse> {
    const {
      moneiPayment: { id, refundedAmount = 0 },
      options,
    } = operation;
    const { payment } = operation;
    const previous = payment.transactions.find(
      ({ type, state, interactionId }) =>
        type === 'Refund' && state === 'Initial' && interactionId?.startsWith(`${id}:refund:`),
    );
    if (previous?.interactionId) {
      const baseline = Number(previous.interactionId.split(':').at(-1));
      if (!(refundedAmount >= baseline + previous.amount.centAmount)) {
        throw operationInProgress('A previous refund is unresolved. Check its status before trying again.');
      }
      await this.writeOperationTransaction(operation, {
        type: 'Refund',
        amount: previous.amount,
        interactionId: previous.interactionId,
        state: 'Success',
      });
      return operationResult(
        id,
        false,
        `A previous refund of ${previous.amount.centAmount} completed. Send a new refund only if one is still wanted.`,
      );
    }

    const remaining = successfulAmount(payment, 'Charge') - successfulAmount(payment, 'Refund');
    const { currencyCode } = payment.amountPlanned;
    const amount = requestedAmount ?? { centAmount: remaining, currencyCode };
    if (!validOperationAmount(amount, currencyCode, remaining)) {
      return operationResult(
        id,
        false,
        'The refund amount must be positive and within the unrefunded captured amount.',
      );
    }

    const expected = refundedAmount + amount.centAmount;
    const row = { type: 'Refund', interactionId: `${id}:refund:${randomUUID()}:${refundedAmount}`, amount } as const;
    await this.startOperationTransaction(operation, payment, row);
    const result = await this.callMoneiOperation(operation, () =>
      this.moneiClient.payments.refund(id, { amount: amount.centAmount }, options),
    );
    const success = (result.payment?.refundedAmount ?? 0) >= expected;
    if (!success && result.refetched) {
      log.error('MONEI refund may have been applied', { ctPaymentId: payment.id, moneiPaymentId: id });
      throw new Errorx({
        httpErrorStatus: 503,
        code: 'status_unknown',
        message: 'The refund result is unknown. Check its status before trying again.',
      });
    }
    await this.writeOperationTransaction(operation, { ...row, state: success ? 'Success' : 'Failure' });
    return operationResult(id, success);
  }
}
