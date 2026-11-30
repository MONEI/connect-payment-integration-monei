import { describe, expect, test, vi } from "vitest";
import { ProcessorClient, ProcessorError } from "../src/monei/processor-client";

const mockFetch = (status: number, body: unknown) =>
  vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe("ProcessorClient", () => {
  test("sends the Checkout session id to the config endpoint and parses JSON", async () => {
    const fetchFn = mockFetch(200, { clientKey: "acc_1", environment: "test" });
    const client = new ProcessorClient("https://processor.example.com/", "sess_1", fetchFn);
    await expect(client.getConfig()).resolves.toEqual({ clientKey: "acc_1", environment: "test" });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://processor.example.com/operations/config");
    expect((init?.headers as Record<string, string>)["X-Session-Id"]).toBe("sess_1");
  });

  test("posts the payment request body as JSON", async () => {
    const fetchFn = mockFetch(200, { paymentReference: "ct1", moneiPaymentId: "mp1", status: "PENDING", redirectUrl: "https://r" });
    const client = new ProcessorClient("https://p", "s", fetchFn);
    const res = await client.createPayment({ paymentMethod: { type: "bizum" }, returnUrl: "https://shop/return" });
    expect(res.redirectUrl).toBe("https://r");
    const [, init] = fetchFn.mock.calls[0];
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ paymentMethod: { type: "bizum" }, returnUrl: "https://shop/return" });
  });

  test("throws a ProcessorError with the server message on non-2xx", async () => {
    const client = new ProcessorClient("https://p", "s", mockFetch(400, { message: "paymentMethod.type invalid" }));
    const request = client.createPayment({ paymentMethod: { type: "card" } });
    await expect(request).rejects.toThrow(ProcessorError);
    await expect(request).rejects.toMatchObject({ status: 400, message: "paymentMethod.type invalid" });
  });
});
