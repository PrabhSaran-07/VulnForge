import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';

process.env.NODE_ENV = 'test';

const prisma = (await import('./prisma.js')).default;
const {
  beginRuntimeOperationAttempt,
  createRuntimeInstanceIntent,
  createRuntimeOperationIntent,
  listRecoverableRuntimeOperations,
  recordRuntimeOperationOutcome,
  reconcileRuntimeInstanceFromRunner,
  RuntimeOperationStoreError,
} = await import('./runtime-operations.js');
const {
  getOwnedChallengeRuntimeStatus,
  RuntimeUnavailableError,
} = await import('./challenge-runtime.js');

const createdInstanceIds = new Set<string>();
const createdCategoryIds = new Set<string>();
const createdChallengeIds = new Set<string>();
const createdAttemptIds = new Set<string>();
const createdUserIds = new Set<string>();

async function createFixture() {
  const suffix = randomUUID();
  const user = await prisma.user.create({
    data: {
      username: `runtime-${suffix.slice(0, 10)}`,
      email: `runtime-${suffix}@example.com`,
      passwordHash: 'runtime-test-hash',
    },
  });
  createdUserIds.add(user.id);
  const category = await prisma.category.create({
    data: {
      slug: `runtime-${suffix}`,
      name: 'Runtime tests',
      description: 'Runtime persistence test fixture.',
    },
  });
  createdCategoryIds.add(category.id);
  const challenge = await prisma.challenge.create({
    data: {
      slug: `runtime-${suffix}`,
      title: 'Runtime test challenge',
      description: 'Runtime persistence test fixture.',
      categoryId: category.id,
      difficulty: 'BEGINNER',
      points: 10,
      status: 'PUBLISHED',
    },
  });
  createdChallengeIds.add(challenge.id);
  const attempt = await prisma.challengeAttempt.create({
    data: { userId: user.id, challengeId: challenge.id },
  });
  createdAttemptIds.add(attempt.id);
  return { user, challenge, attempt };
}

function creationInput(fixture: Awaited<ReturnType<typeof createFixture>>, overrides: {
  clientIdempotencyKey?: string;
  expiresAt?: Date;
  now?: Date;
} = {}) {
  const now = overrides.now ?? new Date();
  return {
    userId: fixture.user.id,
    challengeId: fixture.challenge.id,
    attemptId: fixture.attempt.id,
    clientIdempotencyKey: overrides.clientIdempotencyKey ?? randomUUID(),
    expiresAt: overrides.expiresAt ?? new Date(now.getTime() + 10 * 60 * 1000),
    now,
  };
}

async function recordTestRunnerCreation(instanceId: string, operationId: string) {
  const completedAt = new Date();
  await prisma.runtimeOperation.update({
    where: { id: operationId },
    data: { status: 'COMPLETED', completedAt },
  });
  await prisma.challengeRuntimeInstance.update({
    where: { id: instanceId },
    data: {
      runnerIdentifier: 'test-runner',
      runnerResourceReference: randomUUID(),
    },
  });
}

afterEach(async () => {
  if (createdInstanceIds.size > 0) {
    const instanceIds = [...createdInstanceIds];
    const operations = await prisma.runtimeOperation.findMany({
      where: { instanceId: { in: instanceIds } },
      select: { id: true },
    });
    const operationIds = operations.map(({ id }) => id);
    await prisma.runtimeOperationAttempt.deleteMany({
      where: { operationId: { in: operationIds } },
    });
    await prisma.runtimeOperation.deleteMany({ where: { instanceId: { in: instanceIds } } });
    await prisma.challengeRuntimeInstance.deleteMany({ where: { id: { in: instanceIds } } });
    createdInstanceIds.clear();
  }
  if (createdAttemptIds.size > 0) {
    await prisma.challengeAttempt.deleteMany({ where: { id: { in: [...createdAttemptIds] } } });
    createdAttemptIds.clear();
  }
  if (createdChallengeIds.size > 0) {
    await prisma.challenge.deleteMany({ where: { id: { in: [...createdChallengeIds] } } });
    createdChallengeIds.clear();
  }
  if (createdCategoryIds.size > 0) {
    await prisma.category.deleteMany({ where: { id: { in: [...createdCategoryIds] } } });
    createdCategoryIds.clear();
  }
  if (createdUserIds.size > 0) {
    await prisma.user.deleteMany({ where: { id: { in: [...createdUserIds] } } });
    createdUserIds.clear();
  }
});

