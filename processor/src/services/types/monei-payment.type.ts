import {
  CommercetoolsCartService,
  CommercetoolsPaymentMethodService,
  CommercetoolsPaymentService,
  CommercetoolsRecurringPaymentJobService,
} from '@commercetools/connect-payments-sdk';
import { Monei, Payment } from '@monei-js/node-sdk';
import { PaymentRequestSchemaDTO } from '../../dtos/monei-payment.dto';

// Preserve the existing apply path for callbacks that include this field.
export type MoneiPayment = Payment & { transactionType?: 'SALE' | 'AUTH' };

export type MoneiPaymentServiceOptions = {
  ctCartService: CommercetoolsCartService;
  ctPaymentService: CommercetoolsPaymentService;
  ctPaymentMethodService: CommercetoolsPaymentMethodService;
  ctRecurringPaymentJobService: CommercetoolsRecurringPaymentJobService;
  moneiClient?: Monei;
};

export type CreatePaymentRequest = {
  data: PaymentRequestSchemaDTO;
};
