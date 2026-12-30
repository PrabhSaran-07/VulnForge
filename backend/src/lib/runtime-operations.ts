import { createHash, randomUUID } from 'node:crypto';
import {
  ChallengeAttemptStatus,
  ChallengePublicationStatus,
  Prisma,
  RuntimeOperationStatus,
  RuntimeOperationType,
  type ChallengeRuntimeInstance,
  type RuntimeOperation,
  type RuntimeOperationAttempt,
} from '@prisma/client';
import prisma from './prisma.js';
import {
  getRuntimeDefinition,
  transitionRuntimeInstance,
  completeRuntimeReset,
  type ChallengeInstance,
  type ChallengeInstanceState,
} from './challenge-lifecycle.js';
import type { RunnerInstanceSnapshot } from './challenge-runner.js';

const maximumLifetimeMs = (getRuntimeDefinition('isolated-challenge-runtime')?.maxLifetimeSeconds ?? 0) * 1000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RuntimeOperationIntent = {
  instance: ChallengeRuntimeInstance;
  operation: RuntimeOperation;
  replayed: boolean;
};

export type RuntimeAttemptIntent = {
  operation: RuntimeOperation;
  attempt: RuntimeOperationAttempt;
  requestId: string;
};

export class RuntimeOperationStoreError extends Error {
  constructor(
    readonly code: 'INVALID' | 'NOT_FOUND' | 'CONFLICT' | 'INVALID_STATE' | 'TERMINAL',
  ) {
    super(code);
    this.name = 'RuntimeOperationStoreError';
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function validateUuid(value: string): void {
  if (!uuidPattern.test(value)) {
    throw new RuntimeOperationStoreError('INVALID');
  }
}

function asLifecycleInstance(instance: ChallengeRuntimeInstance): ChallengeInstance {
  return {
    id: instance.id,
    ownerUserId: instance.userId,
    runtimeId: 'isolated-challenge-runtime',
    state: instance.status as ChallengeInstanceState,
    createdAt: instance.createdAt,
    startedAt: instance.startedAt,
    stoppedAt: instance.stoppedAt,
    failureCode: instance.failureCode,
    expiresAt: instance.expiresAt,
    generation: instance.generation,
  };
}

function operationRequestHash(
  operation: RuntimeOperationType,
  instanceId: string,
  userId: string,
  generation: number,
): string {
  return hash(JSON.stringify({ operation, instanceId, userId, generation }));
}

function asStoreError(error: unknown): never {
  if (error instanceof RuntimeOperationStoreError) {
    throw error;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    throw new RuntimeOperationStoreError('CONFLICT');
  }
  throw error;
}

export async function createRuntimeInstanceIntent(input: {
  userId: string;
  challengeId: string;
  attemptId: string;
  clientIdempotencyKey: string;
  expiresAt?: Date;
  now?: Date;
}): Promise<RuntimeOperationIntent> {
  validateUuid(input.userId);
  validateUuid(input.challengeId);
  validateUuid(input.attemptId);
  validateUuid(input.clientIdempotencyKey);
  const now = input.now ?? new Date();
  const clientKeyHash = hash(input.clientIdempotencyKey);
  const requestHash = hash(JSON.stringify({
    userId: input.userId,
    challengeId: input.challengeId,
    attemptId: input.attemptId,
  }));

  const findReplay = async () => {
    const previous = await prisma.runtimeOperation.findFirst({
      where: {
        requesterUserId: input.userId,
        clientIdempotencyKeyHash: clientKeyHash,
      },
      include: { instance: true },
    });
    if (!previous) {
      return null;
    }
    if (previous.operation !== RuntimeOperationType.CREATE
      || previous.requestHash !== requestHash
      || previous.instance.userId !== input.userId
      || previous.instance.challengeId !== input.challengeId
      || previous.instance.attemptId !== input.attemptId) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }
    return {
      instance: previous.instance,
      operation: previous,
      replayed: true,
    };
  };

  const replay = await findReplay();
  if (replay) {
    return replay;
  }

  const expiresAt = input.expiresAt ?? new Date(now.getTime() + maximumLifetimeMs);
  if (!Number.isFinite(expiresAt.getTime())
    || expiresAt <= now
    || expiresAt.getTime() > now.getTime() + maximumLifetimeMs) {
    throw new RuntimeOperationStoreError('INVALID');
  }

  try {
    return await prisma.$transaction(async (transaction) => {
      const attempt = await transaction.challengeAttempt.findFirst({
        where: {
          id: input.attemptId,
          userId: input.userId,
          challengeId: input.challengeId,
          status: ChallengeAttemptStatus.ACTIVE,
          challenge: {
            is: {
              status: ChallengePublicationStatus.PUBLISHED,
              AND: [
                { OR: [{ availableFrom: null }, { availableFrom: { lte: now } }] },
                { OR: [{ availableUntil: null }, { availableUntil: { gt: now } }] },
              ],
            },
          },
        },
        select: { id: true },
      });
      if (!attempt) {
        throw new RuntimeOperationStoreError('NOT_FOUND');
      }

      const instance = await transaction.challengeRuntimeInstance.create({
        data: {
          id: randomUUID(),
          creationRequestId: randomUUID(),
          userId: input.userId,
          challengeId: input.challengeId,
          attemptId: input.attemptId,
          status: 'CREATED',
          expiresAt,
        },
      });
      const operation = await transaction.runtimeOperation.create({
        data: {
          id: randomUUID(),
          instanceId: instance.id,
          operation: RuntimeOperationType.CREATE,
          status: RuntimeOperationStatus.PENDING,
          idempotencyKey: randomUUID(),
          clientIdempotencyKeyHash: clientKeyHash,
          requestHash,
          generation: instance.generation,
          requesterUserId: input.userId,
        },
      });
      return { instance, operation, replayed: false };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const concurrentReplay = await findReplay();
      if (concurrentReplay) {
        return concurrentReplay;
      }
    }
    return asStoreError(error);
  }
}

export async function createRuntimeOperationIntent(input: {
  instanceId: string;
  userId: string;
  operation: Exclude<RuntimeOperationType, 'CREATE'>;
  clientIdempotencyKey: string;
  now?: Date;
}): Promise<RuntimeOperationIntent> {
  validateUuid(input.instanceId);
  validateUuid(input.userId);
  validateUuid(input.clientIdempotencyKey);
  const now = input.now ?? new Date();
  const clientKeyHash = hash(input.clientIdempotencyKey);

  try {
    return await prisma.$transaction(async (transaction) => {
      const previous = await transaction.runtimeOperation.findFirst({
        where: {
          requesterUserId: input.userId,
          clientIdempotencyKeyHash: clientKeyHash,
        },
        include: { instance: true },
      });
      if (previous) {
        const expectedHash = operationRequestHash(
          input.operation,
          input.instanceId,
          input.userId,
          previous.generation,
        );
        if (previous.operation !== input.operation
          || previous.instanceId !== input.instanceId
          || previous.requestHash !== expectedHash) {
          throw new RuntimeOperationStoreError('CONFLICT');
        }
        return { instance: previous.instance, operation: previous, replayed: true };
      }

      await transaction.$queryRaw(
        Prisma.sql`SELECT "id" FROM "challenge_runtime_instances" WHERE "id" = ${input.instanceId}::uuid FOR UPDATE`,
      );
      const concurrentDuplicate = await transaction.runtimeOperation.findFirst({
        where: {
          requesterUserId: input.userId,
          clientIdempotencyKeyHash: clientKeyHash,
        },
        include: { instance: true },
      });
      if (concurrentDuplicate) {
        const expectedHash = operationRequestHash(
          input.operation,
          input.instanceId,
          input.userId,
          concurrentDuplicate.generation,
        );
        if (concurrentDuplicate.operation !== input.operation
          || concurrentDuplicate.instanceId !== input.instanceId
          || concurrentDuplicate.requestHash !== expectedHash) {
          throw new RuntimeOperationStoreError('CONFLICT');
        }
        return {
          instance: concurrentDuplicate.instance,
          operation: concurrentDuplicate,
          replayed: true,
        };
      }
      const instance = await transaction.challengeRuntimeInstance.findUnique({
        where: { id: input.instanceId },
      });
      if (!instance || instance.userId !== input.userId) {
        throw new RuntimeOperationStoreError('NOT_FOUND');
      }
      if (instance.expiresAt <= now && input.operation !== RuntimeOperationType.DESTROY) {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }
      if (instance.status === 'DESTROYED') {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }
      if (!instance.runnerResourceReference && input.operation !== RuntimeOperationType.DESTROY) {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }

      const allowedState = {
        START: instance.status === 'CREATED' || instance.status === 'STOPPED',
        STOP: instance.status === 'STARTING' || instance.status === 'RUNNING',
        RESET: instance.status === 'RUNNING' || instance.status === 'STOPPED',
        DESTROY: true,
      }[input.operation];
      if (!allowedState) {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }
      if (input.operation === RuntimeOperationType.START
        || input.operation === RuntimeOperationType.RESET) {
        const activeAttempt = await transaction.challengeAttempt.findFirst({
          where: {
            id: instance.attemptId,
            userId: input.userId,
            challengeId: instance.challengeId,
            status: ChallengeAttemptStatus.ACTIVE,
            challenge: {
              is: {
                status: ChallengePublicationStatus.PUBLISHED,
                AND: [
                  { OR: [{ availableFrom: null }, { availableFrom: { lte: now } }] },
                  { OR: [{ availableUntil: null }, { availableUntil: { gt: now } }] },
                ],
              },
            },
          },
          select: { id: true },
        });
        if (!activeAttempt) {
          throw new RuntimeOperationStoreError('INVALID_STATE');
        }
      }

      const activeOperation = await transaction.runtimeOperation.findFirst({
        where: {
          instanceId: instance.id,
          status: { in: [RuntimeOperationStatus.PENDING, RuntimeOperationStatus.UNKNOWN] },
        },
      });
      if (activeOperation) {
        throw new RuntimeOperationStoreError('CONFLICT');
      }

      const generation = input.operation === RuntimeOperationType.RESET
        ? instance.generation + 1
        : instance.generation;
      const requestHash = operationRequestHash(input.operation, instance.id, input.userId, generation);

      if (input.operation === RuntimeOperationType.STOP
        || input.operation === RuntimeOperationType.RESET
        || input.operation === RuntimeOperationType.DESTROY) {
        if (input.operation === RuntimeOperationType.DESTROY && instance.expiresAt <= now) {
          if (instance.status !== 'EXPIRED') {
            const expired = transitionRuntimeInstance(
              asLifecycleInstance(instance),
              'EXPIRED',
              null,
              { accessRevoked: true },
              now,
            );
            await transaction.challengeRuntimeInstance.update({
              where: { id: instance.id },
              data: { status: expired.state },
            });
            instance.status = expired.state;
          }
        } else if (instance.status !== 'STOPPING') {
          const stopping = transitionRuntimeInstance(
            asLifecycleInstance(instance),
            'STOPPING',
            input.userId,
            { accessRevoked: true },
            now,
          );
          await transaction.challengeRuntimeInstance.update({
            where: { id: instance.id },
            data: { status: stopping.state, failureCode: null },
          });
          instance.status = stopping.state;
        }
      }

      const operation = await transaction.runtimeOperation.create({
        data: {
          instanceId: instance.id,
          operation: input.operation,
          status: RuntimeOperationStatus.PENDING,
          idempotencyKey: randomUUID(),
          clientIdempotencyKeyHash: clientKeyHash,
          requestHash,
          generation,
          requesterUserId: input.userId,
        },
      });
      const updatedInstance = await transaction.challengeRuntimeInstance.findUniqueOrThrow({
        where: { id: instance.id },
      });
      return { instance: updatedInstance, operation, replayed: false };
    });
  } catch (error) {
    return asStoreError(error);
  }
}

export async function beginRuntimeOperationAttempt(operationId: string): Promise<RuntimeAttemptIntent> {
  validateUuid(operationId);
  try {
    return await prisma.$transaction(async (transaction) => {
      const operation = await transaction.runtimeOperation.findUnique({
        where: { id: operationId },
        include: { attempts: { orderBy: { attemptNumber: 'desc' }, take: 1 } },
      });
      if (!operation) {
        throw new RuntimeOperationStoreError('NOT_FOUND');
      }
      if (operation.status === RuntimeOperationStatus.COMPLETED
        || operation.status === RuntimeOperationStatus.FAILED) {
        throw new RuntimeOperationStoreError('TERMINAL');
      }

      const previousAttempt = operation.attempts[0];
      if (previousAttempt?.status === RuntimeOperationStatus.PENDING) {
        await transaction.runtimeOperationAttempt.update({
          where: { id: previousAttempt.id },
          data: { status: RuntimeOperationStatus.UNKNOWN },
        });
      }
      const attempt = await transaction.runtimeOperationAttempt.create({
        data: {
          operationId: operation.id,
          requestId: randomUUID(),
          attemptNumber: (previousAttempt?.attemptNumber ?? 0) + 1,
          status: RuntimeOperationStatus.PENDING,
        },
      });
      const updatedOperation = await transaction.runtimeOperation.update({
        where: { id: operation.id },
        data: { status: RuntimeOperationStatus.PENDING },
      });
      return { operation: updatedOperation, attempt, requestId: attempt.requestId };
    });
  } catch (error) {
    return asStoreError(error);
  }
}

export async function recordRuntimeOperationOutcome(input: {
  operationId: string;
  requestId: string;
  status: RuntimeOperationStatus;
  failureCode?: string;
  now?: Date;
}): Promise<void> {
  validateUuid(input.operationId);
  validateUuid(input.requestId);
  if (input.status === RuntimeOperationStatus.PENDING
    || input.status === RuntimeOperationStatus.COMPLETED) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  if (input.status === RuntimeOperationStatus.FAILED
    && !/^[A-Z0-9_]{1,100}$/.test(input.failureCode ?? '')) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  const now = input.now ?? new Date();
  await prisma.$transaction(async (transaction) => {
    const attempt = await transaction.runtimeOperationAttempt.findUnique({
      where: { requestId: input.requestId },
    });
    if (!attempt || attempt.operationId !== input.operationId) {
      throw new RuntimeOperationStoreError('NOT_FOUND');
    }
    if (attempt.status !== RuntimeOperationStatus.PENDING) {
      throw new RuntimeOperationStoreError('TERMINAL');
    }
    const operation = await transaction.runtimeOperation.findUnique({
      where: { id: input.operationId },
      include: { instance: true },
    });
    if (!operation) {
      throw new RuntimeOperationStoreError('NOT_FOUND');
    }
    const terminal = input.status === RuntimeOperationStatus.COMPLETED
      || input.status === RuntimeOperationStatus.FAILED;
    await transaction.runtimeOperationAttempt.update({
      where: { id: attempt.id },
      data: {
        status: input.status,
        failureCode: input.failureCode ?? null,
        ...(terminal ? { finishedAt: now } : {}),
      },
    });
    await transaction.runtimeOperation.update({
      where: { id: input.operationId },
      data: {
        status: input.status,
        failureCode: input.failureCode ?? null,
        ...(terminal ? { completedAt: now } : { completedAt: null }),
      },
    });
    if (input.status === RuntimeOperationStatus.FAILED
      && operation.instance.status !== 'FAILED'
      && operation.instance.status !== 'EXPIRED'
      && operation.instance.status !== 'DESTROYED') {
      const failed = transitionRuntimeInstance(
        asLifecycleInstance(operation.instance),
        'FAILED',
        null,
        { failureCode: input.failureCode },
        now,
      );
      await transaction.challengeRuntimeInstance.update({
        where: { id: operation.instanceId },
        data: { status: failed.state, failureCode: failed.failureCode },
      });
    }
  });
}

export async function loadRuntimeOperation(operationId: string) {
  validateUuid(operationId);
  const operation = await prisma.runtimeOperation.findUnique({
    where: { id: operationId },
    include: { instance: true },
  });
  if (!operation) {
    throw new RuntimeOperationStoreError('NOT_FOUND');
  }
  return operation;
}

export async function loadRuntimeInstance(instanceId: string): Promise<ChallengeRuntimeInstance> {
  validateUuid(instanceId);
  const instance = await prisma.challengeRuntimeInstance.findUnique({
    where: { id: instanceId },
  });
  if (!instance) {
    throw new RuntimeOperationStoreError('NOT_FOUND');
  }
  return instance;
}

export async function reconcileRuntimeInstanceFromRunner(input: {
  instanceId: string;
  runnerIdentifier: string;
  snapshot: RunnerInstanceSnapshot;
  now?: Date;
}): Promise<ChallengeRuntimeInstance> {
  validateUuid(input.instanceId);
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.runnerIdentifier)) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  const now = input.now ?? new Date();
  return prisma.$transaction(async (transaction) => {
    const instance = await transaction.challengeRuntimeInstance.findUnique({
      where: { id: input.instanceId },
    });
    if (!instance) {
      throw new RuntimeOperationStoreError('NOT_FOUND');
    }
    if (instance.runnerIdentifier !== input.runnerIdentifier
      || instance.runnerResourceReference !== input.snapshot.instanceId
      || instance.challengeId !== input.snapshot.challengeId
      || instance.expiresAt.getTime() !== input.snapshot.expiresAt.getTime()
      || instance.generation !== input.snapshot.generation) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }

    let updated = asLifecycleInstance(instance);
    if (instance.expiresAt <= now && instance.status !== 'EXPIRED' && instance.status !== 'DESTROYED') {
      updated = transitionRuntimeInstance(
        updated,
        'EXPIRED',
        null,
        { accessRevoked: true },
        now,
      );
    } else if (input.snapshot.status === 'FAILED') {
      if (!input.snapshot.failureCode) {
        throw new RuntimeOperationStoreError('INVALID');
      }
      if (updated.state !== 'FAILED') {
        updated = transitionRuntimeInstance(
          updated,
          'FAILED',
          null,
          { failureCode: input.snapshot.failureCode },
          now,
        );
      }
    } else if (input.snapshot.status === 'EXPIRED') {
      if (instance.expiresAt > now) {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }
      if (updated.state !== 'EXPIRED') {
        updated = transitionRuntimeInstance(
          updated,
          'EXPIRED',
          null,
          { accessRevoked: true },
          now,
        );
      }
    } else if (input.snapshot.status === 'STOPPING') {
      if (updated.state !== 'STOPPING') {
        updated = transitionRuntimeInstance(
          updated,
          'STOPPING',
          instance.userId,
          { accessRevoked: true },
          now,
        );
      }
    } else if (input.snapshot.status === 'STOPPED') {
      if (updated.state !== 'STOPPING') {
        updated = transitionRuntimeInstance(
          updated,
          'STOPPING',
          instance.userId,
          { accessRevoked: true },
          now,
        );
      }
      updated = transitionRuntimeInstance(
        updated,
        'STOPPED',
        instance.userId,
        { runnerConfirmed: true },
        now,
      );
    } else if (input.snapshot.status === 'DESTROYED') {
      if (updated.state === 'RUNNING' || updated.state === 'STARTING' || updated.state === 'CREATED') {
        updated = transitionRuntimeInstance(
          updated,
          'STOPPING',
          instance.userId,
          { accessRevoked: true },
          now,
        );
      }
      if (updated.state !== 'DESTROYED') {
        updated = transitionRuntimeInstance(
          updated,
          'DESTROYED',
          null,
          { runnerConfirmed: true, resourceRemoved: true },
          now,
        );
      }
    } else if (input.snapshot.status === 'RUNNING') {
      if (!input.snapshot.ready) {
        throw new RuntimeOperationStoreError('INVALID_STATE');
      }
      if (updated.state !== 'RUNNING') {
        updated = transitionRuntimeInstance(
          updated,
          'RUNNING',
          instance.userId,
          { runnerConfirmed: true, readinessVerified: true },
          now,
        );
      }
    } else if (input.snapshot.status === 'STARTING') {
      if (updated.state !== 'STARTING') {
        updated = transitionRuntimeInstance(
          updated,
          'STARTING',
          instance.userId,
          { runnerConfirmed: true },
          now,
        );
      }
    } else if (updated.state !== 'CREATED') {
      throw new RuntimeOperationStoreError('INVALID_STATE');
    }

    return transaction.challengeRuntimeInstance.update({
      where: { id: input.instanceId },
      data: {
        status: updated.state,
        startedAt: updated.startedAt ?? null,
        stoppedAt: updated.stoppedAt ?? null,
        failureCode: updated.failureCode ?? null,
        lastReconciledAt: now,
      },
    });
  });
}

