import { PaymentMethodType } from '../dtos/monei-payment.dto';
import { getConfig } from './config';

export type StoredPaymentMethodsConfig = {
  enabled: boolean; // indicates if tokenization feature is enabled
  config: {
    paymentInterface: string; // paymentInterface to set
    interfaceAccount: string;
    allowedPaymentMethods: PaymentMethodType[];
  };
};

export const getStoredPaymentMethodsConfig = (): StoredPaymentMethodsConfig => {
  const config = getConfig();
  return {
    enabled: config.storedPaymentMethodsEnabled,
    config: {
      paymentInterface: config.storedPaymentMethodsPaymentInterface,
      interfaceAccount: `${config.moneiAccountId}:${config.moneiMode}`,
      allowedPaymentMethods: [PaymentMethodType.CARD],
    },
  };
};
