import { Static, Type } from '@sinclair/typebox';

export const ConfigResponseSchema = Type.Object({
  accountId: Type.String(),
  sessionId: Type.String(),
  amount: Type.Number(),
  currency: Type.String(),
  methods: Type.Array(
    Type.Object({
      method: Type.String(),
      mode: Type.Union([Type.Literal('onsite'), Type.Literal('hosted')]),
      transactionType: Type.Union([Type.Literal('SALE'), Type.Literal('AUTH')]),
    }),
  ),
  storedPaymentMethodsConfig: Type.Object({ isEnabled: Type.Boolean() }),
});

export type ConfigResponseSchemaDTO = Static<typeof ConfigResponseSchema>;
