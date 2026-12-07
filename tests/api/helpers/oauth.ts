import { expect, type APIRequestContext, type APIResponse } from '@playwright/test';

export interface OAuthClient {
  id: string;
  secret: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

/** Calls the token endpoint with client_secret_basic authentication (RFC 6749 §2.3.1). */
export function requestToken(
  request: APIRequestContext,
  client: OAuthClient,
  form: Record<string, string> = { grant_type: 'client_credentials' },
): Promise<APIResponse> {
  const basic = Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`).toString('base64');
  return request.post('/oauth/token', { headers: { Authorization: `Basic ${basic}` }, form });
}

/** Gets an access token and fails the test early if the token endpoint does not work. */
export async function getAccessToken(request: APIRequestContext, client: OAuthClient, scope?: string): Promise<string> {
  const form: Record<string, string> = { grant_type: 'client_credentials' };
  if (scope) form.scope = scope;

  const response = await requestToken(request, client, form);
  expect(response.status(), await response.text()).toBe(200);
  const body: TokenResponse = await response.json();
  return body.access_token;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
