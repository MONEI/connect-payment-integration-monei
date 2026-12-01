import type { MoneiMethod } from "../monei/types";
import type { ComponentOptions, PaymentComponentBuilder } from "../payment-enabler/payment-enabler";
import type { BaseOptions } from "../payment-enabler/payment-enabler-monei";
import buttonStyles from "../style/button.module.scss";
import { BaseComponent } from "./base";

const methodLabels: Record<MoneiMethod, string> = {
  card: "card",
  bizum: "Bizum",
  paypal: "PayPal",
  applePay: "Apple Pay",
  googlePay: "Google Pay",
  mbway: "MB WAY",
  multibanco: "Multibanco",
};

export class HostedPaymentBuilder implements PaymentComponentBuilder {
  readonly componentHasSubmit = true;

  constructor(private readonly method: MoneiMethod, private readonly baseOptions: BaseOptions) {}

  build(options: ComponentOptions): HostedPayment {
    return new HostedPayment(this.method, this.baseOptions, options);
  }
}

export class HostedPayment extends BaseComponent {
  async isAvailable(): Promise<boolean> {
    return this.base.config.methods.some(({ method, mode }) => method === this.method && mode === "hosted");
  }

  async mount(target: string | HTMLElement): Promise<void> {
    const button = this.showPayButton
      ? `<button type="button" data-monei-pay class="${buttonStyles.button} ${buttonStyles.fullWidth}">Pay with ${methodLabels[this.method]}</button>`
      : "";
    const wrapper = await this.mountWrapper(target, button);
    wrapper.querySelector("[data-monei-pay]")?.addEventListener("click", () => void this.submit());
  }

  async submit(options?: { storePaymentDetails?: boolean }): Promise<void> {
    await this.runPayment(async () => {
      const { storePaymentDetails } = options ?? await this.beforeSubmit();
      return { method: this.method, ...(this.shouldStoreCard(storePaymentDetails) && { storePaymentMethod: true }) };
    });
  }
}
