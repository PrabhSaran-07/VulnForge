import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadApprovedChallengeDefinitions,
  type ApprovedChallengeDefinition,
} from './definitions.js';
import {
  RunnerRuntimeService,
  RunnerServiceError,
  type ManagedRunnerResource,
  type ReadinessEvidence,
  type RunnerExecutorInstanceIdentity,
  type RunnerRuntimeExecutor,
} from './runtime-service.js';
import { MemoryRunnerStore } from './store.js';

const userId = 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69';
const platformInstanceId = '308f815e-a502-4bc6-b814-5ae8f7116bea';
const challengeId = '6a7ef62b-578d-4cba-9f17-8d8a19fdb323';
const attemptId = '3ff1e3cc-9a9e-4abe-8ee8-0a3261787e3d';
const creationRequestId = '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d';
const idempotencyKey = '31877d18-83b8-48d9-bf14-d25d40d34e9a';

const definition: ApprovedChallengeDefinition = {
  challengeId,
  imageDigest: 'registry.invalid/lab@sha256:' + 'a'.repeat(64),
  containerUser: '65532:65532',
  servicePort: 8080,
  startupTimeoutMs: 5000,
  healthCheck: {
    protocol: 'HTTP',
    path: '/health',
    expectedStatus: 200,
    intervalMs: 250,
    maximumAttempts: 20,
  },
  maximumLifetimeSeconds: 900,
  memoryLimitMb: 128,
  cpuLimitMilli: 500,
  processLimit: 64,
  storageLimitMb: 64,
  writableTmpfs: [{ path: '/tmp/vulnforge', sizeMb: 16 }],
  networkPolicy: 'NONE',
  enabled: true,
};

class ControlledExecutor implements RunnerRuntimeExecutor {
  createCalls = 0;
  startCalls = 0;
  stopCalls = 0;
  resetCalls = 0;
  destroyCalls = 0;
  createFailure: Error | null = null;
  startFailure: Error | null = null;
  createBarrier: Promise<void> | null = null;
  onCreateStarted: (() => void) | null = null;
  managedResources: ManagedRunnerResource[] = [];
  removedResourceReferences: string[] = [];
  readiness: ReadinessEvidence = {
    runtimeStarted: true,
    serviceListening: true,
    challengeHealthCheckPassed: true,
    checkedAt: new Date(),
  };

  async create() {
    this.createCalls += 1;
    this.onCreateStarted?.();
    if (this.createBarrier) {
      await this.createBarrier;
    }
    if (this.createFailure) {
      const error = this.createFailure;
      this.createFailure = null;
      throw error;
    }
    return { resourceReference: 'opaque-resource-reference' };
  }

  async start(
    _definition: ApprovedChallengeDefinition,
    _instance: RunnerExecutorInstanceIdentity,
    _reference: string,
    _idempotencyKey: string,
    _signal: AbortSignal,
  ) {
    this.startCalls += 1;
    if (this.startFailure) {
      const error = this.startFailure;
      this.startFailure = null;
      throw error;
    }
    return { ...this.readiness, checkedAt: new Date() };
  }

  async getStatus() {
    return {
      runtimeRunning: true,
      readiness: { ...this.readiness, checkedAt: new Date() },
    };
  }

  async stop() {
    this.stopCalls += 1;
    return { stopped: true };
  }

  async reset() {
    this.resetCalls += 1;
    return {
      resourceReference: 'opaque-reset-resource-reference',
      previousResourceRemoved: true,
      readiness: { ...this.readiness, checkedAt: new Date() },
    };
  }

  async destroy() {
    this.destroyCalls += 1;
    return { removed: true };
  }

  async listManagedResources() {
    return structuredClone(this.managedResources);
  }

  async removeManagedResource(
    resourceReference: string,
    _instance: RunnerExecutorInstanceIdentity,
  ) {
    this.removedResourceReferences.push(resourceReference);
    this.managedResources = this.managedResources.filter(
      (resource) => resource.resourceReference !== resourceReference,
    );
  }
}

