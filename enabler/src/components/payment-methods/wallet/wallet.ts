import type { ComponentOptions, PaymentComponent, PaymentComponentBuilder } from "../../../payment-enabler/payment-enabler";
import type { BaseOptions } from "../../../payment-enabler/payment-enabler-monei";
import { MoneiButton } from "../../button";

abstract class WalletBuilder implements PaymentComponentBuilder {
  public componentHasSubmit = false;
  protected abstract readonly method: "applePay" | "googlePay";
  constructor(private baseOptions: BaseOptions) {}
  build(config: ComponentOptions): PaymentComponent {
    return new MoneiButton(this.method, this.baseOptions, config);
  }
}

export class ApplePayBuilder extends WalletBuilder {
  protected readonly method = "applePay";
}

export class GooglePayBuilder extends WalletBuilder {
  protected readonly method = "googlePay";
}