test('create intent is durable and a matching idempotency retry returns the same instance', async () => {
  const fixture = await createFixture();
  const input = creationInput(fixture);
  const first = await createRuntimeInstanceIntent(input);
  createdInstanceIds.add(first.instance.id);
  const retry = await createRuntimeInstanceIntent({
    ...input,
    expiresAt: new Date(input.expiresAt.getTime() + 1000),
  });

  assert.equal(first.instance.id, retry.instance.id);
  assert.equal(first.operation.id, retry.operation.id);
  assert.equal(first.instance.expiresAt.getTime(), retry.instance.expiresAt.getTime());
  assert.equal(retry.replayed, true);
  assert.equal(await prisma.challengeRuntimeInstance.count({
    where: { attemptId: fixture.attempt.id },
  }), 1);
});

test('a reused create idempotency key with a different request is rejected', async () => {
  const fixture = await createFixture();
  const input = creationInput(fixture);
  const first = await createRuntimeInstanceIntent(input);
  createdInstanceIds.add(first.instance.id);

  await assert.rejects(
    createRuntimeInstanceIntent({
      ...input,
      challengeId: randomUUID(),
    }),
    (error: unknown) => error instanceof RuntimeOperationStoreError && error.code === 'CONFLICT',
  );
  assert.equal(await prisma.challengeRuntimeInstance.count({
    where: { attemptId: fixture.attempt.id },
  }), 1);
});

test('runtime operation intents prevent duplicates and reject conflicting in-flight operations', async () => {
  const fixture = await createFixture();
  const created = await createRuntimeInstanceIntent(creationInput(fixture));
  createdInstanceIds.add(created.instance.id);
  await recordTestRunnerCreation(created.instance.id, created.operation.id);
  const operationKey = randomUUID();

  const first = await createRuntimeOperationIntent({
    instanceId: created.instance.id,
    userId: fixture.user.id,
    operation: 'START',
    clientIdempotencyKey: operationKey,
  });
  const retry = await createRuntimeOperationIntent({
    instanceId: created.instance.id,
    userId: fixture.user.id,
    operation: 'START',
    clientIdempotencyKey: operationKey,
  });
  assert.equal(first.operation.id, retry.operation.id);
  assert.equal(retry.replayed, true);

  await assert.rejects(
    createRuntimeOperationIntent({
      instanceId: created.instance.id,
      userId: fixture.user.id,
      operation: 'START',
      clientIdempotencyKey: randomUUID(),
    }),
    (error: unknown) => error instanceof RuntimeOperationStoreError && error.code === 'CONFLICT',
  );
});

test('operation retries keep their idempotency key while each attempt gets a new request ID', async () => {
  const fixture = await createFixture();
  const created = await createRuntimeInstanceIntent(creationInput(fixture));
  createdInstanceIds.add(created.instance.id);

  const firstAttempt = await beginRuntimeOperationAttempt(created.operation.id);
  await recordRuntimeOperationOutcome({
    operationId: created.operation.id,
    requestId: firstAttempt.requestId,
    status: 'UNKNOWN',
  });
  assert.equal(
    (await listRecoverableRuntimeOperations()).some(({ id }) => id === created.operation.id),
    true,
  );

  const retry = await beginRuntimeOperationAttempt(created.operation.id);
  assert.equal(retry.operation.idempotencyKey, firstAttempt.operation.idempotencyKey);
  assert.notEqual(retry.requestId, firstAttempt.requestId);
  assert.equal(retry.attempt.attemptNumber, 2);

  await recordRuntimeOperationOutcome({
    operationId: created.operation.id,
    requestId: retry.requestId,
    status: 'FAILED',
    failureCode: 'RUNNER_REJECTED',
  });
  const failedInstance = await prisma.challengeRuntimeInstance.findUniqueOrThrow({
    where: { id: created.instance.id },
  });
  assert.equal(failedInstance.status, 'FAILED');
  assert.equal(failedInstance.failureCode, 'RUNNER_REJECTED');
});

