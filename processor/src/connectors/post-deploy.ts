import { paymentSDK } from '../payment-sdk';

async function postDeploy() {
  await paymentSDK.ctCustomTypeService.createOrUpdatePredefinedPaymentMethodTypes();
}

async function run() {
  try {
    await postDeploy();
  } catch {
    process.stderr.write('Post-deploy failed to set up the commercetools PaymentMethod custom types.\n');
    process.exitCode = 1;
  }
}
run();
