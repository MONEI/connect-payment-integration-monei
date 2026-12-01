import type { StoredComponent, StoredComponentBuilder, StoredComponentOptions } from "../../../payment-enabler/payment-enabler";
import type { BaseOptions } from "../../../payment-enabler/payment-enabler-monei";
import buttonStyles from "../../../style/button.module.scss";
import { BaseComponent } from "../../base";

export class StoredCardBuilder implements StoredComponentBuilder {
  readonly componentHasSubmit = true;

  constructor(private readonly baseOptions: BaseOptions) {}

  build(options: StoredComponentOptions): StoredComponent {
    return new StoredCard(this.baseOptions, options);
  }
}

class StoredCard extends BaseComponent implements StoredComponent {
  private removed = false;

  constructor(base: BaseOptions, private readonly storedOptions: StoredComponentOptions) {
    super("card", base, { showPayButton: storedOptions.showPayButton });
  }

  async isAvailable(): Promise<boolean> {
    return !this.removed && !!this.base.config.storedPaymentMethodsConfig?.isEnabled;
  }

  async mount(target: string | HTMLElement): Promise<void> {
    const button = this.showPayButton
      ? `<button type="button" data-monei-pay class="${buttonStyles.button} ${buttonStyles.fullWidth}">Pay with saved card</button>`
      : "";
    const wrapper = await this.mountWrapper(target, button);
    wrapper.querySelector("[data-monei-pay]")?.addEventListener("click", () => void this.submit());
  }

  async submit(): Promise<void> {
    if (!await this.isAvailable()) return;
    await this.runPayment(async () => {
      await this.storedOptions.onPayButtonClick?.();
      return { method: "card", storedPaymentMethodId: this.storedOptions.id };
    });
  }

  async remove(): Promise<void> {
    await this.base.processor.deleteStoredPaymentMethod(this.storedOptions.id);
    this.removed = true;
    await this.destroy();
  }
}