export async function completeRuntimeOperationFromRunner(input: {
  operationId: string;
  requestId: string;
  runnerIdentifier: string;
  snapshot: RunnerInstanceSnapshot;
  now?: Date;
}): Promise<ChallengeRuntimeInstance> {
  validateUuid(input.operationId);
  validateUuid(input.requestId);
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.runnerIdentifier)) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  const now = input.now ?? new Date();

  return prisma.$transaction(async (transaction) => {
    const attempt = await transaction.runtimeOperationAttempt.findUnique({
      where: { requestId: input.requestId },
    });
    const operation = await transaction.runtimeOperation.findUnique({
      where: { id: input.operationId },
      include: { instance: true },
    });
    if (!attempt || attempt.operationId !== input.operationId || !operation) {
      throw new RuntimeOperationStoreError('NOT_FOUND');
    }
    if (attempt.status !== RuntimeOperationStatus.PENDING
      || operation.status !== RuntimeOperationStatus.PENDING) {
      throw new RuntimeOperationStoreError('TERMINAL');
    }
    if (operation.instance.runnerResourceReference
      && operation.instance.runnerResourceReference !== input.snapshot.instanceId) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }
    if (operation.instance.runnerIdentifier
      && operation.instance.runnerIdentifier !== input.runnerIdentifier) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }
    if (operation.instance.challengeId !== input.snapshot.challengeId) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }
    if (input.snapshot.expiresAt.getTime() !== operation.instance.expiresAt.getTime()) {
      throw new RuntimeOperationStoreError('CONFLICT');
    }

    let updated = asLifecycleInstance(operation.instance);
    let completionStatus: RuntimeOperationStatus = RuntimeOperationStatus.COMPLETED;
    let operationFailureCode: string | null = null;
    if (input.snapshot.status === 'FAILED') {
      if (!input.snapshot.failureCode) {
        throw new RuntimeOperationStoreError('INVALID');
      }
      updated = transitionRuntimeInstance(
        updated,
        'FAILED',
        null,
        { failureCode: input.snapshot.failureCode },
        now,
      );
      completionStatus = RuntimeOperationStatus.FAILED;
      operationFailureCode = input.snapshot.failureCode;
    } else {
      switch (operation.operation) {
        case RuntimeOperationType.CREATE:
          if (input.snapshot.status !== 'CREATED' || input.snapshot.generation !== 0) {
            throw new RuntimeOperationStoreError('INVALID_STATE');
          }
          break;
        case RuntimeOperationType.START:
          if (input.snapshot.generation !== operation.instance.generation
            || (input.snapshot.status !== 'STARTING' && input.snapshot.status !== 'RUNNING')) {
            throw new RuntimeOperationStoreError('INVALID_STATE');
          }
          if (input.snapshot.status === 'STARTING') {
            updated = transitionRuntimeInstance(
              updated,
              'STARTING',
              operation.instance.userId,
              { runnerConfirmed: true },
              now,
            );
          } else {
            if (!input.snapshot.ready) {
              throw new RuntimeOperationStoreError('INVALID_STATE');
            }
            if (updated.state !== 'STARTING') {
              updated = transitionRuntimeInstance(
                updated,
                'STARTING',
                operation.instance.userId,
                { runnerConfirmed: true },
                now,
              );
            }
            updated = transitionRuntimeInstance(
              updated,
              'RUNNING',
              operation.instance.userId,
              { runnerConfirmed: true, readinessVerified: true },
              now,
            );
          }
          break;
        case RuntimeOperationType.STOP:
          if (input.snapshot.generation !== operation.instance.generation
            || (input.snapshot.status !== 'STOPPING' && input.snapshot.status !== 'STOPPED')) {
            throw new RuntimeOperationStoreError('INVALID_STATE');
          }
          if (input.snapshot.status === 'STOPPED') {
            updated = transitionRuntimeInstance(
              updated,
              'STOPPED',
              operation.instance.userId,
              { runnerConfirmed: true },
              now,
            );
          }
          break;
        case RuntimeOperationType.RESET:
          if (input.snapshot.generation !== operation.generation
            || (input.snapshot.status !== 'STARTING' && input.snapshot.status !== 'RUNNING')) {
            throw new RuntimeOperationStoreError('INVALID_STATE');
          }
          updated = completeRuntimeReset(
            updated,
            operation.instance.userId,
            { runnerConfirmed: true, resourceRemoved: true },
            now,
          );
          if (input.snapshot.status === 'RUNNING') {
            if (!input.snapshot.ready) {
              throw new RuntimeOperationStoreError('INVALID_STATE');
            }
            updated = transitionRuntimeInstance(
              updated,
              'RUNNING',
              operation.instance.userId,
              { runnerConfirmed: true, readinessVerified: true },
              now,
            );
          }
          break;
        case RuntimeOperationType.DESTROY:
          if (input.snapshot.status === 'STOPPING') {
            if (updated.state !== 'STOPPING' && updated.state !== 'EXPIRED') {
              updated = transitionRuntimeInstance(
                updated,
                'STOPPING',
                operation.instance.userId,
                { accessRevoked: true },
                now,
              );
            }
            break;
          }
          if (input.snapshot.status !== 'DESTROYED') {
            throw new RuntimeOperationStoreError('INVALID_STATE');
          }
          updated = transitionRuntimeInstance(
            updated,
            'DESTROYED',
            null,
            { runnerConfirmed: true, resourceRemoved: true },
            now,
          );
          break;
      }
    }

    const instance = await transaction.challengeRuntimeInstance.update({
      where: { id: operation.instanceId },
      data: {
        status: updated.state,
        startedAt: updated.startedAt ?? null,
        stoppedAt: updated.stoppedAt ?? null,
        generation: updated.generation,
        failureCode: updated.failureCode ?? null,
        runnerIdentifier: input.runnerIdentifier,
        runnerResourceReference: input.snapshot.instanceId,
        lastReconciledAt: now,
      },
    });
    await transaction.runtimeOperationAttempt.update({
      where: { id: attempt.id },
      data: {
        status: completionStatus,
        finishedAt: now,
        failureCode: operationFailureCode,
      },
    });
    await transaction.runtimeOperation.update({
      where: { id: operation.id },
      data: {
        status: completionStatus,
        completedAt: now,
        failureCode: operationFailureCode,
      },
    });
    return instance;
  });
}

