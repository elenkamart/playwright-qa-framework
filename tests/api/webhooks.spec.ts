import { test, expect, OAUTH_CLIENTS } from '../../fixtures/api';
import { getAccessToken, bearer } from './helpers/oauth';
import { startWebhookReceiver, type ReceivedWebhook } from './helpers/webhook-receiver';
import { verifyWebhookSignature, signWebhook } from './helpers/webhook-signature';

interface Subscription {
  id: string;
  url: string;
  events: string[];
  secret: string;
}

const newOrder = { item: 'Label printer ribbon', quantity: 3 };

// Webhooks are delivered asynchronously, so tests wait with expect.poll, never with a fixed sleep.
test.describe('Webhooks', () => {
  test('delivers a signed order.created event to the subscriber @smoke', async ({ authedApi, webhookReceiver }) => {
    const registration = await authedApi.post('/webhooks', { data: { url: webhookReceiver.url, events: ['order.created'] } });
    expect(registration.status()).toBe(201);
    const subscription: Subscription = await registration.json();
    expect(subscription.secret).toMatch(/^whsec_/);

    const created = await authedApi.post('/orders', { data: newOrder });
    expect(created.status()).toBe(201);
    const order = await created.json();

    await expect.poll(() => webhookReceiver.received.length, { message: 'webhook was not delivered' }).toBe(1);
    const [delivery] = webhookReceiver.received;

    // Headers
    expect(delivery.headers['content-type']).toContain('application/json');
    expect(delivery.headers['x-webhook-event']).toBe('order.created');
    expect(delivery.headers['x-webhook-attempt']).toBe('1');
    expect(delivery.headers['x-webhook-id']).toBe(delivery.body.id);

    // Payload: the event carries exactly the order the API returned.
    expect(delivery.body).toMatchObject({ type: 'order.created', data: order });

    // Signature: verified over the raw body, exactly as a real consumer must do it.
    expect(verify(delivery, subscription.secret)).toEqual({ valid: true });
  });

  test('retries a failed delivery with the same id until the receiver accepts it @regression', async ({
    authedApi,
    webhookReceiver,
  }) => {
    webhookReceiver.respondWith(500, 503); // first two attempts fail, third succeeds
    const subscription: Subscription = await (
      await authedApi.post('/webhooks', { data: { url: webhookReceiver.url, events: ['order.created'] } })
    ).json();

    await authedApi.post('/orders', { data: newOrder });

    await expect.poll(() => webhookReceiver.received.length).toBe(3);
    const attempts = webhookReceiver.received;

    expect(attempts.map((a) => a.headers['x-webhook-attempt'])).toEqual(['1', '2', '3']);
    // Same delivery id on every retry, so the consumer can deduplicate (idempotency).
    expect(new Set(attempts.map((a) => a.headers['x-webhook-id'])).size).toBe(1);
    for (const attempt of attempts) expect(verify(attempt, subscription.secret)).toEqual({ valid: true });
  });

  test('stops delivering after the subscription is deleted @regression', async ({ authedApi, webhookReceiver }) => {
    const removed: Subscription = await (
      await authedApi.post('/webhooks', { data: { url: webhookReceiver.url, events: ['order.created'] } })
    ).json();

    // A second, still active subscriber tells us when the event has been sent out.
    const stillActive = await startWebhookReceiver();
    try {
      await authedApi.post('/webhooks', { data: { url: stillActive.url, events: ['order.created'] } });

      expect((await authedApi.delete(`/webhooks/${removed.id}`)).status()).toBe(204);
      expect((await authedApi.delete(`/webhooks/${removed.id}`)).status()).toBe(404);

      await authedApi.post('/orders', { data: newOrder });

      await expect.poll(() => stillActive.received.length).toBe(1);
      expect(webhookReceiver.received).toHaveLength(0);
    } finally {
      await stillActive.close();
    }
  });

  test.describe('registration', () => {
    const invalidBodies = [
      { name: 'missing url', data: { events: ['order.created'] } },
      { name: 'relative url', data: { url: '/hooks', events: ['order.created'] } },
      { name: 'non-http url', data: { url: 'ftp://example.com/hooks', events: ['order.created'] } },
      { name: 'empty events list', data: { url: 'https://example.com/hooks', events: [] } },
      { name: 'unknown event', data: { url: 'https://example.com/hooks', events: ['order.exploded'] } },
    ];

    for (const { name, data } of invalidBodies) {
      test(`rejects ${name} with 400 @regression`, async ({ authedApi }) => {
        const response = await authedApi.post('/webhooks', { data });
        expect(response.status()).toBe(400);
        expect((await response.json()).error).toBe('validation_error');
      });
    }

    test('requires a token with write scope @regression', async ({ api }) => {
      const data = { url: 'https://example.com/hooks', events: ['order.created'] };

      expect((await api.post('/webhooks', { data })).status()).toBe(401);

      const readOnly = await getAccessToken(api, OAUTH_CLIENTS.readOnly);
      expect((await api.post('/webhooks', { data, headers: bearer(readOnly) })).status()).toBe(403);
    });
  });

  // Consumer-side checks: a receiver must refuse anything it cannot prove came from the API.
  test.describe('signature verification', () => {
    let delivery: ReceivedWebhook;
    let secret: string;

    test.beforeEach(async ({ authedApi, webhookReceiver }) => {
      const subscription: Subscription = await (
        await authedApi.post('/webhooks', { data: { url: webhookReceiver.url, events: ['order.created'] } })
      ).json();
      secret = subscription.secret;
      await authedApi.post('/orders', { data: newOrder });
      await expect.poll(() => webhookReceiver.received.length).toBe(1);
      delivery = webhookReceiver.received[0];
    });

    test('rejects a tampered payload @regression', () => {
      const tampered = delivery.rawBody.replace('"quantity":3', '"quantity":300');
      expect(tampered).not.toBe(delivery.rawBody);
      expect(verify({ ...delivery, rawBody: tampered }, secret)).toEqual({ valid: false, reason: 'signature mismatch' });
    });

    test('rejects a delivery signed with another secret @regression', () => {
      expect(verify(delivery, 'whsec_someone_else')).toEqual({ valid: false, reason: 'signature mismatch' });
    });

    test('rejects a replayed delivery with an old timestamp @regression', () => {
      const old = String(Math.floor(Date.now() / 1000) - 3600);
      // Even a correctly signed message must be refused once it is outside the replay window.
      const replay = {
        ...delivery,
        headers: { ...delivery.headers, 'x-webhook-timestamp': old, 'x-webhook-signature': signWebhook(secret, old, delivery.rawBody) },
      };
      expect(verify(replay, secret)).toEqual({ valid: false, reason: 'timestamp outside tolerance' });
    });

    test('rejects a missing or malformed signature header @regression', () => {
      for (const header of [undefined, '', 'md5=abc', 'sha256=not-hex']) {
        const result = verify({ ...delivery, headers: { ...delivery.headers, 'x-webhook-signature': header } }, secret);
        expect(result).toEqual({ valid: false, reason: 'missing or malformed signature header' });
      }
    });
  });
});

function verify(delivery: ReceivedWebhook, secret: string) {
  return verifyWebhookSignature({
    secret,
    rawBody: delivery.rawBody,
    timestamp: delivery.headers['x-webhook-timestamp'] as string | undefined,
    signatureHeader: delivery.headers['x-webhook-signature'] as string | undefined,
  });
}
