import { test, expect, OAUTH_CLIENTS } from '../../fixtures/api';
import { startMockApi } from '../../mock-server/server';
import { requestToken, getAccessToken, bearer, type TokenResponse } from './helpers/oauth';

// OAuth 2.0 client_credentials flow (RFC 6749) and Bearer-protected endpoints (RFC 6750),
// against the local mock API in mock-server/.
test.describe('OAuth 2.0 token endpoint', () => {
  test('issues a Bearer token for valid client credentials @smoke', async ({ api }) => {
    const response = await requestToken(api, OAUTH_CLIENTS.full);

    expect(response.status()).toBe(200);
    // Tokens must never be cached by proxies or browsers.
    expect(response.headers()['cache-control']).toBe('no-store');

    const body: TokenResponse = await response.json();
    expect(body.token_type).toBe('Bearer');
    expect(body.access_token).toMatch(/^[0-9a-f]{64}$/);
    expect(body.expires_in).toBeGreaterThan(0);
    expect(body.scope.split(' ').sort()).toEqual(['orders:read', 'orders:write']);
  });

  test('accepts client credentials sent in the form body (client_secret_post) @regression', async ({ api }) => {
    const response = await api.post('/oauth/token', {
      form: {
        grant_type: 'client_credentials',
        client_id: OAUTH_CLIENTS.full.id,
        client_secret: OAUTH_CLIENTS.full.secret,
      },
    });
    expect(response.status()).toBe(200);
  });

  test('narrows the token to the requested scope @regression', async ({ api }) => {
    const response = await requestToken(api, OAUTH_CLIENTS.full, { grant_type: 'client_credentials', scope: 'orders:read' });
    const body: TokenResponse = await response.json();
    expect(body.scope).toBe('orders:read');
  });

  // Negative cases: status code + OAuth error code from RFC 6749 §5.2.
  const invalidRequests: {
    name: string;
    client: { id: string; secret: string };
    form: Record<string, string>;
    status: number;
    error: string;
  }[] = [
    {
      name: 'wrong client secret',
      client: { id: OAUTH_CLIENTS.full.id, secret: 'wrong-secret' },
      form: { grant_type: 'client_credentials' },
      status: 401,
      error: 'invalid_client',
    },
    {
      name: 'unknown client',
      client: { id: 'ghost-client', secret: 'whatever' },
      form: { grant_type: 'client_credentials' },
      status: 401,
      error: 'invalid_client',
    },
    {
      name: 'missing grant_type',
      client: OAUTH_CLIENTS.full,
      form: {},
      status: 400,
      error: 'invalid_request',
    },
    {
      name: 'password grant is not supported',
      client: OAUTH_CLIENTS.full,
      form: { grant_type: 'password', username: 'u', password: 'p' },
      status: 400,
      error: 'unsupported_grant_type',
    },
    {
      name: 'scope the client is not allowed to have',
      client: OAUTH_CLIENTS.readOnly,
      form: { grant_type: 'client_credentials', scope: 'orders:write' },
      status: 400,
      error: 'invalid_scope',
    },
  ];

  for (const { name, client, form, status, error } of invalidRequests) {
    test(`rejects ${name} with ${status} ${error} @regression`, async ({ api }) => {
      const response = await requestToken(api, client, form);

      expect(response.status()).toBe(status);
      const body = await response.json();
      expect(body.error).toBe(error);
      expect(body).not.toHaveProperty('access_token');
      if (status === 401) expect(response.headers()['www-authenticate']).toContain('Basic');
    });
  }
});

test.describe('Bearer-protected API', () => {
  test('allows access with a valid token @smoke', async ({ authedApi }) => {
    const response = await authedApi.get('/orders');
    expect(response.status()).toBe(200);
    expect(Array.isArray(await response.json())).toBe(true);
  });

  test('returns 401 with a Bearer challenge when no token is sent @regression', async ({ api }) => {
    const response = await api.get('/orders');

    expect(response.status()).toBe(401);
    // RFC 6750 §3.1: no error code when the request had no credentials at all.
    const challenge = response.headers()['www-authenticate'];
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).not.toContain('error=');
  });

  for (const header of ['Bearer not-a-real-token', 'Basic cWEtY2xpZW50OnFhLXNlY3JldA==', 'Bearer']) {
    test(`returns 401 for Authorization "${header}" @regression`, async ({ api }) => {
      const response = await api.get('/orders', { headers: { Authorization: header } });
      expect(response.status()).toBe(401);
    });
  }

  test('rejects a forged token with invalid_token @regression', async ({ api }) => {
    const response = await api.get('/orders', { headers: bearer('f'.repeat(64)) });

    expect(response.status()).toBe(401);
    expect(response.headers()['www-authenticate']).toContain('error="invalid_token"');
  });

  test('returns 403 insufficient_scope when a read-only token tries to write @regression', async ({ api }) => {
    const token = await getAccessToken(api, OAUTH_CLIENTS.readOnly);

    const read = await api.get('/orders', { headers: bearer(token) });
    expect(read.status()).toBe(200);

    const write = await api.post('/orders', { headers: bearer(token), data: { item: 'pallet', quantity: 1 } });
    expect(write.status()).toBe(403);
    expect(write.headers()['www-authenticate']).toContain('error="insufficient_scope"');
    expect((await write.json()).scope).toBe('orders:write');
  });

  test('rejects a token after it expires @regression', async ({ playwright }) => {
    // A dedicated server with a controllable clock, so the test does not sleep for the token lifetime.
    let nowMs = Date.parse('2026-01-01T12:00:00Z');
    const server = await startMockApi({ tokenTtlSeconds: 60, now: () => nowMs });
    const api = await playwright.request.newContext({ baseURL: server.baseURL });

    try {
      const token = await getAccessToken(api, OAUTH_CLIENTS.full);

      nowMs += 59_000;
      expect((await api.get('/orders', { headers: bearer(token) })).status()).toBe(200);

      nowMs += 1_000; // exactly at expires_in
      const expired = await api.get('/orders', { headers: bearer(token) });
      expect(expired.status()).toBe(401);
      expect((await expired.json()).error_description).toContain('expired');

      // The client recovers by fetching a new token.
      const fresh = await getAccessToken(api, OAUTH_CLIENTS.full);
      expect((await api.get('/orders', { headers: bearer(fresh) })).status()).toBe(200);
    } finally {
      await api.dispose();
      await server.close();
    }
  });
});
