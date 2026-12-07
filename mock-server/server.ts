import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

/**
 * Small in-memory API used by the OAuth 2.0 and webhook tests.
 * It runs inside the test worker on a random port, so the tests need
 * no external account, no secrets and no network access in CI.
 *
 *   POST   /oauth/token     OAuth 2.0 client_credentials grant (RFC 6749 §4.4)
 *   GET    /orders          protected, scope orders:read   (Bearer token, RFC 6750)
 *   POST   /orders          protected, scope orders:write  -> fires "order.created" webhook
 *   POST   /webhooks        protected, scope orders:write  -> register a subscriber URL
 *   DELETE /webhooks/:id    protected, scope orders:write
 *
 * Webhooks are signed like Stripe/GitHub do it:
 *   X-Webhook-Signature: sha256=HMAC_SHA256(secret, `${timestamp}.${rawBody}`)
 * and are retried on non-2xx responses with the same delivery id.
 */

export const OAUTH_CLIENTS = {
  full: { id: 'qa-client', secret: 'qa-secret', scopes: ['orders:read', 'orders:write'] },
  readOnly: { id: 'read-only-client', secret: 'ro-secret', scopes: ['orders:read'] },
} as const;

export const WEBHOOK_EVENTS = ['order.created'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface MockApiOptions {
  /** Lifetime of issued access tokens. */
  tokenTtlSeconds?: number;
  /** Clock in milliseconds; tests replace it to simulate token expiry. */
  now?: () => number;
  /** How many times a webhook is sent before giving up. */
  maxDeliveryAttempts?: number;
  /** Pause between webhook retries. */
  retryDelayMs?: number;
}

export interface MockApi {
  baseURL: string;
  close: () => Promise<void>;
}

interface IssuedToken {
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

interface Subscription {
  id: string;
  url: string;
  events: WebhookEvent[];
  secret: string;
}

export async function startMockApi(options: MockApiOptions = {}): Promise<MockApi> {
  const tokenTtlSeconds = options.tokenTtlSeconds ?? 3600;
  const now = options.now ?? Date.now;
  const maxAttempts = options.maxDeliveryAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 50;

  const clients = Object.values(OAUTH_CLIENTS);
  const tokens = new Map<string, IssuedToken>();
  const subscriptions = new Map<string, Subscription>();
  const orders: Record<string, unknown>[] = [];
  let closed = false;

  // ---------- helpers ----------

  const send = (res: http.ServerResponse, status: number, body?: unknown, headers: http.OutgoingHttpHeaders = {}) => {
    if (body === undefined) {
      res.writeHead(status, headers).end();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
  };

  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (data += chunk));
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });

  const parseJson = (raw: string): Record<string, unknown> | null => {
    try {
      const value: unknown = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  /** RFC 6750: no credentials -> 401 without error code; bad token -> invalid_token; missing scope -> 403. */
  const authorize = (req: http.IncomingMessage, res: http.ServerResponse, requiredScope: string): boolean => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) {
      send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="orders"' });
      return false;
    }
    const token = tokens.get(match[1]);
    if (!token || token.expiresAt <= now()) {
      const description = token ? 'The access token expired' : 'The access token is invalid';
      send(
        res,
        401,
        { error: 'invalid_token', error_description: description },
        { 'WWW-Authenticate': `Bearer realm="orders", error="invalid_token", error_description="${description}"` },
      );
      return false;
    }
    if (!token.scopes.includes(requiredScope)) {
      send(
        res,
        403,
        { error: 'insufficient_scope', scope: requiredScope },
        { 'WWW-Authenticate': `Bearer realm="orders", error="insufficient_scope", scope="${requiredScope}"` },
      );
      return false;
    }
    return true;
  };

  // ---------- OAuth 2.0 token endpoint ----------

  const tokenEndpoint = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const noStore = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
    const oauthError = (status: number, error: string, description: string, extra: http.OutgoingHttpHeaders = {}) =>
      send(res, status, { error, error_description: description }, { ...noStore, ...extra });

    if (!(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
      return oauthError(400, 'invalid_request', 'Body must be application/x-www-form-urlencoded');
    }
    const form = new URLSearchParams(await readBody(req));

    // Client authentication: HTTP Basic (client_secret_basic) or body params (client_secret_post).
    let clientId = form.get('client_id');
    let clientSecret = form.get('client_secret');
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      clientId = decodeURIComponent(decoded.slice(0, sep));
      clientSecret = decodeURIComponent(decoded.slice(sep + 1));
    }
    const client = clients.find((c) => c.id === clientId && c.secret === clientSecret);
    if (!client) {
      return oauthError(401, 'invalid_client', 'Client authentication failed', {
        'WWW-Authenticate': 'Basic realm="oauth"',
      });
    }

    const grantType = form.get('grant_type');
    if (!grantType) return oauthError(400, 'invalid_request', 'grant_type is required');
    if (grantType !== 'client_credentials') {
      return oauthError(400, 'unsupported_grant_type', `Grant type "${grantType}" is not supported`);
    }

    const requested = (form.get('scope') ?? '').split(' ').filter(Boolean);
    const allowed: readonly string[] = client.scopes;
    const notAllowed = requested.filter((s) => !allowed.includes(s));
    if (notAllowed.length > 0) {
      return oauthError(400, 'invalid_scope', `Scope not allowed: ${notAllowed.join(' ')}`);
    }
    const scopes = requested.length > 0 ? requested : [...allowed];

    const accessToken = randomBytes(32).toString('hex');
    tokens.set(accessToken, { clientId: client.id, scopes, expiresAt: now() + tokenTtlSeconds * 1000 });
    send(
      res,
      200,
      { access_token: accessToken, token_type: 'Bearer', expires_in: tokenTtlSeconds, scope: scopes.join(' ') },
      noStore,
    );
  };

  // ---------- webhooks ----------

  const deliver = async (sub: Subscription, event: WebhookEvent, data: unknown) => {
    const deliveryId = randomUUID();
    const rawBody = JSON.stringify({ id: deliveryId, type: event, createdAt: new Date(now()).toISOString(), data });

    for (let attempt = 1; attempt <= maxAttempts && !closed; attempt++) {
      // A fresh timestamp and signature on every attempt, so the receiver's replay window still holds.
      const timestamp = Math.floor(now() / 1000).toString();
      const signature = createHmac('sha256', sub.secret).update(`${timestamp}.${rawBody}`).digest('hex');
      try {
        const response = await fetch(sub.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'mock-api-webhooks/1.0',
            'X-Webhook-Id': deliveryId,
            'X-Webhook-Event': event,
            'X-Webhook-Attempt': String(attempt),
            'X-Webhook-Timestamp': timestamp,
            'X-Webhook-Signature': `sha256=${signature}`,
          },
          body: rawBody,
        });
        if (response.ok) return;
      } catch {
        // Receiver unreachable: treat like a failed attempt and retry.
      }
      await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
    }
  };

  const fire = (event: WebhookEvent, data: unknown) => {
    for (const sub of subscriptions.values()) {
      if (sub.events.includes(event)) void deliver(sub, event, data);
    }
  };

  // ---------- routing ----------

  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${pathname}`;

    try {
      if (route === 'POST /oauth/token') return await tokenEndpoint(req, res);

      if (route === 'GET /orders') {
        if (!authorize(req, res, 'orders:read')) return;
        return send(res, 200, orders);
      }

      if (route === 'POST /orders') {
        if (!authorize(req, res, 'orders:write')) return;
        const body = parseJson(await readBody(req));
        const details: string[] = [];
        if (typeof body?.item !== 'string' || body.item.trim() === '') details.push('item must be a non-empty string');
        if (!Number.isInteger(body?.quantity) || (body?.quantity as number) < 1) {
          details.push('quantity must be a positive integer');
        }
        if (details.length > 0) return send(res, 400, { error: 'validation_error', details });

        const order = {
          id: randomUUID(),
          item: body!.item,
          quantity: body!.quantity,
          status: 'created',
          createdAt: new Date(now()).toISOString(),
        };
        orders.push(order);
        send(res, 201, order);
        fire('order.created', order); // after the response, like a real async event bus
        return;
      }

      if (route === 'POST /webhooks') {
        if (!authorize(req, res, 'orders:write')) return;
        const body = parseJson(await readBody(req));
        const details: string[] = [];
        let url: URL | null = null;
        try {
          url = new URL(String(body?.url));
        } catch {
          details.push('url must be an absolute http(s) URL');
        }
        if (url && !['http:', 'https:'].includes(url.protocol)) details.push('url must be an absolute http(s) URL');
        const events = body?.events;
        const known: readonly string[] = WEBHOOK_EVENTS;
        if (!Array.isArray(events) || events.length === 0 || !events.every((e) => known.includes(e))) {
          details.push(`events must be a non-empty list of: ${WEBHOOK_EVENTS.join(', ')}`);
        }
        if (details.length > 0) return send(res, 400, { error: 'validation_error', details });

        const sub: Subscription = {
          id: randomUUID(),
          url: url!.toString(),
          events: events as WebhookEvent[],
          secret: `whsec_${randomBytes(24).toString('hex')}`,
        };
        subscriptions.set(sub.id, sub);
        // The signing secret is returned only once, at registration.
        return send(res, 201, sub);
      }

      const deleteMatch = /^DELETE \/webhooks\/([\w-]+)$/.exec(route);
      if (deleteMatch) {
        if (!authorize(req, res, 'orders:write')) return;
        if (!subscriptions.delete(deleteMatch[1])) return send(res, 404, { error: 'not_found' });
        return send(res, 204);
      }

      send(res, 404, { error: 'not_found' });
    } catch (error) {
      send(res, 500, { error: 'internal_error', message: String(error) });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseURL: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
