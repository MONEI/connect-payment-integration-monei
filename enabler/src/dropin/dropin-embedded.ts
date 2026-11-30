import type { DropinComponent, DropinOptions, PaymentDropinBuilder } from "../payment-enabler/payment-enabler";
import type { BaseOptions } from "../payment-enabler/payment-enabler-monei";
import { Card } from "../components/payment-methods/card/card";
import { MoneiButton } from "../components/button";
import { HostedPayment } from "../components/hosted";
import styles from "../style/style.module.scss";

export class DropinEmbeddedBuilder implements PaymentDropinBuilder {
  public readonly dropinHasSubmit: boolean;

  constructor(private readonly baseOptions: BaseOptions) {
    this.dropinHasSubmit = baseOptions.config.methods.some(({ method }) => method === "card");
  }

  build(config: DropinOptions): DropinComponent {
    const dropin = new MoneiDropin(this.baseOptions, config);
    void config.onDropinReady?.();
    return dropin;
  }
}

export class MoneiDropin implements DropinComponent {
  private readonly card: Card | HostedPayment;
  private readonly components: (Card | MoneiButton | HostedPayment)[];
  private wrapper?: HTMLElement;

  constructor(baseOptions: BaseOptions, options: DropinOptions) {
    const componentOptions = {
      showPayButton: options.showPayButton,
      onPayButtonClick: async () => {
        await options.onPayButtonClick?.();
        return {};
      },
    };
    const { methods } = baseOptions.config;
    this.card = methods.some(({ method, mode }) => method === "card" && mode === "hosted")
      ? new HostedPayment("card", baseOptions, componentOptions)
      : new Card(baseOptions, componentOptions);
    const wallet = methods.find(({ method, mode }) =>
      (method === "applePay" || method === "googlePay") && mode === "onsite",
    );
    this.components = [
      this.card,
      new MoneiButton("bizum", baseOptions, componentOptions),
      new MoneiButton("paypal", baseOptions, componentOptions),
    ];
    // One PaymentRequest lets monei.js choose the wallet for this browser.
    if (wallet) {
      this.components.push(new MoneiButton(wallet.method === "applePay" ? "applePay" : "googlePay", baseOptions, componentOptions));
    }
    for (const { method, mode } of methods) {
      if (mode === "hosted" && method !== "card") {
        this.components.push(new HostedPayment(method, baseOptions, { ...componentOptions, showPayButton: true }));
      }
    }
  }

  async mount(selector: string): Promise<void> {
    const container = document.querySelector<HTMLElement>(selector);
    if (!container) throw new Error(`Mount target not found: ${selector}`);
    const release = this.destroy();
    const wrapper = document.createElement("div");
    wrapper.id = "monei-dropin";
    wrapper.className = styles.wrapper;
    this.wrapper = wrapper;
    container.prepend(wrapper);
    await release;

    await Promise.all(this.components.map(async (component) => {
      if (!await component.isAvailable() || this.wrapper !== wrapper) return;
      const slot = document.createElement("div");
      wrapper.appendChild(slot);
      await component.mount(slot);
    }));
  }

  async destroy(): Promise<void> {
    const wrapper = this.wrapper;
    if (!wrapper) return;
    this.wrapper = undefined;
    wrapper.remove();
    await Promise.all(this.components.map((component) => component.destroy()));
  }

  async submit(): Promise<void> {
    await this.card.submit();
  }
}
