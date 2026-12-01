import { Static, Type } from '@sinclair/typebox';

export enum PaymentMethodType {
  CARD = 'card',
  BIZUM = 'bizum',
  PAYPAL = 'paypal',
  APPLE_PAY = 'applePay',
  GOOGLE_PAY = 'googlePay',
  MBWAY = 'mbway',
  MULTIBANCO = 'multibanco',
}

export const PaymentRequestSchema = Type.Object({
  method: Type.String({ minLength: 1 }),
  storePaymentMethod: Type.Optional(Type.Boolean()),
  storedPaymentMethodId: Type.Optional(Type.String({ format: 'uuid' })),
});

export const PaymentResponseSchema = Type.Object({
  paymentReference: Type.String(),
  moneiPaymentId: Type.String(),
  expireAt: Type.Optional(Type.Integer()),
  redirectUrl: Type.Optional(Type.String()),
});

export const PaymentSyncResponseSchema = Type.Object({
  status: Type.String(),
  outcome: Type.Union([Type.Literal('success'), Type.Literal('processing'), Type.Literal('failure')]),
});

export const PaymentErrorSchema = Type.Object({
  code: Type.Union([
    Type.Literal('already_paid'),
    Type.Literal('cart_changed'),
    Type.Literal('in_progress'),
    Type.Literal('nothing_to_pay'),
    Type.Literal('status_unknown'),
    Type.Literal('refused'),
  ]),
  message: Type.String(),
  paymentReference: Type.Optional(Type.String()),
});

export type PaymentRequestSchemaDTO = Static<typeof PaymentRequestSchema>;
export type PaymentResponseSchemaDTO = Static<typeof PaymentResponseSchema>;
export type PaymentSyncResponseSchemaDTO = Static<typeof PaymentSyncResponseSchema>;
export type PaymentErrorSchemaDTO = Static<typeof PaymentErrorSchema>;
