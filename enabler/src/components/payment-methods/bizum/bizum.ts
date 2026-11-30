import type { ComponentOptions, PaymentComponent, PaymentComponentBuilder } from "../../../payment-enabler/payment-enabler";
import type { BaseOptions } from "../../../payment-enabler/payment-enabler-monei";
import { MoneiButton } from "../../button";

export class BizumBuilder implements PaymentComponentBuilder {
  public componentHasSubmit = false;
  constructor(private baseOptions: BaseOptions) {}
  build(config: ComponentOptions): PaymentComponent {
    return new MoneiButton("bizum", this.baseOptions, config);
  }
}
