import { createHash } from 'node:crypto';
import type {
  GoogleCloudPubSubDestination,
  MessageSubscription,
} from '@commercetools/platform-sdk';
import { createCommercetoolsClient, statusCode } from './clients';
import { loadConfig } from './config';

async function configureSubscription(action: string) {
  const { CONNECT_SUBSCRIPTION_DESTINATION, CONNECT_GCP_PROJECT_ID, CONNECT_GCP_TOPIC_NAME } =
    process.env;
  if (
    CONNECT_SUBSCRIPTION_DESTINATION &&
    CONNECT_SUBSCRIPTION_DESTINATION !== 'GoogleCloudPubSub'
  ) {
    throw new Error('The MONEI events app requires a Google Cloud Pub/Sub destination.');
  }
  if (!CONNECT_GCP_PROJECT_ID || !CONNECT_GCP_TOPIC_NAME) {
    throw new Error('CONNECT_GCP_PROJECT_ID and CONNECT_GCP_TOPIC_NAME are required.');
  }
  const destination: GoogleCloudPubSubDestination = {
    type: 'GoogleCloudPubSub',
    projectId: CONNECT_GCP_PROJECT_ID,
    topic: CONNECT_GCP_TOPIC_NAME,
  };
  const topicHash = createHash('sha256')
    .update(JSON.stringify(destination))
    .digest('hex')
    .slice(0, 32);
  const key = `monei-customer-deleted-${topicHash}`;
  const messages: MessageSubscription[] = [
    { resourceTypeId: 'customer', types: ['CustomerDeleted'] },
  ];
  const subscriptions = createCommercetoolsClient(loadConfig(process.env)).subscriptions();
  const resource = subscriptions.withKey({ key });
  try {
    const {
      body: { version },
    } = await resource.get().execute();
    if (action === 'remove') {
      await resource.delete({ queryArgs: { version } }).execute();
    } else {
      await resource
        .post({ body: { version, actions: [{ action: 'setMessages', messages }] } })
        .execute();
    }
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
    if (action === 'create')
      await subscriptions.post({ body: { key, destination, messages } }).execute();
  }
}

const action = process.argv[2];
void configureSubscription(action).catch((error: unknown) => {
  const status = statusCode(error);
  process.stderr.write(
    `Could not ${action} the MONEI CustomerDeleted Subscription${status ? ` (HTTP ${status})` : ''}.\n`,
  );
  process.exitCode = 1;
});
