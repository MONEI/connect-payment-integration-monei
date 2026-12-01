import type { ComponentOptions, PaymentComponent, PaymentComponentBuilder } from "../../../payment-enabler/payment-enabler";
import type { BaseOptions } from "../../../payment-enabler/payment-enabler-monei";
import type { MoneiCardInput } from "../../../monei/types";
import { BaseComponent } from "../../base";
import buttonStyles from "../../../style/button.module.scss";
import styles from "../../../style/style.module.scss";

const CARDHOLDER_REQUIRED = "Enter the cardholder name.";

export class CardBuilder implements PaymentComponentBuilder {
  public componentHasSubmit = true;
  constructor(private baseOptions: BaseOptions) {}
  build(config: ComponentOptions): PaymentComponent {
    return new Card(this.baseOptions, config);
  }
}

export class Card extends BaseComponent {
  declare protected component?: MoneiCardInput;
  private complete = false;
  private lastError?: string;

  constructor(baseOptions: BaseOptions, componentOptions: ComponentOptions) {
    super("card", baseOptions, componentOptions);
  }

  async mount(target: string | HTMLElement): Promise<void> {
    const { monei } = this.base;
    const accountOptions = this.accountOptions();
    if (!monei || !accountOptions) return;

    this.complete = false;
    this.lastError = undefined;
    const wrapper = await this.mountWrapper(
      target,
      `<label class="${styles.cardholder}">Name on card
           <input name="cardholderName" autocomplete="cc-name" required>
         </label>
         <div id="monei-card-input"></div>
         ${this.showPayButton ? `<button type="button" data-monei-pay class="${buttonStyles.button} ${buttonStyles.fullWidth}">Pay</button>` : ""}`,
    );
    if (this.wrapper !== wrapper) return;

    this.component = monei.CardInput({
      ...accountOptions,
      onChange: (event) => {
        if (this.wrapper !== wrapper) return;
        this.complete = (event.complete ?? !!event.cardType) && !event.error;
        this.lastError = event.error;
        this.showError(event.isTouched ? event.error ?? "" : "");
      },
      onError: (error) => {
        if (this.wrapper === wrapper) this.reportError(error);
      },
    });
    await this.component.render(wrapper.querySelector<HTMLElement>("#monei-card-input")!);

    wrapper.querySelector("[data-monei-pay]")?.addEventListener("click", () => void this.submit());
  }

  async isValid(): Promise<boolean> {
    return !!this.cardholderName && this.complete;
  }

  async showValidation(): Promise<void> {
    if (!this.cardholderName) this.showError(CARDHOLDER_REQUIRED);
    else if (!this.complete) this.showError(this.lastError ?? "Please complete your card details.");
  }

  async submit(options?: { storePaymentDetails?: boolean }): Promise<void> {
    const component = this.component;
    if (!component) return;

    await this.runPayment(async () => {
      const { storePaymentDetails } = options ?? await this.beforeSubmit();
      if (this.component !== component) return;
      const cardholderName = this.cardholderName;
      if (!cardholderName) {
        this.showError(CARDHOLDER_REQUIRED);
        return;
      }

      const result = await component.submit();
      if (!result.token) {
        this.showError(result.error ?? "Invalid card details.");
        return;
      }

      return {
        method: "card",
        paymentToken: result.token,
        cardholderName,
        ...(this.shouldStoreCard(storePaymentDetails) && { storePaymentMethod: true }),
      };
    });
  }

  private get cardholderName(): string | undefined {
    return this.wrapper?.querySelector<HTMLInputElement>('input[name="cardholderName"]')?.value.trim();
  }
}