function createService(options: {
  enabled?: boolean;
  executor?: ControlledExecutor;
  now?: () => Date;
} = {}) {
  const executor = options.executor ?? new ControlledExecutor();
  const store = new MemoryRunnerStore();
  const service = new RunnerRuntimeService(
    store,
    loadApprovedChallengeDefinitions([definition]),
    executor,
    options.enabled ?? true,
    options.now,
  );
  return { service, store, executor };
}

function operationContext(key = idempotencyKey, requestId = creationRequestId) {
  return { actorUserId: userId, requestId, idempotencyKey: key };
}

function createInput(expiresAt = new Date(Date.now() + 300_000).toISOString()) {
  return {
    platformInstanceId,
    creationRequestId,
    challengeId,
    attemptId,
    expiresAt,
  };
}

test('default-disabled runtime refuses creation before writing a runner instance', async () => {
  const { service, store } = createService({ enabled: false });
  await assert.rejects(
    service.createInstance(createInput(), operationContext()),
    (error: unknown) => error instanceof RunnerServiceError
      && error.code === 'RUNTIME_DISABLED',
  );
  assert.deepEqual((await store.read()).instances, {});
});

test('default-disabled runtime never reports a persisted RUNNING record', async () => {
  const { service, store } = createService({ enabled: false });
  await store.update((state) => {
    state.instances[platformInstanceId] = {
      instanceId: platformInstanceId,
      platformInstanceId,
      creationRequestId,
      ownerUserId: userId,
      challengeId,
      attemptId,
      status: 'RUNNING',
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      stoppedAt: null,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      generation: 0,
      ready: true,
      failureCode: null,
      resourceReference: 'opaque-resource-reference',
    };
  });

  await assert.rejects(
    service.getInstanceStatus(platformInstanceId, userId),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'RUNTIME_DISABLED',
  );
});

test('approved creation is durable, opaque, and idempotent', async () => {
  const { service, store, executor } = createService();
  const input = createInput();
  const first = await service.createInstance(input, operationContext());
  const replay = await service.createInstance(
    input,
    operationContext(idempotencyKey, '8e3f20fd-1969-4bf1-91ad-198e7be2fb22'),
  );
  const state = await store.read();

  assert.equal(first.status, 'CREATED');
  assert.equal(first.ready, false);
  assert.equal(first.instanceId, replay.instanceId);
  assert.equal(executor.createCalls, 1);
  assert.equal(Object.keys(state.instances).length, 1);
  assert.equal(Object.values(state.operations)[0].status, 'COMPLETED');
});

test('a completed operation replay returns its original snapshot after later lifecycle changes', async () => {
  const { service } = createService();
  const input = createInput();
  const created = await service.createInstance(input, operationContext());
  await service.startInstance(
    created.instanceId,
    operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
  );
  const replay = await service.createInstance(
    input,
    operationContext(idempotencyKey, '8e3f20fd-1969-4bf1-91ad-198e7be2fb22'),
  );

  assert.equal(replay.instanceId, created.instanceId);
  assert.equal(replay.status, 'CREATED');
});

test('a conflicting reuse of the operation key is rejected', async () => {
  const { service, executor } = createService();
  await service.createInstance(createInput(), operationContext());
  await assert.rejects(
    service.createInstance({
      ...createInput(),
      attemptId: '631d69f5-3cd1-4364-8c28-9a14027e30a4',
    }, operationContext()),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'CONFLICT',
  );
  assert.equal(executor.createCalls, 1);
});

test('conflicting concurrent reuse of an idempotency key is rejected', async () => {
  const executor = new ControlledExecutor();
  let releaseCreate!: () => void;
  let signalCreateStarted!: () => void;
  executor.createBarrier = new Promise((resolve) => {
    releaseCreate = resolve;
  });
  const createStarted = new Promise<void>((resolve) => {
    signalCreateStarted = resolve;
  });
  executor.onCreateStarted = signalCreateStarted;
  const { service } = createService({ executor });
  const input = createInput();
  const first = service.createInstance(input, operationContext());
  await createStarted;

  await assert.rejects(
    service.createInstance({
      ...input,
      attemptId: '631d69f5-3cd1-4364-8c28-9a14027e30a4',
    }, operationContext()),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'CONFLICT',
  );
  releaseCreate();
  await first;
  assert.equal(executor.createCalls, 1);
});

