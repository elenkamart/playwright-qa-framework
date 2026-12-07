import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SignatureCheck {
  secret: string;
  rawBody: string;
  timestamp: string | undefined;
  signatureHeader: string | undefined;
  /** Reject deliveries older than this (replay protection). */
  toleranceSeconds?: number;
  nowSeconds?: number;
}

export type SignatureResult = { valid: true } | { valid: false; reason: string };

/**
 * Verifies a webhook the way a consumer should:
 * header format -> timestamp within tolerance -> HMAC of `${timestamp}.${rawBody}`
 * compared in constant time.
 */
export function verifyWebhookSignature({
  secret,
  rawBody,
  timestamp,
  signatureHeader,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}: SignatureCheck): SignatureResult {
  const match = /^sha256=([0-9a-f]{64})$/.exec(signatureHeader ?? '');
  if (!match) return { valid: false, reason: 'missing or malformed signature header' };

  const sentAt = Number(timestamp);
  if (!Number.isInteger(sentAt)) return { valid: false, reason: 'missing or malformed timestamp' };
  if (Math.abs(nowSeconds - sentAt) > toleranceSeconds) return { valid: false, reason: 'timestamp outside tolerance' };

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  const actual = Buffer.from(match[1], 'hex');
  if (!timingSafeEqual(expected, actual)) return { valid: false, reason: 'signature mismatch' };

  return { valid: true };
}

/** Builds a signature header; used by negative tests to forge deliveries. */
export function signWebhook(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}
