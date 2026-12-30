import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ChallengeRunnerError,
  HttpChallengeRunnerClient,
  type RuntimeOperationMetadata,
} from './challenge-runner.js';

const userId = 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69';
const instanceId = '308f815e-a502-4bc6-b814-5ae8f7116bea';
const challengeId = '6a7ef62b-578d-4cba-9f17-8d8a19fdb323';
const requestId = '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d';
const idempotencyKey = '31877d18-83b8-48d9-bf14-d25d40d34e9a';
const metadata: RuntimeOperationMetadata = { actorUserId: userId, requestId, idempotencyKey };

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    instanceId,
    challengeId,
    status: 'CREATED',
    createdAt: '2026-03-01T10:00:00.000Z',
    startedAt: null,
    stoppedAt: null,
    expiresAt: '2026-03-01T10:15:00.000Z',
    generation: 0,
    ready: false,
    failureCode: null,
    ...overrides,
  };
}

function makeClient(fetchImpl: typeof fetch, timeoutMs = 1000) {
  return new HttpChallengeRunnerClient({
    baseUrl: 'https://runner.internal',
    timeoutMs,
    authenticate: async () => ({ Authorization: 'Bearer test-credential' }),
    fetchImpl,
  });
}

test('an unconfigured runner fails closed without treating creation as successful', async () => {
  const client = new HttpChallengeRunnerClient({ timeoutMs: 1000 });
  await assert.rejects(
    client.createInstance({
      ...metadata,
      creationRequestId: instanceId,
      platformInstanceId: instanceId,
      challengeId: instanceId,
      attemptId: instanceId,
      expiresAt: '2026-03-01T10:15:00.000Z',
    }),
    (error: unknown) => error instanceof ChallengeRunnerError
      && error.code === 'NOT_CONFIGURED'
      && !error.outcomeUnknown,
  );
});

test('only development loopback HTTP is allowed for local runner access', () => {
  const options = {
    timeoutMs: 1000,
    authenticate: async () => ({ Authorization: 'test' }),
  };
  assert.equal(new HttpChallengeRunnerClient({
    ...options,
    baseUrl: 'http://127.0.0.1:4100',
    allowInsecureLocalhost: true,
  }).isConfigured(), true);
  assert.throws(() => new HttpChallengeRunnerClient({
    ...options,
    baseUrl: 'http://runner.internal',
    allowInsecureLocalhost: true,
  }));
  assert.throws(() => new HttpChallengeRunnerClient({
    ...options,
    baseUrl: 'http://127.0.0.1:4100',
  }));
});

test('create sends only the validated challenge reference and separates correlation from idempotency', async () => {
  let observedUrl = '';
  let observedInit: RequestInit | undefined;
  const client = makeClient(async (input, init) => {
    observedUrl = String(input);
    observedInit = init;
    return new Response(JSON.stringify(snapshot()), { status: 201 });
  });

  const result = await client.createInstance({
    ...metadata,
    creationRequestId: instanceId,
    platformInstanceId: instanceId,
    challengeId: instanceId,
    attemptId: instanceId,
    expiresAt: '2026-03-01T10:15:00.000Z',
  });

  assert.equal(observedUrl, 'https://runner.internal/v1/instances');
  assert.equal(observedInit?.headers instanceof Headers, true);
  const headers = observedInit?.headers as Headers;
  assert.equal(headers.get('X-Request-Id'), requestId);
  assert.equal(headers.get('Idempotency-Key'), idempotencyKey);
  assert.deepEqual(JSON.parse(String(observedInit?.body)), {
    creationRequestId: instanceId,
    platformInstanceId: instanceId,
    challengeId: instanceId,
    attemptId: instanceId,
    expiresAt: '2026-03-01T10:15:00.000Z',
  });
  assert.equal(result.status, 'CREATED');
});

test('create rejects caller-supplied runtime configuration', async () => {
  let called = false;
  const client = makeClient(async () => {
    called = true;
    return new Response(JSON.stringify(snapshot()), { status: 201 });
  });
  const request = Object.assign({
    ...metadata,
    creationRequestId: instanceId,
    platformInstanceId: instanceId,
    challengeId: instanceId,
    attemptId: instanceId,
    expiresAt: '2026-03-01T10:15:00.000Z',
  }, {
    image: 'untrusted/image',
    command: ['sh'],
  });

  await assert.rejects(client.createInstance(request));
  assert.equal(called, false);
});

test('the client rejects RUNNING until the runner reports readiness', async () => {
  const client = makeClient(async () => new Response(JSON.stringify(snapshot({
    status: 'RUNNING',
    ready: false,
  })), { status: 200 }));

  await assert.rejects(
    client.startInstance(instanceId, metadata),
    (error: unknown) => error instanceof ChallengeRunnerError
      && error.code === 'INVALID_RESPONSE'
      && error.outcomeUnknown,
  );
});

test('a runner timeout is reported as an unknown mutation outcome', async () => {
  const client = makeClient(async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
  }), 100);

  await assert.rejects(
    client.startInstance(instanceId, metadata),
    (error: unknown) => error instanceof ChallengeRunnerError
      && error.code === 'TIMEOUT'
      && error.outcomeUnknown,
  );
});

test('invalid request identifiers are rejected before runner communication', async () => {
  let called = false;
  const client = makeClient(async () => {
    called = true;
    return new Response('{}', { status: 200 });
  });

  assert.throws(() => client.getInstanceStatus('not-a-uuid', metadata));
  assert.equal(called, false);
});
