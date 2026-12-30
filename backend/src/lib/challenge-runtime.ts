import { randomUUID } from 'node:crypto';
import {
  RuntimeOperationStatus,
  RuntimeOperationType,
  type RuntimeOperation,
} from '@prisma/client';
import { env } from '../config/env.js';
import { isRuntimeStartAllowed } from './challenge-lifecycle.js';
import {
  ChallengeRunnerError,
  HttpChallengeRunnerClient,
  type ChallengeRunnerClient,
  type RunnerInstanceSnapshot,
} from './challenge-runner.js';
import { createRunnerAuthenticationProvider } from '../runner/service-auth.js';
import {
  beginRuntimeOperationAttempt,
  completeRuntimeOperationFromRunner,
  createRuntimeInstanceIntent,
  createRuntimeOperationIntent,
  getRunnerOperationMetadata,
  loadRuntimeInstance,
  loadRuntimeOperation,
  recordRuntimeOperationOutcome,
  reconcileRuntimeInstanceFromRunner,
  RuntimeOperationStoreError,
  type RuntimeOperationIntent,
} from './runtime-operations.js';

export class RuntimeUnavailableError extends Error {
  constructor() {
    super('Challenge runtime is unavailable.');
    this.name = 'RuntimeUnavailableError';
  }
}

export class RuntimeOperationFailedError extends Error {
  constructor(readonly failureCode: string) {
    super('Challenge runtime operation failed.');
    this.name = 'RuntimeOperationFailedError';
  }
}

export const challengeRunnerClient = new HttpChallengeRunnerClient({
  baseUrl: env.VULNFORGE_CHALLENGE_RUNNER_URL,
  timeoutMs: env.VULNFORGE_CHALLENGE_RUNNER_TIMEOUT_MS,
  ...(env.VULNFORGE_CHALLENGE_RUNNER_KEY_ID && env.VULNFORGE_CHALLENGE_RUNNER_SECRET
    ? {
      authenticate: createRunnerAuthenticationProvider({
        keyId: env.VULNFORGE_CHALLENGE_RUNNER_KEY_ID,
        secret: Buffer.from(env.VULNFORGE_CHALLENGE_RUNNER_SECRET, 'base64'),
      }),
    }
    : {}),
  allowInsecureLocalhost: env.NODE_ENV === 'development',
});

function assertRuntimeAvailable(client: ChallengeRunnerClient, requiresStartPolicy: boolean): void {
  if ((requiresStartPolicy && !isRuntimeStartAllowed('isolated-challenge-runtime'))
    || !client.isConfigured()) {
    throw new RuntimeUnavailableError();
  }
}

function failureCodeFor(error: unknown): string {
  if (error instanceof ChallengeRunnerError) {
    return `RUNNER_${error.code}`;
  }
  return 'RUNNER_OUTCOME_UNKNOWN';
}

async function callRunner(
  operation: RuntimeOperation,
  instance: Awaited<ReturnType<typeof loadRuntimeOperation>>['instance'],
  requestId: string,
  client: ChallengeRunnerClient,
): Promise<RunnerInstanceSnapshot> {
  const metadata = getRunnerOperationMetadata(operation, requestId);
  switch (operation.operation) {
    case RuntimeOperationType.CREATE:
      return client.createInstance({
        ...metadata,
        creationRequestId: instance.creationRequestId,
        platformInstanceId: instance.id,
        challengeId: instance.challengeId,
        attemptId: instance.attemptId,
        expiresAt: instance.expiresAt.toISOString(),
      });
    case RuntimeOperationType.START:
    case RuntimeOperationType.STOP:
    case RuntimeOperationType.RESET:
    case RuntimeOperationType.DESTROY:
      if (!instance.runnerResourceReference) {
        throw new RuntimeUnavailableError();
      }
      if (operation.operation === RuntimeOperationType.START) {
        return client.startInstance(instance.runnerResourceReference, metadata);
      }
      if (operation.operation === RuntimeOperationType.STOP) {
        return client.stopInstance(instance.runnerResourceReference, metadata);
      }
      if (operation.operation === RuntimeOperationType.RESET) {
        return client.resetInstance(instance.runnerResourceReference, metadata);
      }
      return client.destroyInstance(instance.runnerResourceReference, metadata);
  }
}