test('runtime operations enforce ownership and reset intent does not extend expiry', async () => {
  const fixture = await createFixture();
  const created = await createRuntimeInstanceIntent(creationInput(fixture));
  createdInstanceIds.add(created.instance.id);
  const otherUser = await prisma.user.create({
    data: {
      username: `runtime-${randomUUID().slice(0, 10)}`,
      email: `runtime-${randomUUID()}@example.com`,
      passwordHash: 'runtime-test-hash',
    },
  });
  createdUserIds.add(otherUser.id);

  await assert.rejects(
    createRuntimeOperationIntent({
      instanceId: created.instance.id,
      userId: otherUser.id,
      operation: 'START',
      clientIdempotencyKey: randomUUID(),
    }),
    (error: unknown) => error instanceof RuntimeOperationStoreError && error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    getOwnedChallengeRuntimeStatus(created.instance.id, otherUser.id),
    (error: unknown) => error instanceof RuntimeOperationStoreError && error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    getOwnedChallengeRuntimeStatus(created.instance.id, fixture.user.id),
    (error: unknown) => error instanceof RuntimeUnavailableError,
  );

  await prisma.challengeRuntimeInstance.update({
    where: { id: created.instance.id },
    data: { status: 'STOPPED' },
  });
  await recordTestRunnerCreation(created.instance.id, created.operation.id);
  const reset = await createRuntimeOperationIntent({
    instanceId: created.instance.id,
    userId: fixture.user.id,
    operation: 'RESET',
    clientIdempotencyKey: randomUUID(),
  });
  assert.equal(reset.operation.generation, created.instance.generation + 1);
  assert.equal(reset.instance.generation, created.instance.generation);
  assert.equal(reset.instance.expiresAt.getTime(), created.instance.expiresAt.getTime());
  assert.equal(reset.instance.status, 'STOPPING');
});

test('reconciliation cannot mark RUNNING while the runtime policy is disabled', async () => {
  const fixture = await createFixture();
  const created = await createRuntimeInstanceIntent(creationInput(fixture));
  createdInstanceIds.add(created.instance.id);
  await recordTestRunnerCreation(created.instance.id, created.operation.id);
  const runnerReference = (await prisma.challengeRuntimeInstance.findUniqueOrThrow({
    where: { id: created.instance.id },
  })).runnerResourceReference;
  assert.ok(runnerReference);
  await prisma.challengeRuntimeInstance.update({
    where: { id: created.instance.id },
    data: { status: 'STARTING' },
  });

  await assert.rejects(reconcileRuntimeInstanceFromRunner({
    instanceId: created.instance.id,
    runnerIdentifier: 'test-runner',
    snapshot: {
      instanceId: runnerReference,
      challengeId: fixture.challenge.id,
      status: 'RUNNING',
      createdAt: created.instance.createdAt,
      startedAt: new Date(),
      stoppedAt: null,
      expiresAt: created.instance.expiresAt,
      generation: 0,
      ready: true,
      failureCode: null,
    },
  }), /Challenge runtime is not enabled/);
  const current = await prisma.challengeRuntimeInstance.findUniqueOrThrow({
    where: { id: created.instance.id },
  });
  assert.equal(current.status, 'STARTING');
});
