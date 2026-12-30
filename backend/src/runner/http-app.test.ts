import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createRunnerHttpApp } from './http-app.js';
import { createRunnerAuthenticationProvider } from './service-auth.js';
import { DisabledRunnerExecutor, RunnerRuntimeService } from './runtime-service.js';
import { MemoryRunnerStore } from './store.js';

const key = { keyId: 'test-platform', secret: Buffer.alloc(32, 9) };
const actorUserId = 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69';
const requestId = '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d';
const idempotencyKey = '31877d18-83b8-48d9-bf14-d25d40d34e9a';
const platformInstanceId = '308f815e-a502-4bc6-b814-5ae8f7116bea';
const createBody = JSON.stringify({
  creationRequestId: '8e3f20fd-1969-4bf1-91ad-198e7be2fb22',
  platformInstanceId,
  challengeId: '6a7ef62b-578d-4cba-9f17-8d8a19fdb323',
  attemptId: '3ff1e3cc-9a9e-4abe-8ee8-0a3261787e3d',
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
});

test('runner management requires signed, fresh, non-replayed platform requests and stays disabled', async (t) => {
  const store = new MemoryRunnerStore();
  const auditOutput: string[] = [];
  const originalInfo = console.info;
  const originalError = console.error;
  const originalWarn = console.warn;
  const captureAudit = (...args: Parameters<typeof console.info>) => {
    if (typeof args[0] === 'string') {
      auditOutput.push(args[0]);
    }
  };
  console.info = captureAudit;
  console.error = captureAudit;
  console.warn = captureAudit;
  t.after(() => {
    console.info = originalInfo;
    console.error = originalError;
    console.warn = originalWarn;
  });
  const runtime = new RunnerRuntimeService(store, new Map(), new DisabledRunnerExecutor(), false);
  const app = createRunnerHttpApp({ serviceKey: key, runtime, store });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const authenticate = createRunnerAuthenticationProvider(key);

  const readiness = await fetch(`${origin}/readyz`);
  assert.deepEqual(await readiness.json(), {
    status: 'ready',
    runtimeExecutionEnabled: false,
  });

  const send = async (input: {
    path: string;
    body: string;
    requestId: string;
    signedBody?: string;
    signedPath?: string;
    includeAuth?: boolean;
  }) => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (input.includeAuth !== false) {
      const signed = await authenticate({
        method: 'POST',
        path: input.signedPath ?? input.path,
        body: input.signedBody ?? input.body,
        requestId: input.requestId,
        actorUserId,
        idempotencyKey,
        signal: new AbortController().signal,
      });
      for (const [name, value] of Object.entries(signed)) {
        headers.set(name, value);
      }
      headers.set('X-Request-Id', input.requestId);
      headers.set('Idempotency-Key', idempotencyKey);
    }
    return fetch(`${origin}${input.path}`, {
      method: 'POST',
      headers,
      body: input.body,
    });
  };

  const disabled = await send({ path: '/v1/instances', body: createBody, requestId });
  assert.equal(disabled.status, 503);
  assert.deepEqual(await disabled.json(), { error: { code: 'RUNTIME_DISABLED' } });

  const replay = await send({ path: '/v1/instances', body: createBody, requestId });
  assert.equal(replay.status, 409);

  const tampered = await send({
    path: '/v1/instances',
    body: `${createBody} `,
    signedBody: createBody,
    requestId: '7c0d4c43-34da-49c7-8ea4-bbef57fab08e',
  });
  assert.equal(tampered.status, 401);

  const wrongPath = await send({
    path: '/v1/instances',
    signedPath: '/v1/other',
    body: createBody,
    requestId: 'bd445aed-289b-47cb-940b-4dcf0e2b0753',
  });
  assert.equal(wrongPath.status, 401);

  const missingAuth = await send({
    path: '/v1/instances',
    body: createBody,
    requestId: '8d426107-323d-4fdc-8a13-8c0609a0905c',
    includeAuth: false,
  });
  assert.equal(missingAuth.status, 401);

  const arbitraryConfiguration = await send({
    path: '/v1/instances',
    body: JSON.stringify({
      creationRequestId: 'aa426e51-f0a0-48d8-a8e3-1b37ae9bd50d',
      platformInstanceId: 'ee29fb10-9957-4e56-a15b-9be5ee815a5f',
      challengeId: '6a7ef62b-578d-4cba-9f17-8d8a19fdb323',
      attemptId: '3ff1e3cc-9a9e-4abe-8ee8-0a3261787e3d',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      image: 'untrusted/image',
      command: ['sh'],
    }),
    requestId: 'af62935b-7ecf-48e0-b40e-3c83c2445c1e',
  });
  assert.equal(arbitraryConfiguration.status, 400);
  assert.deepEqual((await store.read()).instances, {});
  const auditEvents = auditOutput.map((record) => (
    (JSON.parse(record) as { event?: string }).event
  ));
  assert.ok(auditEvents.includes('runner.request_rejected'));
  assert.ok(auditEvents.includes('runner.request_authenticated'));
  assert.ok(auditEvents.includes('runtime.operation_started'));
  assert.ok(auditEvents.includes('runtime.operation_failed'));
  assert.equal(auditOutput.join('').includes(key.secret.toString('base64')), false);
  assert.equal(auditOutput.join('').includes(actorUserId), false);
});

test('readyz reports enabled configuration without invoking an executor', async (t) => {
  const store = new MemoryRunnerStore();
  const runtime = new RunnerRuntimeService(
    store,
    new Map(),
    new DisabledRunnerExecutor(),
    true,
  );
  const server = createServer(createRunnerHttpApp({ serviceKey: key, runtime, store }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const readiness = await fetch(`http://127.0.0.1:${address.port}/readyz`);

  assert.deepEqual(await readiness.json(), {
    status: 'ready',
    runtimeExecutionEnabled: true,
  });
});
