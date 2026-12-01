import { describe, expect, test, vi } from "vitest";
import { MoneiPaymentEnabler } from "../src/payment-enabler/payment-enabler-monei";
import { ProcessorClient } from "../src/monei/processor-client";
import type { MoneiSdk } from "../src/monei/types";
import { DropinType } from "../src/payment-enabler/payment-enabler";

const fakeMonei = {} as MoneiSdk;
const processorWith = (over: Partial<ProcessorClient> = {}) =>
  ({
    getConfig: vi.fn(async () => ({
      accountId: "acc_1", sessionId: "monei_s", amount: 100, currency: "EUR",
      methods: [{ method: "card", mode: "onsite", transactionType: "SALE" }],
    })),
    getPaymentStatus: vi.fn(async () => ({ status: "SUCCEEDED", outcome: "success" })),
    ...over,
  }) as unknown as ProcessorClient;

const make = (processor = processorWith(), onComplete = vi.fn(), onError = vi.fn()) =>
  new MoneiPaymentEnabler(
    { processorUrl: "https://p", sessionId: "s", onComplete, onError },
    { processor, loadMonei: async () => fakeMonei },
  );

describe("MoneiPaymentEnabler", () => {
  test("reads the account id from the processor, never from the page", async () => {
    const enabler = make();
    const { baseOptions } = await enabler.setupData;
    expect(baseOptions.config.accountId).toBe("acc_1");
    expect(baseOptions.monei).toBe(fakeMonei);
  });

  test("exposes exactly the supported component builders", async () => {
    const enabler = make();
    for (const type of ["card", "bizum", "paypal", "applePay", "googlePay"]) {
      await expect(enabler.createComponentBuilder(type)).resolves.toBeDefined();
    }
    await expect(enabler.createComponentBuilder("sepaDirectDebit")).rejects.toThrow(/not supported/);
    await expect(enabler.createDropinBuilder(DropinType.embedded)).resolves.toBeDefined();
    await expect(enabler.createDropinBuilder(DropinType.hpp)).rejects.toThrow(/not supported/);
    await expect(enabler.createStoredPaymentMethodBuilder("card")).rejects.toThrow(/not supported/);
    await expect(enabler.isStoredPaymentMethodsEnabled()).resolves.toBe(false);
  });

  test("Checkout submits card fields and leaves Bizum, PayPal and wallets to their MONEI buttons", async () => {
    const enabler = make();
    expect((await enabler.createComponentBuilder("card")).componentHasSubmit).toBe(true);
    expect((await enabler.createComponentBuilder("bizum")).componentHasSubmit).toBe(false);
    expect((await enabler.createComponentBuilder("paypal")).componentHasSubmit).toBe(false);
    expect((await enabler.createComponentBuilder("applePay")).componentHasSubmit).toBe(false);
    expect((await enabler.createComponentBuilder("googlePay")).componentHasSubmit).toBe(false);
  });

  describe("redirect return", () => {
    test("reports success once the processor confirms the payment", async () => {
      const onComplete = vi.fn();
      const processor = processorWith();
      const { baseOptions } = await make(processor, onComplete).setupData;
      await MoneiPaymentEnabler.handleRedirectReturn(baseOptions, "https://shop/checkout?ctPaymentReference=ct1");
      expect(processor.getPaymentStatus).toHaveBeenCalledWith("ct1");
      expect(onComplete).toHaveBeenCalledWith({ isSuccess: true, paymentReference: "ct1" });
    });

    test("reports failure for FAILED/EXPIRED and stays quiet while PENDING", async () => {
      const onComplete = vi.fn();
      const processor = processorWith({
        getPaymentStatus: vi.fn(async () => ({ status: "EXPIRED", outcome: "failure" })),
      } as unknown as Partial<ProcessorClient>);
      const { baseOptions } = await make(processor, onComplete).setupData;
      await MoneiPaymentEnabler.handleRedirectReturn(baseOptions, "https://shop/x?ctPaymentReference=ct1");
      expect(onComplete).toHaveBeenCalledWith({ isSuccess: false, paymentReference: "ct1" });

      const pending = processorWith({
        getPaymentStatus: vi.fn(async () => ({ status: "PENDING", outcome: "processing" })),
      } as unknown as Partial<ProcessorClient>);
      const quiet = vi.fn();
      const { baseOptions: b2 } = await make(pending, quiet).setupData;
      await MoneiPaymentEnabler.handleRedirectReturn(b2, "https://shop/x?ctPaymentReference=ct1");
      expect(quiet).not.toHaveBeenCalled();
    });

    test("does nothing when the URL has no payment reference", async () => {
      const processor = processorWith();
      const { baseOptions } = await make(processor).setupData;
      await MoneiPaymentEnabler.handleRedirectReturn(baseOptions, "https://shop/checkout");
      expect(processor.getPaymentStatus).not.toHaveBeenCalled();
    });

    test("routes processor errors to onError with the reference", async () => {
      const onError = vi.fn();
      const processor = processorWith({ getPaymentStatus: vi.fn(async () => { throw new Error("down"); }) } as unknown as Partial<ProcessorClient>);
      const { baseOptions } = await make(processor, vi.fn(), onError).setupData;
      await MoneiPaymentEnabler.handleRedirectReturn(baseOptions, "https://shop/x?ctPaymentReference=ct1");
      expect(onError).toHaveBeenCalledWith(expect.any(Error), { paymentReference: "ct1" });
    });
  });
});
