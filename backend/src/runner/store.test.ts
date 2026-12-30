import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileRunnerStore } from './store.js';

test('runner operation state survives store reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'vulnforge-runner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'runner-state.json');
  const first = await FileRunnerStore.open(path);
  const requestId = '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d';
  const instanceId = '308f815e-a502-4bc6-b814-5ae8f7116bea';
  const operationKey = 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69:31877d18-83b8-48d9-bf14-d25d40d34e9a';
  await first.update((state) => {
    state.acceptedRequestIds[requestId] = 1_798_600_000;
    state.instances[instanceId] = {
      instanceId,
      platformInstanceId: 'ee29fb10-9957-4e56-a15b-9be5ee815a5f',
      creationRequestId: '8e3f20fd-1969-4bf1-91ad-198e7be2fb22',
      ownerUserId: 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69',
      challengeId: '6a7ef62b-578d-4cba-9f17-8d8a19fdb323',
      attemptId: '3ff1e3cc-9a9e-4abe-8ee8-0a3261787e3d',
      status: 'CREATED',
      createdAt: '2026-12-30T00:00:00.000Z',
      startedAt: null,
      stoppedAt: null,
      expiresAt: '2026-12-30T00:15:00.000Z',
      generation: 0,
      ready: false,
      failureCode: null,
      resourceReference: 'opaque-runner-reference',
    };
    state.operations[operationKey] = {
      idempotencyKey: '31877d18-83b8-48d9-bf14-d25d40d34e9a',
      requestHash: 'a'.repeat(64),
      operation: 'CREATE',
      instanceId,
      actorUserId: 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69',
      requestId,
      status: 'PENDING',
      failureCode: null,
      resultSnapshot: null,
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
  });

  const reopened = await FileRunnerStore.open(path);
  const state = await reopened.read();
  assert.equal(state.acceptedRequestIds[requestId], 1_798_600_000);
  assert.equal(state.instances[instanceId].status, 'CREATED');
  assert.equal(state.operations[operationKey].status, 'PENDING');
});

test('corrupt runner state fails startup instead of silently resetting records', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'vulnforge-runner-corrupt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'runner-state.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 2 }));
  await assert.rejects(FileRunnerStore.open(path));
});
