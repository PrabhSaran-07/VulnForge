import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createRunnerAuthenticationProvider,
  verifyRunnerRequestSignature,
} from './service-auth.js';

const key = {
  keyId: 'vulnforge-platform-dev',
  secret: Buffer.alloc(32, 7),
};
const request = {
  method: 'POST' as const,
  path: '/v1/instances',
  requestId: '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d',
  actorUserId: 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69',
  idempotencyKey: '31877d18-83b8-48d9-bf14-d25d40d34e9a',
  body: '{"challengeId":"6a7ef62b-578d-4cba-9f17-8d8a19fdb323"}',
};
const now = Date.parse('2026-12-30T00:00:00.000Z');

test('service signature binds method, path, actor, idempotency key, and exact body', async () => {
  const provider = createRunnerAuthenticationProvider(key, () => now);
  const headers = await provider({
    ...request,
    signal: new AbortController().signal,
  });
  const signedInput = {
    ...request,
    keyId: headers['X-VF-Key-Id'],
    timestamp: headers['X-VF-Timestamp'],
    signature: headers['X-VF-Signature'],
    key,
    now,
  };

  assert.equal(verifyRunnerRequestSignature(signedInput), true);
  assert.equal(verifyRunnerRequestSignature({ ...signedInput, method: 'DELETE' }), false);
  assert.equal(verifyRunnerRequestSignature({ ...signedInput, path: '/v1/other' }), false);
  assert.equal(verifyRunnerRequestSignature({ ...signedInput, body: `${request.body} ` }), false);
  assert.equal(verifyRunnerRequestSignature({
    ...signedInput,
    idempotencyKey: '9c3aa9a8-0868-4ed1-8c37-4b45c5becda3',
  }), false);
  assert.equal(verifyRunnerRequestSignature({
    ...signedInput,
    actorUserId: '849c90ee-99cf-4fa5-9d0c-0f65382e77c5',
  }), false);
  assert.equal(verifyRunnerRequestSignature({ ...signedInput, now: now + 61_000 }), false);
});

test('service authentication rejects weak or malformed credentials', () => {
  assert.throws(() => createRunnerAuthenticationProvider({
    keyId: key.keyId,
    secret: Buffer.alloc(31),
  }));
  assert.equal(verifyRunnerRequestSignature({
    ...request,
    keyId: 'wrong-key',
    timestamp: String(Math.floor(now / 1000)),
    signature: '0'.repeat(64),
    key,
    now,
  }), false);
});
