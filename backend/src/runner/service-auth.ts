import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { RunnerAuthenticationContext, RunnerAuthenticationProvider } from '../lib/challenge-runner.js';

const maximumClockSkewSeconds = 60;
const keyIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RunnerServiceKey = {
  keyId: string;
  secret: Buffer;
};

function bodyDigest(body: string | null): string {
  return createHash('sha256').update(body ?? '', 'utf8').digest('hex');
}

function canonicalRequest(input: {
  method: string;
  path: string;
  timestamp: string;
  requestId: string;
  actorUserId: string;
  idempotencyKey: string;
  body: string | null;
}): string {
  return [
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.requestId,
    input.actorUserId,
    input.idempotencyKey,
    bodyDigest(input.body),
  ].join('\n');
}

function signatureFor(secret: Buffer, canonical: string): string {
  return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

function isValidKey(key: RunnerServiceKey): boolean {
  return keyIdPattern.test(key.keyId) && key.secret.byteLength >= 32;
}

export function createRunnerAuthenticationProvider(
  key: RunnerServiceKey,
  now: () => number = Date.now,
): RunnerAuthenticationProvider {
  if (!isValidKey(key)) {
    throw new Error('Runner service authentication key is invalid.');
  }

  return async (context: RunnerAuthenticationContext) => {
    if (!uuidPattern.test(context.requestId)) {
      throw new Error('Runner request ID is invalid.');
    }
    const timestamp = String(Math.floor(now() / 1000));
    const idempotencyKey = context.method === 'GET' ? '' : context.idempotencyKey;
    const signature = signatureFor(key.secret, canonicalRequest({
      method: context.method,
      path: context.path,
      timestamp,
      requestId: context.requestId,
      actorUserId: context.actorUserId,
      idempotencyKey,
      body: context.body,
    }));

    return {
      'X-VF-Key-Id': key.keyId,
      'X-VF-Timestamp': timestamp,
      'X-VF-Signature': signature,
      'X-VF-Actor-Id': context.actorUserId,
    };
  };
}

export type VerifyRunnerRequestInput = {
  method: string;
  path: string;
  requestId: string;
  actorUserId: string;
  idempotencyKey: string;
  body: string | null;
  keyId: string;
  timestamp: string;
  signature: string;
  key: RunnerServiceKey;
  now?: number;
};

export function verifyRunnerRequestSignature(input: VerifyRunnerRequestInput): boolean {
  if (!isValidKey(input.key)
    || input.keyId !== input.key.keyId
    || !uuidPattern.test(input.requestId)
    || !uuidPattern.test(input.actorUserId)
    || !/^[0-9]{10}$/.test(input.timestamp)
    || !/^[0-9a-f]{64}$/i.test(input.signature)
    || (input.method !== 'GET' && !uuidPattern.test(input.idempotencyKey))) {
    return false;
  }

  const timestamp = Number(input.timestamp);
  const currentTime = Math.floor((input.now ?? Date.now()) / 1000);
  if (!Number.isSafeInteger(timestamp)
    || Math.abs(currentTime - timestamp) > maximumClockSkewSeconds) {
    return false;
  }

  const expected = Buffer.from(signatureFor(input.key.secret, canonicalRequest(input)), 'hex');
  const supplied = Buffer.from(input.signature, 'hex');
  return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied);
}
