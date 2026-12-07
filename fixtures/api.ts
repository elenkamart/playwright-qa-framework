import { test as base, expect, type APIRequestContext } from '@playwright/test';
import { startMockApi, OAUTH_CLIENTS, type MockApi } from '../mock-server/server';
import { getAccessToken, bearer } from '../tests/api/helpers/oauth';
import { startWebhookReceiver, type WebhookReceiver } from '../tests/api/helpers/webhook-receiver';

type WorkerFixtures = {
  /** One mock API per worker, started on a random port. */
  mockApi: MockApi;
};

type TestFixtures = {
  /** Request context pointed at the mock API, without credentials. */
  api: APIRequestContext;
  /** Request context that already sends a valid Bearer token with full scopes. */
  authedApi: APIRequestContext;
  /** Local endpoint that records incoming webhooks. */
  webhookReceiver: WebhookReceiver;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  mockApi: [
    async ({}, use) => {
      const server = await startMockApi();
      await use(server);
      await server.close();
    },
    { scope: 'worker' },
  ],

  api: async ({ playwright, mockApi }, use) => {
    const context = await playwright.request.newContext({ baseURL: mockApi.baseURL });
    await use(context);
    await context.dispose();
  },

  authedApi: async ({ playwright, mockApi, api }, use) => {
    const token = await getAccessToken(api, OAUTH_CLIENTS.full);
    const context = await playwright.request.newContext({ baseURL: mockApi.baseURL, extraHTTPHeaders: bearer(token) });
    await use(context);
    await context.dispose();
  },

  webhookReceiver: async ({}, use) => {
    const receiver = await startWebhookReceiver();
    await use(receiver);
    await receiver.close();
  },
});

export { expect, OAUTH_CLIENTS };
