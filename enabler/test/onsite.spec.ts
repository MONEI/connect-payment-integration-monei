// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import { ProcessorClient } from "../src/monei/processor-client";
import type { ProcessorConfig } from "../src/monei/processor-client";
import type { MoneiSdk } from "../src/monei/types";
import { MoneiPaymentEnabler } from "../src/payment-enabler/payment-enabler-monei";

const config: ProcessorConfig = {
  accountId: "account",
  sessionId: "monei-session",
  amount: 123,
  currency: "EUR",
  methods: [
    { method: "card", mode: "onsite", transactionType: "SALE" },
    { method: "paypal", mode: "onsite", transactionType: "AUTH" },
  ],
};

const pending = { status: "PENDING", outcome: "processing" };
const succeeded = { status: "SUCCEEDED", outcome: "success" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const created = (expireAt?: number) => json({ paymentReference: "payment-1", moneiPaymentId: "monei-payment-1", expireAt });

async function mount(method: "card" | "paypal" = "card") {
  document.body.innerHTML = '<div id="target"></div>';
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(json(config));
  const processor = new ProcessorClient("https://processor.example", "checkout-session", fetchFn);
  const tokenize = vi.fn().mockResolvedValue({ token: "one-time-token" });
  const button = () => ({ render: vi.fn() });
  const monei = {
    CardInput: vi.fn<MoneiSdk["CardInput"]>(() => ({ ...button(), submit: tokenize })),
    Bizum: vi.fn<MoneiSdk["Bizum"]>(button),
    PayPal: vi.fn<MoneiSdk["PayPal"]>(button),
    PaymentRequest: vi.fn<MoneiSdk["PaymentRequest"]>(button),
    confirmPayment: vi.fn<MoneiSdk["confirmPayment"]>().mockResolvedValue(undefined),
  };
  const onComplete = vi.fn();
  const onError = vi.fn();
  const enabler = new MoneiPaymentEnabler(
    { processorUrl: "https://processor.example", sessionId: "checkout-session", onComplete, onError },
    { processor, loadMonei: async () => monei },
  );
  const component = (await enabler.createComponentBuilder(method)).build({ showPayButton: true });
  await component.mount("#target");
  if (method === "card") {
    document.querySelector<HTMLInputElement>('input[name="cardholderName"]')!.value = " Test Buyer ";
  }

  return { component, monei, tokenize, fetchFn, onComplete, onError, processor };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("onsite payment", () => {
  test.each([
    "Invalid payment method",
    "Expired payment method",
    "Cardholder's name is mandatory",
    "Card numbers are not allowed in paymentMethod.card.cardholderName",
  ])("lets the buyer retry after '%s' without syncing the unconfirmed payment", async (message) => {
    const { component, monei, tokenize, fetchFn, onComplete, processor } = await mount();
    const sync = vi.spyOn(processor, "getPaymentStatus");
    fetchFn.mockResolvedValueOnce(created()).mockResolvedValueOnce(created()).mockResolvedValueOnce(json(succeeded));
    monei.confirmPayment.mockRejectedValueOnce(new Error(message));

    await component.submit({});

    expect(sync).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(document.querySelector<HTMLButtonElement>("[data-monei-pay]")?.disabled).toBe(false);
    await component.submit({});
    expect(tokenize).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: true, paymentReference: "payment-1" });
  });

  test("recovers a successful payment when confirm loses its response", async () => {
    const { component, monei, tokenize, fetchFn, onComplete, processor } = await mount();
    const create = vi.spyOn(processor, "createPayment");
    const sync = vi.spyOn(processor, "getPaymentStatus");
    fetchFn.mockResolvedValueOnce(created()).mockResolvedValueOnce(json(succeeded));
    monei.confirmPayment.mockRejectedValueOnce(new Error("Connection interrupted"));

    await component.submit({});

    expect(tokenize).toHaveBeenCalledBefore(create);
    expect(create).toHaveBeenCalledExactlyOnceWith({ method: "card" });
    expect(create).toHaveBeenCalledBefore(monei.confirmPayment);
    expect(monei.confirmPayment).toHaveBeenCalledExactlyOnceWith({
      paymentId: "monei-payment-1",
      paymentToken: "one-time-token",
      paymentMethod: { card: { cardholderName: "Test Buyer" } },
    });
    expect(monei.confirmPayment).toHaveBeenCalledBefore(sync);
    expect(sync).toHaveBeenCalledExactlyOnceWith("payment-1");
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: true, paymentReference: "payment-1" });
  });

  test("reports the paid reference when already_paid has an unfamiliar message", async () => {
    const { component, fetchFn, monei, onComplete } = await mount();
    fetchFn.mockResolvedValueOnce(json({ code: "already_paid", message: "Other wording", paymentReference: "paid-ct" }, 409));

    await component.submit({});

    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: true, paymentReference: "paid-ct" });
    expect(monei.confirmPayment).not.toHaveBeenCalled();
  });

  test("does not complete cart_changed as success even when its 409 message says already paid", async () => {
    const { component, fetchFn, monei, onComplete, onError } = await mount();
    fetchFn.mockResolvedValueOnce(json({ code: "cart_changed", message: "This cart has already been paid." }, 409));

    await component.submit({});

    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "cart_changed" }), undefined);
    expect(monei.confirmPayment).not.toHaveBeenCalled();
  });

  test("shows processing, waits five seconds between syncs and stops at the first final result", async () => {
    vi.useFakeTimers();
    const { component, fetchFn, onComplete, processor } = await mount();
    const sync = vi.spyOn(processor, "getPaymentStatus");
    fetchFn
      .mockResolvedValueOnce(created(Math.floor(Date.now() / 1000) + 60))
      .mockResolvedValueOnce(json(pending))
      .mockResolvedValueOnce(json(succeeded));
    const submit = component.submit({});

    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Payment in progress");
    expect(onComplete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await submit;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(document.querySelector('[role="status"]')?.textContent).toBe("");
    expect(sync).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: true, paymentReference: "payment-1" });
  });

  test("uses the Unix-second expireAt and stops polling a payment that remains pending", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { component, fetchFn, onComplete, processor } = await mount();
    const sync = vi.spyOn(processor, "getPaymentStatus");
    fetchFn
      .mockResolvedValueOnce(created(Date.now() / 1000 + 7))
      .mockResolvedValueOnce(json(pending))
      .mockResolvedValueOnce(json(pending))
      .mockResolvedValueOnce(json(pending));
    const submit = component.submit({});

    await vi.advanceTimersByTimeAsync(6_999);
    expect(onComplete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await submit;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sync).toHaveBeenCalledTimes(3);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: false, paymentReference: "payment-1" });
  });

  test("syncs again at expireAt to discover a payment that succeeded during the final wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { component, fetchFn, onComplete, processor } = await mount();
    const sync = vi.spyOn(processor, "getPaymentStatus");
    fetchFn
      .mockResolvedValueOnce(created(Date.now() / 1000 + 7))
      .mockResolvedValueOnce(json(pending))
      .mockResolvedValueOnce(json(pending))
      .mockResolvedValueOnce(json(succeeded));
    const submit = component.submit({});

    await vi.advanceTimersByTimeAsync(6_999);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(onComplete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await submit;

    expect(sync).toHaveBeenCalledTimes(3);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ isSuccess: true, paymentReference: "payment-1" });
  });

  test("uses the processor's AUTH intent before PayPal tokenizes so it does not default to SALE", async () => {
    const { monei, fetchFn } = await mount("paypal");

    const [[options]] = monei.PayPal.mock.calls;
    expect(options).toMatchObject({
      accountId: "account",
      sessionId: "monei-session",
      amount: 123,
      currency: "EUR",
      transactionType: "AUTH",
    });

    fetchFn.mockResolvedValueOnce(created()).mockResolvedValueOnce(json(succeeded));
    await options.onSubmit({ token: "paypal-token" });
    expect(monei.confirmPayment).toHaveBeenCalledExactlyOnceWith({
      paymentId: "monei-payment-1",
      paymentToken: "paypal-token",
    });
  });
});