export async function listRecoverableRuntimeOperations(limit = 100): Promise<RuntimeOperation[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  return prisma.runtimeOperation.findMany({
    where: { status: { in: [RuntimeOperationStatus.PENDING, RuntimeOperationStatus.UNKNOWN] } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
}

export async function listRuntimeInstancesForReconciliation(limit = 100): Promise<ChallengeRuntimeInstance[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  return prisma.challengeRuntimeInstance.findMany({
    where: { status: { notIn: ['DESTROYED'] } },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });
}

export async function markRuntimeInstanceReconciled(
  instanceId: string,
  now = new Date(),
): Promise<void> {
  validateUuid(instanceId);
  await prisma.challengeRuntimeInstance.update({
    where: { id: instanceId },
    data: { lastReconciledAt: now },
  });
}

export function getRunnerOperationMetadata(
  operation: RuntimeOperation,
  requestId: string,
): {
  requestId: string;
  idempotencyKey: string;
  actorUserId: string;
} {
  if (!operation.requesterUserId) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  return {
    requestId,
    idempotencyKey: operation.idempotencyKey,
    actorUserId: operation.requesterUserId,
  };
}

export function validateRunnerResourceReference(
  reference: string,
): string {
  if (reference.length > 255 || !/^[A-Za-z0-9_-]+$/.test(reference)) {
    throw new RuntimeOperationStoreError('INVALID');
  }
  return reference;
}
