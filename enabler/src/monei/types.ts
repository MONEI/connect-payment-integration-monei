/** Minimal typings for the parts of MONEI.js v3 the enabler uses. https://docs.monei.com/monei-js/reference */

export type WalletMethod = "applePay" | "googlePay";
export type MoneiMethod = "card" | "bizum" | "paypal" | WalletMethod | "mbway" | "multibanco";
export type TransactionType = "SALE" | "AUTH";

export type MoneiSubmitResult = {
  token?: string;
  error?: string;
  paymentMethod?: string;
};

export interface MoneiComponent {
  render(container: string | HTMLElement): void | Promise<void>;
  updateProps?(props: Record<string, unknown>): Promise<void>;
  destroy?(): void | Promise<void>;
}

export interface MoneiCardInput extends MoneiComponent {
  submit(options?: { cardholderName?: string }): Promise<MoneiSubmitResult>;
}

export type MoneiAccountOptions = {
  accountId: string;
  sessionId: string;
  amount: number;
  currency: string;
  transactionType: TransactionType;
  language?: string;
};

export type MoneiCardInputOptions = MoneiAccountOptions & {
  style?: Record<string, unknown>;
  onChange?: (event: { isTouched?: boolean; error?: string; complete?: boolean; cardType?: string }) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onLoad?: () => void;
  onError?: (error: Error) => void;
};

export type MoneiButtonComponentOptions = MoneiAccountOptions & {
  style?: Record<string, unknown>;
  onSubmit: (result: MoneiSubmitResult) => void | Promise<void>;
  onError?: (error: Error) => void;
  onLoad?: (isSupported: boolean) => void;
  onBeforeOpen?: () => boolean;
};

export type MoneiConfirmOptions = {
  paymentId: string;
  paymentToken: string;
  paymentMethod?: { card: { cardholderName: string } };
};

export interface MoneiSdk {
  CardInput(options: MoneiCardInputOptions): MoneiCardInput;
  Bizum(options: MoneiButtonComponentOptions): MoneiComponent;
  PayPal(options: MoneiButtonComponentOptions): MoneiComponent;
  PaymentRequest(options: MoneiButtonComponentOptions): MoneiComponent;
  confirmPayment(options: MoneiConfirmOptions): Promise<unknown>;
}

declare global {
  interface Window {
    monei?: MoneiSdk;
  }
}