test('unknown create outcome is retried using the same operation and does not duplicate its record', async () => {
  const executor = new ControlledExecutor();
  executor.createFailure = new RunnerServiceError('OPERATION_UNKNOWN', true);
  const { service, store } = createService({ executor });
  const input = createInput();
  await assert.rejects(
    service.createInstance(input, operationContext()),
    (error: unknown) => error instanceof RunnerServiceError && error.outcomeUnknown,
  );
  const retry = await service.createInstance(
    input,
    operationContext(idempotencyKey, '3b8786b1-7958-47ae-b031-6f74c7db67a1'),
  );

  assert.equal(retry.status, 'CREATED');
  assert.equal(executor.createCalls, 2);
  assert.equal(Object.keys((await store.read()).instances).length, 1);
});

test('unknown start outcome resumes with the same idempotency key on retry', async () => {
  const executor = new ControlledExecutor();
  executor.startFailure = new RunnerServiceError('OPERATION_UNKNOWN', true);
  const { service, store } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());
  const startContext = operationContext(
    '9f7a2066-7c4c-44d1-ae8f-a01c53499a49',
    'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b',
  );
  await assert.rejects(
    service.startInstance(created.instanceId, startContext),
    (error: unknown) => error instanceof RunnerServiceError && error.outcomeUnknown,
  );
  const retry = await service.startInstance(
    created.instanceId,
    operationContext(startContext.idempotencyKey, '65cb3ec6-bcd3-4710-a11a-b9fcb5a2a3a8'),
  );

  assert.equal(retry.status, 'RUNNING');
  assert.equal(retry.ready, true);
  assert.equal(executor.startCalls, 2);
  assert.equal(Object.values((await store.read()).operations)
    .find((operation) => operation.operation === 'START')?.status, 'COMPLETED');
});

test('start requires all runtime, service, and challenge-specific readiness evidence', async () => {
  const executor = new ControlledExecutor();
  const { service } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());
  executor.readiness = {
    runtimeStarted: true,
    serviceListening: true,
    challengeHealthCheckPassed: false,
    checkedAt: new Date(),
  };

  await assert.rejects(
    service.startInstance(created.instanceId, operationContext(
      'f212f182-67cf-4ba7-9a08-81071c48f4f3',
      '15cbfbdf-3cc5-48ac-b411-8366b1998669',
    )),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'OPERATION_FAILED',
  );
  const stored = await service.getInstanceStatus(created.instanceId, userId);
  assert.equal(stored.status, 'FAILED');
  assert.equal(stored.ready, false);
});

test('future readiness evidence cannot mark a runtime as RUNNING', async () => {
  const executor = new ControlledExecutor();
  executor.start = async () => ({
    ...executor.readiness,
    checkedAt: new Date(Date.now() + 60_000),
  });
  const { service } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());

  await assert.rejects(
    service.startInstance(created.instanceId, operationContext(
      'f212f182-67cf-4ba7-9a08-81071c48f4f3',
      '15cbfbdf-3cc5-48ac-b411-8366b1998669',
    )),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'OPERATION_FAILED',
  );
  const status = await service.getInstanceStatus(created.instanceId, userId);
  assert.equal(status.status, 'FAILED');
  assert.equal(status.ready, false);
});

test('status rechecks health and fails closed if a running service is no longer ready', async () => {
  const executor = new ControlledExecutor();
  const { service } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());
  await service.startInstance(
    created.instanceId,
    operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
  );
  executor.readiness = {
    ...executor.readiness,
    challengeHealthCheckPassed: false,
  };

  const status = await service.getInstanceStatus(created.instanceId, userId);
  assert.equal(status.status, 'FAILED');
  assert.equal(status.ready, false);
});