export async function executeRuntimeOperation(
  operationId: string,
  client: ChallengeRunnerClient = challengeRunnerClient,
): Promise<RuntimeOperationIntent['instance']> {
  const existing = await loadRuntimeOperation(operationId);
  const needsEnabledRuntime = existing.operation === RuntimeOperationType.CREATE
    || existing.operation === RuntimeOperationType.START
    || existing.operation === RuntimeOperationType.RESET;
  assertRuntimeAvailable(client, needsEnabledRuntime);

  const attempt = await beginRuntimeOperationAttempt(operationId);
  try {
    const snapshot = await callRunner(
      attempt.operation,
      existing.instance,
      attempt.requestId,
      client,
    );
    return await completeRuntimeOperationFromRunner({
      operationId,
      requestId: attempt.requestId,
      runnerIdentifier: 'challenge-runner',
      snapshot,
    });
  } catch (error) {
    const status = error instanceof ChallengeRunnerError && !error.outcomeUnknown
      ? RuntimeOperationStatus.FAILED
      : RuntimeOperationStatus.UNKNOWN;
    await recordRuntimeOperationOutcome({
      operationId,
      requestId: attempt.requestId,
      status,
      ...(status === RuntimeOperationStatus.FAILED
        ? { failureCode: failureCodeFor(error) }
        : {}),
    });
    if (status === RuntimeOperationStatus.FAILED) {
      throw new RuntimeOperationFailedError(failureCodeFor(error));
    }
    throw error;
  }
}

function returnOrRun(
  intent: RuntimeOperationIntent,
  client: ChallengeRunnerClient,
): Promise<RuntimeOperationIntent> {
  if (intent.operation.status === RuntimeOperationStatus.COMPLETED) {
    return Promise.resolve(intent);
  }
  if (intent.operation.status === RuntimeOperationStatus.FAILED) {
    return Promise.reject(new RuntimeOperationFailedError(
      intent.operation.failureCode ?? 'RUNTIME_OPERATION_FAILED',
    ));
  }
  return executeRuntimeOperation(intent.operation.id, client)
    .then(async () => {
      const current = await loadRuntimeOperation(intent.operation.id);
      const { instance: currentInstance, ...operation } = current;
      return { ...intent, instance: currentInstance, operation };
    });
}

export async function createChallengeRuntimeInstance(input: {
  userId: string;
  challengeId: string;
  attemptId: string;
  clientIdempotencyKey: string;
  expiresAt?: Date;
}, client: ChallengeRunnerClient = challengeRunnerClient): Promise<RuntimeOperationIntent> {
  assertRuntimeAvailable(client, true);
  const intent = await createRuntimeInstanceIntent(input);
  return returnOrRun(intent, client);
}

export async function operateChallengeRuntimeInstance(input: {
  instanceId: string;
  userId: string;
  operation: Exclude<RuntimeOperationType, 'CREATE'>;
  clientIdempotencyKey: string;
}, client: ChallengeRunnerClient = challengeRunnerClient): Promise<RuntimeOperationIntent> {
  const needsEnabledRuntime = input.operation === RuntimeOperationType.START
    || input.operation === RuntimeOperationType.RESET;
  assertRuntimeAvailable(client, needsEnabledRuntime);
  const intent = await createRuntimeOperationIntent(input);
  return returnOrRun(intent, client);
}

export async function getOwnedChallengeRuntimeStatus(
  instanceId: string,
  userId: string,
  client: ChallengeRunnerClient = challengeRunnerClient,
) {
  const instance = await loadRuntimeInstance(instanceId);
  if (instance.userId !== userId) {
    throw new RuntimeOperationStoreError('NOT_FOUND');
  }
  assertRuntimeAvailable(client, true);
  if (!instance.runnerResourceReference) {
    throw new RuntimeUnavailableError();
  }
  const snapshot = await client.getInstanceStatus(instance.runnerResourceReference, {
    actorUserId: userId,
    requestId: randomUUID(),
    idempotencyKey: randomUUID(),
  });
  const reconciled = await reconcileRuntimeInstanceFromRunner({
    instanceId,
    runnerIdentifier: 'challenge-runner',
    snapshot,
  });
  return {
    instanceId: reconciled.id,
    status: reconciled.status,
    createdAt: reconciled.createdAt,
    startedAt: reconciled.startedAt,
    stoppedAt: reconciled.stoppedAt,
    expiresAt: reconciled.expiresAt,
    generation: reconciled.generation,
    failureCode: reconciled.failureCode,
  };
}
