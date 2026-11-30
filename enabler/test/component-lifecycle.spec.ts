// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import { CardBuilder } from "../src/components/payment-methods/card/card";
import type { BaseOptions } from "../src/payment-enabler/payment-enabler-monei";

describe("component lifecycle", () => {
  // Bug: a second mount() overwrote the first MONEI component, so destroy() never released it.
  test("a second mount releases the first, and destroy releases the last", async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const created: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const monei = {
      CardInput: vi.fn(() => {
        const component = { render: vi.fn(), destroy: vi.fn(), submit: vi.fn() };
        created.push(component);
        return component;
      }),
    };
    const card = new CardBuilder({ monei } as unknown as BaseOptions).build({});

    await card.mount("#target");
    await card.mount("#target");

    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("#monei-card-input")).toHaveLength(1);

    await card.destroy();

    expect(created[1].destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("#monei-card-input")).toHaveLength(0);
  });
});