test('a startup timeout never produces RUNNING', async () => {
  const executor = new ControlledExecutor();
  executor.start = (
    _definition,
    _instance,
    _reference,
    _idempotencyKey,
    signal,
  ) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new RunnerServiceError('OPERATION_UNKNOWN', true)), {
      once: true,
    });
  });
  const service = new RunnerRuntimeService(
    new MemoryRunnerStore(),
    loadApprovedChallengeDefinitions([{ ...definition, startupTimeoutMs: 1000 }]),
    executor,
    true,
  );
  const created = await service.createInstance(createInput(), operationContext());

  await assert.rejects(
    service.startInstance(
      created.instanceId,
      operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'OPERATION_FAILED',
  );
  const stored = await service.getInstanceStatus(created.instanceId, userId);
  assert.notEqual(stored.status, 'RUNNING');
  assert.equal(stored.ready, false);
});

test('reset increments generation only after removal and preserves expiration', async () => {
  const executor = new ControlledExecutor();
  const { service } = createService({ executor });
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const created = await service.createInstance(createInput(expiresAt), operationContext());
  const running = await service.startInstance(
    created.instanceId,
    operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
  );
  const reset = await service.resetInstance(
    running.instanceId,
    operationContext('9c3aa9a8-0868-4ed1-8c37-4b45c5becda3', '65cb3ec6-bcd3-4710-a11a-b9fcb5a2a3a8'),
  );

  assert.equal(reset.generation, 1);
  assert.equal(reset.status, 'RUNNING');
  assert.equal(reset.expiresAt.toISOString(), expiresAt);
});

test('reset does not grant readiness when the new resource reference is invalid', async () => {
  const executor = new ControlledExecutor();
  executor.reset = async () => ({
    resourceReference: '',
    previousResourceRemoved: true,
    readiness: { ...executor.readiness, checkedAt: new Date() },
  });
  const { service, store } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());
  const running = await service.startInstance(
    created.instanceId,
    operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
  );

  await assert.rejects(
    service.resetInstance(
      running.instanceId,
      operationContext('9c3aa9a8-0868-4ed1-8c37-4b45c5becda3', '65cb3ec6-bcd3-4710-a11a-b9fcb5a2a3a8'),
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.outcomeUnknown,
  );
  const stored = (await store.read()).instances[running.instanceId];
  assert.equal(stored.status, 'STOPPING');
  assert.equal(stored.ready, false);
  assert.equal(stored.generation, 1);
  assert.equal(stored.resourceReference, null);
});

test('stop and destroy only report completion after the executor confirms removal', async () => {
  const executor = new ControlledExecutor();
  const { service } = createService({ executor });
  const created = await service.createInstance(createInput(), operationContext());
  const running = await service.startInstance(
    created.instanceId,
    operationContext('9f7a2066-7c4c-44d1-ae8f-a01c53499a49', 'd4cda9e8-c5f9-4b6a-9b2d-60ddba5aef3b'),
  );
  const stopped = await service.stopInstance(
    running.instanceId,
    operationContext('9c3aa9a8-0868-4ed1-8c37-4b45c5becda3', '65cb3ec6-bcd3-4710-a11a-b9fcb5a2a3a8'),
  );
  const destroyed = await service.destroyInstance(
    stopped.instanceId,
    operationContext('61d0c02b-4b33-42df-8132-6af90d65c052', 'b85591b6-44c8-440b-a2f1-b57de753d333'),
  );

  assert.equal(stopped.status, 'STOPPED');
  assert.equal(destroyed.status, 'DESTROYED');
  assert.equal(executor.stopCalls, 1);
  assert.equal(executor.destroyCalls, 1);
});

