/**
 * Typed client for the processor's enabler-facing routes. Every call carries the Checkout session id;
 * the processor derives cart, amount and customer from it, so nothing here is trusted server-side.
 */

import type { MoneiMethod, TransactionType } from "./types";
import type { StoredPaymentMethod } from "../payment-enabler/payment-enabler";

export type ProcessorConfig = {
  accountId: string;
  sessionId: string;
  amount: number;
  currency: string;
  methods: { method: MoneiMethod; mode: "onsite" | "hosted"; transactionType: TransactionType }[];
  storedPaymentMethodsConfig?: { isEnabled: boolean };
};

export type CreatePaymentRequest = {
  method: MoneiMethod;
  storePaymentMethod?: boolean;
  storedPaymentMethodId?: string;
};

export type CreatePaymentResponse = {
  paymentReference: string;
  moneiPaymentId: string;
  expireAt?: number;
  redirectUrl?: string;
};

export type PaymentStatusResponse = {
  status: string;
  outcome: "success" | "processing" | "failure";
};

export class ProcessorError extends Error {
  readonly code?: string;
  readonly paymentReference?: string;

  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message?: string,
  ) {
    super(message ?? `Processor request failed with ${status}`);
    this.name = "ProcessorError";
    if (body && typeof body === "object") {
      if ("code" in body && typeof body.code === "string") this.code = body.code;
      if ("paymentReference" in body && typeof body.paymentReference === "string") {
        this.paymentReference = body.paymentReference;
      }
    }
  }
}

export class ProcessorClient {
  constructor(
    private readonly processorUrl: string,
    private readonly sessionId: string,
    private readonly fetchFn: typeof fetch = (...args) => fetch(...args),
  ) {}

  getConfig(): Promise<ProcessorConfig> {
    return this.request<ProcessorConfig>("GET", "/operations/config");
  }

  createPayment({ method, storePaymentMethod, storedPaymentMethodId }: CreatePaymentRequest): Promise<CreatePaymentResponse> {
    return this.request<CreatePaymentResponse>("POST", "/payments", { method, storePaymentMethod, storedPaymentMethodId });
  }

  getPaymentStatus(paymentReference: string, signal?: AbortSignal): Promise<PaymentStatusResponse> {
    return this.request<PaymentStatusResponse>("POST", `/payments/${encodeURIComponent(paymentReference)}/sync`, undefined, signal);
  }

  getStoredPaymentMethods(): Promise<{ storedPaymentMethods: StoredPaymentMethod[] }> {
    return this.request("GET", "/stored-payment-methods");
  }

  deleteStoredPaymentMethod(id: string): Promise<void> {
    return this.request("DELETE", `/stored-payment-methods/${encodeURIComponent(id)}`);
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchFn(`${this.processorUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        "X-Session-Id": this.sessionId,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      const message = parsed && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string"
        ? parsed.message
        : undefined;
      throw new ProcessorError(res.status, parsed, message);
    }
    return parsed as T;
  }
}
