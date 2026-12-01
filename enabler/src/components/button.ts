import type { ComponentOptions } from "../payment-enabler/payment-enabler";
import type { BaseOptions } from "../payment-enabler/payment-enabler-monei";
import type { MoneiSubmitResult, WalletMethod } from "../monei/types";
import { BaseComponent } from "./base";

const BUTTON_COMPONENTS = {
  bizum: "Bizum",
  paypal: "PayPal",
  applePay: "PaymentRequest",
  googlePay: "PaymentRequest",
} as const;

export class MoneiButton extends BaseComponent {
  constructor(
    private readonly buttonMethod: keyof typeof BUTTON_COMPONENTS,
    baseOptions: BaseOptions,
    componentOptions: ComponentOptions,
  ) {
    super(buttonMethod, baseOptions, componentOptions);
  }

  protected accountOptions() {
    const country = this.base.countryCode?.toUpperCase();
    if (this.method === "bizum" && country && country !== "ES" && country !== "AD") return;
    return super.accountOptions();
  }

  async mount(container: string | HTMLElement): Promise<void> {
    const { monei } = this.base;
    const accountOptions = this.accountOptions();
    if (!monei || !accountOptions) return;
    const sdkComponent = BUTTON_COMPONENTS[this.buttonMethod];
    const isWallet = sdkComponent === "PaymentRequest";
    const wrapper = await this.mountWrapper(container, `<div data-monei-button ${isWallet ? "hidden" : ""}></div>`);
    if (this.wrapper !== wrapper) return;
    const target = wrapper.querySelector<HTMLElement>("[data-monei-button]")!;

    this.component = monei[sdkComponent]({
      ...accountOptions,
      onBeforeOpen: () => !this.base.activePayment,
      onLoad: (available) => {
        target.hidden = !available;
      },
      onSubmit: async (result) => {
        if (this.wrapper === wrapper) await this.handleToken(result, isWallet);
      },
      onError: (error) => {
        if (this.wrapper === wrapper) this.reportError(error);
      },
    });

    await this.component.render(target);
  }

  async submit(): Promise<void> {
    // MONEI.js owns the button and calls onSubmit with the token.
  }

  private async handleToken({ token, paymentMethod, error }: MoneiSubmitResult, isWallet: boolean): Promise<void> {
    await this.runPayment(async () => {
      if (!token) {
        this.showError(error ?? "The payment method did not return a token. Try again.");
        return;
      }

      const method = isWallet ? this.availableWallet(paymentMethod) : this.buttonMethod;
      if (!method) {
        this.showError("This wallet is unavailable. Try another payment method.");
        return;
      }

      await this.beforeSubmit();
      return { method, paymentToken: token };
    });
  }

  private availableWallet(method?: string): WalletMethod | undefined {
    if ((method === "applePay" || method === "googlePay") &&
      this.base.config.methods.some((entry) => entry.method === method && entry.mode === "onsite")) {
      return method;
    }
  }
}