test('expired instances lose readiness and cannot be restarted', async () => {
  let now = new Date();
  const { service } = createService({ now: () => now });
  const created = await service.createInstance(
    createInput(new Date(now.getTime() + 1000).toISOString()),
    operationContext(),
  );
  now = new Date(now.getTime() + 2000);
  const expired = await service.getInstanceStatus(created.instanceId, userId);

  assert.equal(expired.status, 'EXPIRED');
  assert.equal(expired.ready, false);
  await assert.rejects(
    service.startInstance(
      created.instanceId,
      operationContext('54fce956-fc3f-4e75-8c65-e02d15014dae', 'db3fc58c-2420-4b28-ae57-80a3f51e14df'),
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'INVALID_STATE',
  );
});

test('ownership is checked before status or lifecycle operations', async () => {
  const { service } = createService();
  const created = await service.createInstance(createInput(), operationContext());
  await assert.rejects(
    service.getInstanceStatus(created.instanceId, '849c90ee-99cf-4fa5-9d0c-0f65382e77c5'),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'NOT_FOUND',
  );
});

test('reconciliation adopts a container created before runner state received its reference', async () => {
  const { service, store, executor } = createService();
  const input = createInput();
  const created = await service.createInstance(input, operationContext());
  await store.update((state) => {
    const instance = state.instances[created.instanceId];
    instance.resourceReference = null;
    const operation = Object.values(state.operations).find((record) => record.operation === 'CREATE');
    assert.ok(operation);
    operation.status = 'UNKNOWN';
    operation.resultSnapshot = null;
  });
  executor.managedResources.push({
    resourceReference: 'opaque-resource-reference',
    labels: {
      runnerInstanceId: created.instanceId,
      platformInstanceId,
      creationRequestId,
      ownerUserId: userId,
      challengeId,
      attemptId,
      generation: 0,
    },
    createdAt: new Date(),
    running: false,
  });
  const restartedService = new RunnerRuntimeService(
    store,
    loadApprovedChallengeDefinitions([definition]),
    executor,
    true,
  );

  await restartedService.reconcile();
  const state = await store.read();
  assert.equal(state.instances[created.instanceId].resourceReference, 'opaque-resource-reference');
  assert.equal(Object.values(state.operations)[0].status, 'COMPLETED');
  const replay = await restartedService.createInstance(input, operationContext());
  assert.equal(replay.instanceId, created.instanceId);
  assert.equal(executor.createCalls, 1);
});

test('reconciliation removes stale generations that are not part of a pending reset', async () => {
  const { service, store, executor } = createService();
  const created = await service.createInstance(createInput(), operationContext());
  executor.managedResources.push(
    {
      resourceReference: 'stale-generation-resource',
      labels: {
        runnerInstanceId: created.instanceId,
        platformInstanceId,
        creationRequestId,
        ownerUserId: userId,
        challengeId,
        attemptId,
        generation: 1,
      },
      createdAt: new Date(),
      running: false,
    },
    {
      resourceReference: 'opaque-resource-reference',
      labels: {
        runnerInstanceId: created.instanceId,
        platformInstanceId,
        creationRequestId,
        ownerUserId: userId,
        challengeId,
        attemptId,
        generation: 0,
      },
      createdAt: new Date(),
      running: false,
    },
  );

  await service.reconcile();

  assert.deepEqual(executor.removedResourceReferences, ['stale-generation-resource']);
  assert.equal((await store.read()).instances[created.instanceId].status, 'CREATED');
});

test('destroyed-instance reconciliation refuses resources with mismatched ownership labels', async () => {
  const { service, store, executor } = createService();
  const created = await service.createInstance(createInput(), operationContext());
  await store.update((state) => {
    state.instances[created.instanceId].status = 'DESTROYED';
    state.instances[created.instanceId].resourceReference = null;
  });
  executor.managedResources.push({
    resourceReference: 'mismatched-owner-resource',
    labels: {
      runnerInstanceId: created.instanceId,
      platformInstanceId,
      creationRequestId,
      ownerUserId: '849c90ee-99cf-4fa5-9d0c-0f65382e77c5',
      challengeId,
      attemptId,
      generation: 0,
    },
    createdAt: new Date(),
    running: false,
  });

  await service.reconcile();

  assert.deepEqual(executor.removedResourceReferences, []);
});

test('reconciliation fails closed and removes both generations after an ambiguous reset', async () => {
  const { service, store, executor } = createService();
  const created = await service.createInstance(createInput(), operationContext());
  const resetKey = '9c3aa9a8-0868-4ed1-8c37-4b45c5becda3';
  const resetRequestId = '65cb3ec6-bcd3-4710-a11a-b9fcb5a2a3a8';
  await store.update((state) => {
    state.instances[created.instanceId].status = 'STOPPING';
    state.instances[created.instanceId].ready = false;
    state.operations[`${userId}:${resetKey}`] = {
      idempotencyKey: resetKey,
      requestHash: 'a'.repeat(64),
      operation: 'RESET',
      instanceId: created.instanceId,
      actorUserId: userId,
      requestId: resetRequestId,
      status: 'UNKNOWN',
      failureCode: 'OPERATION_UNKNOWN',
      resultSnapshot: null,
      updatedAt: new Date().toISOString(),
    };
  });
  const labels = {
    runnerInstanceId: created.instanceId,
    platformInstanceId,
    creationRequestId,
    ownerUserId: userId,
    challengeId,
    attemptId,
  };
  executor.managedResources.push(
    {
      resourceReference: 'opaque-resource-reference',
      labels: { ...labels, generation: 0 },
      createdAt: new Date(),
      running: false,
    },
    {
      resourceReference: 'opaque-reset-resource-reference',
      labels: { ...labels, generation: 1 },
      createdAt: new Date(),
      running: true,
    },
  );

  await service.reconcile();

  const state = await store.read();
  assert.equal(state.instances[created.instanceId].status, 'FAILED');
  assert.equal(state.instances[created.instanceId].ready, false);
  assert.equal(state.instances[created.instanceId].resourceReference, null);
  assert.equal(state.operations[`${userId}:${resetKey}`].status, 'FAILED');
  assert.deepEqual(executor.removedResourceReferences.sort(), [
    'opaque-reset-resource-reference',
    'opaque-resource-reference',
  ]);
});

test('reconciliation expires and removes workloads and cleans aged managed orphans', async () => {
  let now = new Date();
  const { service, store, executor } = createService({ now: () => now });
  const expiresAt = new Date(now.getTime() + 1000).toISOString();
  const created = await service.createInstance(createInput(expiresAt), operationContext());
  executor.managedResources.push({
    resourceReference: 'opaque-resource-reference',
    labels: {
      runnerInstanceId: created.instanceId,
      platformInstanceId,
      creationRequestId,
      ownerUserId: userId,
      challengeId,
      attemptId,
      generation: 0,
    },
    createdAt: now,
    running: false,
  });
  executor.managedResources.push({
    resourceReference: 'orphan-resource-reference',
    labels: {
      runnerInstanceId: '849c90ee-99cf-4fa5-9d0c-0f65382e77c5',
      platformInstanceId,
      creationRequestId,
      ownerUserId: userId,
      challengeId,
      attemptId,
      generation: 0,
    },
    createdAt: new Date(now.getTime() - 120_000),
    running: false,
  });
  now = new Date(now.getTime() + 2000);

  await service.reconcile(30_000);
  assert.equal((await store.read()).instances[created.instanceId].status, 'DESTROYED');
  assert.deepEqual(
    executor.removedResourceReferences.sort(),
    ['opaque-resource-reference', 'orphan-resource-reference'],
  );
});

test('reconciliation marks a missing persisted container failed instead of reporting it running', async () => {
  const { service, store } = createService();
  const created = await service.createInstance(createInput(), operationContext());
  await service.reconcile();
  const missing = (await store.read()).instances[created.instanceId];

  assert.equal(missing.status, 'FAILED');
  assert.equal(missing.ready, false);
  assert.equal(missing.resourceReference, null);
  assert.equal(missing.failureCode, 'CONTAINER_MISSING');
});

test('challenge definitions reject arbitrary or unpinned runtime inputs', () => {
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    imageDigest: 'mutable:latest',
  }]));
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    command: ['sh'],
  }]));
});

