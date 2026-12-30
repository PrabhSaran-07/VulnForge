import { createHash, randomUUID } from 'node:crypto';
import { runnerAuditRecord } from './audit.js';
import type { RunnerInstanceSnapshot } from '../lib/challenge-runner.js';
import type { ApprovedChallengeDefinition } from './definitions.js';
import type {
  RunnerInstanceRecord,
  RunnerOperationRecord,
  RunnerOperationResult,
  RunnerStore,
  RunnerStoreState,
} from './store.js';

export type RunnerOperationContext = {
  actorUserId: string;
  requestId: string;
  idempotencyKey: string;
};

export type ReadinessEvidence = {
  runtimeStarted: boolean;
  serviceListening: boolean;
  challengeHealthCheckPassed: boolean;
  checkedAt: Date;
};

export type RunnerExecutorInstanceIdentity = Pick<
  RunnerInstanceRecord,
  'instanceId' | 'platformInstanceId' | 'creationRequestId' | 'ownerUserId'
    | 'challengeId' | 'attemptId' | 'generation'
>;

export type ManagedRunnerResource = {
  resourceReference: string;
  labels: {
    runnerInstanceId: string | null;
    platformInstanceId: string | null;
    creationRequestId: string | null;
    ownerUserId: string | null;
    challengeId: string | null;
    attemptId: string | null;
    generation: number | null;
  };
  createdAt: Date;
  running: boolean;
};

export interface RunnerRuntimeExecutor {
  create(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ resourceReference: string }>;
  start(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<ReadinessEvidence>;
  getStatus(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    signal: AbortSignal,
  ): Promise<{ runtimeRunning: boolean; readiness: ReadinessEvidence | null }>;
  stop(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ stopped: boolean }>;
  reset(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ resourceReference: string; previousResourceRemoved: boolean; readiness: ReadinessEvidence }>;
  destroy(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ removed: boolean }>;
  listManagedResources(signal?: AbortSignal): Promise<ManagedRunnerResource[]>;
  removeManagedResource(
    resourceReference: string,
    instance: RunnerExecutorInstanceIdentity,
  ): Promise<void>;
}

export class RunnerServiceError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'INVALID_STATE'
      | 'RUNTIME_DISABLED'
      | 'DEFINITION_UNAVAILABLE'
      | 'EXECUTOR_UNAVAILABLE'
      | 'OPERATION_UNKNOWN'
      | 'OPERATION_FAILED',
    readonly outcomeUnknown = false,
  ) {
    super(code);
    this.name = 'RunnerServiceError';
  }
}

export class DisabledRunnerExecutor implements RunnerRuntimeExecutor {
  private unavailable(): never {
    throw new RunnerServiceError('EXECUTOR_UNAVAILABLE');
  }

  create(): Promise<{ resourceReference: string }> {
    return Promise.reject(this.unavailable());
  }

  start(): Promise<ReadinessEvidence> {
    return Promise.reject(this.unavailable());
  }

  getStatus(): Promise<{ runtimeRunning: boolean; readiness: ReadinessEvidence | null }> {
    return Promise.reject(this.unavailable());
  }

  stop(): Promise<{ stopped: boolean }> {
    return Promise.reject(this.unavailable());
  }

  reset(): Promise<{
    resourceReference: string;
    previousResourceRemoved: boolean;
    readiness: ReadinessEvidence;
  }> {
    return Promise.reject(this.unavailable());
  }

  destroy(): Promise<{ removed: boolean }> {
    return Promise.reject(this.unavailable());
  }

  listManagedResources(): Promise<ManagedRunnerResource[]> {
    return Promise.reject(this.unavailable());
  }

  removeManagedResource(): Promise<void> {
    return Promise.reject(this.unavailable());
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failureCodePattern = /^[A-Z0-9_]{1,100}$/;

function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function operationKey(actorUserId: string, idempotencyKey: string): string {
  return `${actorUserId}:${idempotencyKey}`;
}

function snapshot(instance: RunnerInstanceRecord): RunnerInstanceSnapshot {
  return {
    instanceId: instance.instanceId,
    challengeId: instance.challengeId,
    status: instance.status,
    createdAt: new Date(instance.createdAt),
    startedAt: instance.startedAt ? new Date(instance.startedAt) : null,
    stoppedAt: instance.stoppedAt ? new Date(instance.stoppedAt) : null,
    expiresAt: new Date(instance.expiresAt),
    generation: instance.generation,
    ready: instance.ready,
    failureCode: instance.failureCode,
  };
}

function storedResult(instance: RunnerInstanceRecord): RunnerOperationResult {
  return {
    instanceId: instance.instanceId,
    challengeId: instance.challengeId,
    status: instance.status,
    createdAt: instance.createdAt,
    startedAt: instance.startedAt,
    stoppedAt: instance.stoppedAt,
    expiresAt: instance.expiresAt,
    generation: instance.generation,
    ready: instance.ready,
    failureCode: instance.failureCode,
  };
}

function snapshotFromStoredResult(result: RunnerOperationResult): RunnerInstanceSnapshot {
  return {
    instanceId: result.instanceId,
    challengeId: result.challengeId,
    status: result.status,
    createdAt: new Date(result.createdAt),
    startedAt: result.startedAt ? new Date(result.startedAt) : null,
    stoppedAt: result.stoppedAt ? new Date(result.stoppedAt) : null,
    expiresAt: new Date(result.expiresAt),
    generation: result.generation,
    ready: result.ready,
    failureCode: result.failureCode,
  };
}

function validateContext(context: RunnerOperationContext): void {
  if (!uuidPattern.test(context.actorUserId)
    || !uuidPattern.test(context.requestId)
    || !uuidPattern.test(context.idempotencyKey)) {
    throw new RunnerServiceError('CONFLICT');
  }
}

function requireDefinition(
  definitions: ReadonlyMap<string, ApprovedChallengeDefinition>,
  challengeId: string,
): ApprovedChallengeDefinition {
  const definition = definitions.get(challengeId);
  if (!definition || !definition.enabled) {
    throw new RunnerServiceError('DEFINITION_UNAVAILABLE');
  }
  return definition;
}

function assertReadiness(
  evidence: ReadinessEvidence,
  startupBeganAt: Date,
  timeoutMs: number,
  now: Date,
): void {
  if (!evidence
    || typeof evidence !== 'object'
    || !(evidence.checkedAt instanceof Date)
    || evidence.runtimeStarted !== true
    || evidence.serviceListening !== true
    || evidence.challengeHealthCheckPassed !== true
    || !Number.isFinite(evidence.checkedAt.getTime())
    || evidence.checkedAt < startupBeganAt
    || evidence.checkedAt > now
    || evidence.checkedAt.getTime() - startupBeganAt.getTime() > timeoutMs
    || now.getTime() - startupBeganAt.getTime() > timeoutMs) {
    throw new RunnerServiceError('OPERATION_FAILED');
  }
}

function hasCurrentReadiness(
  evidence: ReadinessEvidence | null,
  now: Date,
  maximumAgeMs: number,
): evidence is ReadinessEvidence {
  return evidence !== null
    && typeof evidence === 'object'
    && evidence.checkedAt instanceof Date
    && evidence.runtimeStarted === true
    && evidence.serviceListening === true
    && evidence.challengeHealthCheckPassed === true
    && Number.isFinite(evidence.checkedAt.getTime())
    && evidence.checkedAt <= now
    && now.getTime() - evidence.checkedAt.getTime() <= maximumAgeMs;
}

function resourceLabelsMatch(
  resource: ManagedRunnerResource,
  instance: RunnerInstanceRecord,
  generation: number,
): boolean {
  return resource.labels.runnerInstanceId === instance.instanceId
    && resource.labels.platformInstanceId === instance.platformInstanceId
    && resource.labels.creationRequestId === instance.creationRequestId
    && resource.labels.ownerUserId === instance.ownerUserId
    && resource.labels.challengeId === instance.challengeId
    && resource.labels.attemptId === instance.attemptId
    && resource.labels.generation === generation;
}

function executorIdentity(instance: RunnerInstanceRecord): RunnerExecutorInstanceIdentity {
  return {
    instanceId: instance.instanceId,
    platformInstanceId: instance.platformInstanceId,
    creationRequestId: instance.creationRequestId,
    ownerUserId: instance.ownerUserId,
    challengeId: instance.challengeId,
    attemptId: instance.attemptId,
    generation: instance.generation,
  };
}

function executorIdentityFromResource(
  resource: ManagedRunnerResource,
): RunnerExecutorInstanceIdentity | null {
  const { labels } = resource;
  const generation = labels.generation;
  if (!labels.runnerInstanceId
    || !labels.platformInstanceId
    || !labels.creationRequestId
    || !labels.ownerUserId
    || !labels.challengeId
    || !labels.attemptId
    || generation === null
    || !Number.isSafeInteger(generation)
    || generation < 0
    || ![
      labels.runnerInstanceId,
      labels.platformInstanceId,
      labels.creationRequestId,
      labels.ownerUserId,
      labels.challengeId,
      labels.attemptId,
    ].every((value) => uuidPattern.test(value))) {
    return null;
  }
  return {
    instanceId: labels.runnerInstanceId,
    platformInstanceId: labels.platformInstanceId,
    creationRequestId: labels.creationRequestId,
    ownerUserId: labels.ownerUserId,
    challengeId: labels.challengeId,
    attemptId: labels.attemptId,
    generation,
  };
}

function pendingOperation(
  state: RunnerStoreState,
  instanceId: string,
  operation: RunnerOperationRecord['operation'],
): RunnerOperationRecord | undefined {
  return Object.values(state.operations).find((record) => (
    record.instanceId === instanceId
    && record.operation === operation
    && ['PENDING', 'UNKNOWN'].includes(record.status)
  ));
}

async function withTimeout<T>(
  timeoutMs: number,
  timeoutError: RunnerServiceError,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(timeoutError);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function isUnknownOutcome(error: unknown): boolean {
  if (error instanceof RunnerServiceError) {
    return error.outcomeUnknown || error.code === 'OPERATION_UNKNOWN';
  }
  return true;
}

export class RunnerRuntimeService {
  private readonly inFlight = new Map<string, {
    requestHash: string;
    task: Promise<RunnerInstanceSnapshot>;
  }>();
  private readonly instanceLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly store: RunnerStore,
    private readonly definitions: ReadonlyMap<string, ApprovedChallengeDefinition>,
    private readonly executor: RunnerRuntimeExecutor,
    private readonly executionEnabled: boolean,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get runtimeExecutionEnabled(): boolean {
    return this.executionEnabled;
  }

  async createInstance(input: {
    platformInstanceId: string;
    creationRequestId: string;
    challengeId: string;
    attemptId: string;
    expiresAt: string;
  }, context: RunnerOperationContext): Promise<RunnerInstanceSnapshot> {
    validateContext(context);
    if (!this.executionEnabled) {
      throw new RunnerServiceError('RUNTIME_DISABLED');
    }
    const definition = requireDefinition(this.definitions, input.challengeId);
    const now = this.now();
    const expiresAt = new Date(input.expiresAt);
    if (!uuidPattern.test(input.platformInstanceId)
      || !uuidPattern.test(input.creationRequestId)
      || !uuidPattern.test(input.attemptId)
      || !Number.isFinite(expiresAt.getTime())
      || expiresAt <= now
      || expiresAt.getTime() > now.getTime() + definition.maximumLifetimeSeconds * 1000) {
      throw new RunnerServiceError('CONFLICT');
    }

    return this.runIdempotently(context, 'CREATE', {
      ...input,
      actorUserId: context.actorUserId,
    }, async (existingOperation) => {
      let instance = existingOperation
        ? await this.getStoredInstance(existingOperation.instanceId, context.actorUserId)
        : await this.createIntent(input, context, expiresAt, now);
      if (existingOperation?.status === 'COMPLETED') {
        return snapshot(instance);
      }
      if (existingOperation?.status === 'FAILED') {
        throw new RunnerServiceError('OPERATION_FAILED');
      }

      return this.withInstanceLock(instance.instanceId, async () => {
        instance = await this.getStoredInstance(instance.instanceId, context.actorUserId);
        if (instance.resourceReference) {
          await this.completeOperation(context, 'CREATE', instance);
          return snapshot(instance);
        }
        try {
          const resource = await withTimeout(
            definition.startupTimeoutMs,
            new RunnerServiceError('OPERATION_UNKNOWN', true),
            (signal) => this.executor.create(definition, {
              instanceId: instance.instanceId,
              platformInstanceId: instance.platformInstanceId,
              creationRequestId: instance.creationRequestId,
              ownerUserId: instance.ownerUserId,
              challengeId: instance.challengeId,
              attemptId: instance.attemptId,
              generation: instance.generation,
            }, context.idempotencyKey, signal),
          );
          if (!resource.resourceReference || resource.resourceReference.length > 200) {
            throw new RunnerServiceError('OPERATION_UNKNOWN', true);
          }
          instance = await this.updateInstance(instance.instanceId, (current) => ({
            ...current,
            resourceReference: resource.resourceReference,
          }));
          await this.completeOperation(context, 'CREATE', instance);
          return snapshot(instance);
        } catch (error) {
          await this.failOperation(context, 'CREATE', instance.instanceId, error);
          if (!isUnknownOutcome(error)) {
            await this.markFailed(instance.instanceId, error);
          }
          throw error;
        }
      });
    });
  }

  async getInstanceStatus(
    instanceId: string,
    actorUserId: string,
  ): Promise<RunnerInstanceSnapshot> {
    if (!this.executionEnabled) {
      throw new RunnerServiceError('RUNTIME_DISABLED');
    }
    if (!uuidPattern.test(instanceId) || !uuidPattern.test(actorUserId)) {
      throw new RunnerServiceError('NOT_FOUND');
    }
    return this.withInstanceLock(instanceId, async () => {
      let instance = await this.getStoredInstance(instanceId, actorUserId);
      if (new Date(instance.expiresAt) <= this.now()
        && !['EXPIRED', 'DESTROYED'].includes(instance.status)) {
        instance = await this.updateInstance(instanceId, (current) => ({
          ...current,
          status: 'EXPIRED',
          ready: false,
        }));
      }
      if (instance.status === 'RUNNING') {
        if (!instance.resourceReference) {
          await this.markFailed(instanceId, new RunnerServiceError('OPERATION_UNKNOWN', true));
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
        const resourceReference = instance.resourceReference;
        const definition = requireDefinition(this.definitions, instance.challengeId);
        let health: { runtimeRunning: boolean; readiness: ReadinessEvidence | null };
        try {
          health = await withTimeout(
            definition.startupTimeoutMs,
            new RunnerServiceError('OPERATION_UNKNOWN', true),
            (signal) => this.executor.getStatus(
              definition,
              executorIdentity(instance),
              resourceReference,
              signal,
            ),
          );
          if (!health || typeof health !== 'object' || typeof health.runtimeRunning !== 'boolean') {
            throw new RunnerServiceError('OPERATION_UNKNOWN', true);
          }
        } catch {
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'FAILED',
            ready: false,
            failureCode: 'RUNNER_STATUS_UNKNOWN',
          }));
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
        if (!health.runtimeRunning
          || !hasCurrentReadiness(health.readiness, this.now(), definition.startupTimeoutMs)) {
          instance = await this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'FAILED',
            ready: false,
            failureCode: 'RUNTIME_UNHEALTHY',
          }));
        }
      }
      return snapshot(instance);
    });
  }

  async reconcile(orphanGracePeriodMs = 60_000): Promise<void> {
    if (!this.executionEnabled) {
      return;
    }
    if (!Number.isSafeInteger(orphanGracePeriodMs) || orphanGracePeriodMs < 0) {
      throw new Error('Runner orphan grace period must be a non-negative integer.');
    }
    const resources = await this.executor.listManagedResources();
    const initialState = await this.store.read();
    const knownInstanceIds = new Set(Object.keys(initialState.instances));

    for (const resource of resources) {
      const instanceId = resource.labels.runnerInstanceId;
      if (!instanceId) {
        await this.removeExpiredOrphan(resource, orphanGracePeriodMs);
        continue;
      }
      if (!knownInstanceIds.has(instanceId)) {
        await this.removeExpiredOrphan(resource, orphanGracePeriodMs);
      }
    }

    for (const instanceId of knownInstanceIds) {
      await this.withInstanceLock(instanceId, async () => {
        const latestState = await this.store.read();
        let instance = latestState.instances[instanceId];
        if (!instance) {
          return;
        }
        const currentResources = await this.executor.listManagedResources();
        const candidates = currentResources.filter(
          (resource) => resource.labels.runnerInstanceId === instanceId,
        );
        const resourceReferences = new Set(
          currentResources.map((resource) => resource.resourceReference),
        );
        if (instance.status === 'DESTROYED') {
          for (const resource of candidates) {
            if (!resourceLabelsMatch(resource, instance, resource.labels.generation ?? -1)) {
              runnerAuditRecord('runtime.orphan_cleanup_rejected', {
                instanceId,
                code: 'RESOURCE_IDENTITY_MISMATCH',
              });
              continue;
            }
            const identity = executorIdentityFromResource(resource);
            if (identity) {
              await this.executor.removeManagedResource(resource.resourceReference, identity);
            }
          }
          return;
        }
        const matchingIdentity = candidates.filter((resource) => (
          resourceLabelsMatch(resource, instance, resource.labels.generation ?? -1)
        ));
        if (candidates.length > matchingIdentity.length) {
          await this.markFailed(instanceId, new RunnerServiceError('OPERATION_FAILED'));
          for (const resource of matchingIdentity) {
            const identity = executorIdentityFromResource(resource);
            if (identity) {
              await this.executor.removeManagedResource(resource.resourceReference, identity);
            }
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            ready: false,
            resourceReference: null,
            failureCode: 'RESOURCE_LABEL_MISMATCH',
          }));
          runnerAuditRecord('runtime.reconciliation_failed', {
            instanceId,
            failureCode: 'RESOURCE_LABEL_MISMATCH',
          });
          return;
        }
        let resource = matchingIdentity.find(
          (candidate) => candidate.labels.generation === instance.generation,
        );
        const resetOperation = pendingOperation(latestState, instanceId, 'RESET');
        let resetGenerationRecovered = false;
        if (!resource && resetOperation) {
          const nextGeneration = matchingIdentity.find(
            (candidate) => candidate.labels.generation === instance.generation + 1,
          );
          const oldResourceStillExists = Boolean(instance.resourceReference
            && resourceReferences.has(instance.resourceReference));
          if (nextGeneration && !oldResourceStillExists) {
            instance = await this.updateInstance(instanceId, (current) => ({
              ...current,
              generation: current.generation + 1,
              resourceReference: nextGeneration.resourceReference,
              status: 'STARTING',
              ready: false,
              startedAt: null,
              stoppedAt: null,
            }));
            resource = nextGeneration;
            resetGenerationRecovered = true;
          }
        }

        const expired = new Date(instance.expiresAt) <= this.now()
          || instance.status === 'EXPIRED';
        if (expired) {
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'EXPIRED',
            ready: false,
          }));
          for (const managed of matchingIdentity) {
            const identity = executorIdentityFromResource(managed);
            if (identity) {
              await this.executor.removeManagedResource(managed.resourceReference, identity);
            }
          }
          const destroyed = await this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'DESTROYED',
            ready: false,
            stoppedAt: this.now().toISOString(),
            resourceReference: null,
          }));
          await this.completeReconciledOperation(destroyed, 'DESTROY');
          return;
        }

        if (resetOperation && !resetGenerationRecovered) {
          for (const managed of matchingIdentity) {
            const identity = executorIdentityFromResource(managed);
            if (identity) {
              await this.executor.removeManagedResource(managed.resourceReference, identity);
            }
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'FAILED',
            ready: false,
            stoppedAt: this.now().toISOString(),
            resourceReference: null,
            failureCode: 'RESET_RECONCILIATION_FAILED',
          }));
          await this.failReconciledOperation(instanceId, 'RESET', 'RESET_RECONCILIATION_FAILED');
          return;
        }

        for (const staleResource of matchingIdentity) {
          if (staleResource.labels.generation !== instance.generation) {
            const identity = executorIdentityFromResource(staleResource);
            if (identity) {
              await this.executor.removeManagedResource(staleResource.resourceReference, identity);
            }
          }
        }

        if (!resource) {
          const destroyOperation = pendingOperation(latestState, instanceId, 'DESTROY');
          const currentResourceMissing = !instance.resourceReference
            || !resourceReferences.has(instance.resourceReference);
          if (destroyOperation && currentResourceMissing) {
            const destroyed = await this.updateInstance(instanceId, (current) => ({
              ...current,
              status: 'DESTROYED',
              ready: false,
              stoppedAt: this.now().toISOString(),
              resourceReference: null,
            }));
            await this.completeReconciledOperation(destroyed, 'DESTROY');
          } else if (instance.status === 'STOPPING'
            && currentResourceMissing
            && pendingOperation(latestState, instanceId, 'STOP')) {
            const stopped = await this.updateInstance(instanceId, (current) => ({
              ...current,
              status: 'STOPPED',
              ready: false,
              stoppedAt: this.now().toISOString(),
              resourceReference: null,
            }));
            await this.completeReconciledOperation(stopped, 'STOP');
          } else if (instance.resourceReference
            && !resourceReferences.has(instance.resourceReference)) {
            await this.updateInstance(instanceId, (current) => ({
              ...current,
              status: 'FAILED',
              ready: false,
              failureCode: 'CONTAINER_MISSING',
              resourceReference: null,
            }));
          }
          for (const staleResource of matchingIdentity) {
            if (staleResource.labels.generation !== instance.generation) {
              await this.removeExpiredOrphan(staleResource, orphanGracePeriodMs);
            }
          }
          return;
        }

        if (instance.resourceReference && instance.resourceReference !== resource.resourceReference) {
          await this.markFailed(instanceId, new RunnerServiceError('OPERATION_FAILED'));
          for (const managed of matchingIdentity) {
            const identity = executorIdentityFromResource(managed);
            if (identity) {
              await this.executor.removeManagedResource(managed.resourceReference, identity);
            }
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            ready: false,
            resourceReference: null,
            failureCode: 'DUPLICATE_RUNTIME_RESOURCE',
          }));
          return;
        }
        if (!instance.resourceReference) {
          instance = await this.updateInstance(instanceId, (current) => ({
            ...current,
            resourceReference: resource.resourceReference,
          }));
        }

        if (instance.status === 'FAILED') {
          const identity = executorIdentityFromResource(resource);
          if (identity) {
            await this.executor.removeManagedResource(resource.resourceReference, identity);
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            ready: false,
            resourceReference: null,
          }));
          return;
        }

        const destroyOperation = pendingOperation(latestState, instanceId, 'DESTROY');
        if (instance.status === 'STOPPING') {
          if (destroyOperation) {
            const identity = executorIdentityFromResource(resource);
            if (identity) {
              await this.executor.removeManagedResource(resource.resourceReference, identity);
            }
            const destroyed = await this.updateInstance(instanceId, (current) => ({
              ...current,
              status: 'DESTROYED',
              ready: false,
              stoppedAt: this.now().toISOString(),
              resourceReference: null,
            }));
            await this.completeReconciledOperation(destroyed, 'DESTROY');
          } else if (!resource.running) {
            const stopped = await this.updateInstance(instanceId, (current) => ({
              ...current,
              status: 'STOPPED',
              ready: false,
              stoppedAt: this.now().toISOString(),
            }));
            await this.completeReconciledOperation(stopped, 'STOP');
          }
          return;
        }

        if (instance.status === 'RUNNING' || instance.status === 'STARTING') {
          const operation = pendingOperation(latestState, instanceId, 'START')
            ?? pendingOperation(latestState, instanceId, 'RESET');
          if (resource.running && (operation || instance.status === 'RUNNING')) {
            const definition = this.definitions.get(instance.challengeId);
            if (!definition || !definition.enabled) {
              await this.markFailed(instanceId, new RunnerServiceError('DEFINITION_UNAVAILABLE'));
              const identity = executorIdentityFromResource(resource);
              if (identity) {
                await this.executor.removeManagedResource(resource.resourceReference, identity);
              }
              return;
            }
            const health = await this.executor.getStatus(
              definition,
              executorIdentity(instance),
              resource.resourceReference,
              new AbortController().signal,
            );
            const readiness = health.readiness;
            if (health.runtimeRunning
              && hasCurrentReadiness(readiness, this.now(), definition.startupTimeoutMs)) {
              const running = await this.updateInstance(instanceId, (current) => ({
                ...current,
                status: 'RUNNING',
                ready: true,
                startedAt: readiness.checkedAt.toISOString(),
                failureCode: null,
              }));
              if (operation) {
                await this.completeReconciledOperation(running, operation.operation);
              }
              return;
            }
            const operationAge = operation
              ? this.now().getTime() - new Date(operation.updatedAt).getTime()
              : Number.POSITIVE_INFINITY;
            if (operation
              && operationAge <= definition.startupTimeoutMs
              && instance.status === 'STARTING') {
              return;
            }
          }
          await this.markFailed(instanceId, new RunnerServiceError('OPERATION_FAILED'));
          const identity = executorIdentityFromResource(resource);
          if (identity) {
            await this.executor.removeManagedResource(resource.resourceReference, identity);
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            ready: false,
            resourceReference: null,
            failureCode: 'RUNTIME_RECONCILIATION_FAILED',
          }));
          return;
        }

        if (resource.running) {
          await this.markFailed(instanceId, new RunnerServiceError('OPERATION_FAILED'));
          const identity = executorIdentityFromResource(resource);
          if (identity) {
            await this.executor.removeManagedResource(resource.resourceReference, identity);
          }
          await this.updateInstance(instanceId, (current) => ({
            ...current,
            ready: false,
            resourceReference: null,
            failureCode: 'UNEXPECTED_CONTAINER_START',
          }));
          return;
        }
        if (instance.status === 'CREATED') {
          await this.completeReconciledOperation(instance, 'CREATE');
        }
      });
    }
  }

  private async removeExpiredOrphan(
    resource: ManagedRunnerResource,
    orphanGracePeriodMs: number,
  ): Promise<void> {
    const identity = executorIdentityFromResource(resource);
    if (!identity) {
      runnerAuditRecord('runtime.orphan_cleanup_rejected', {
        code: 'ORPHAN_LABELS_INVALID',
      });
      return;
    }
    const ageMs = this.now().getTime() - resource.createdAt.getTime();
    if (!Number.isFinite(ageMs) || ageMs < orphanGracePeriodMs) {
      return;
    }
    await this.executor.removeManagedResource(resource.resourceReference, identity);
    runnerAuditRecord('runtime.orphan_removed', {
      code: 'ORPHAN_CONTAINER_REMOVED',
      ageMs: Math.floor(ageMs),
    });
  }

  private async completeReconciledOperation(
    instance: RunnerInstanceRecord,
    operation: RunnerOperationRecord['operation'],
  ): Promise<void> {
    const completedCount = await this.store.update((state) => {
      let completed = 0;
      for (const record of Object.values(state.operations)) {
        if (record.instanceId === instance.instanceId
          && record.operation === operation
          && ['PENDING', 'UNKNOWN'].includes(record.status)) {
          record.status = 'COMPLETED';
          record.failureCode = null;
          record.resultSnapshot = storedResult(instance);
          record.updatedAt = this.now().toISOString();
          completed += 1;
        }
      }
      return completed;
    });
    if (completedCount > 0) {
      runnerAuditRecord('runtime.reconciliation_recovered', {
        instanceId: instance.instanceId,
        operation,
        recoveredOperations: completedCount,
        status: instance.status,
      });
    }
  }

  private async failReconciledOperation(
    instanceId: string,
    operation: RunnerOperationRecord['operation'],
    failureCode: string,
  ): Promise<void> {
    await this.store.update((state) => {
      for (const record of Object.values(state.operations)) {
        if (record.instanceId === instanceId
          && record.operation === operation
          && ['PENDING', 'UNKNOWN'].includes(record.status)) {
          record.status = 'FAILED';
          record.failureCode = failureCode;
          record.updatedAt = this.now().toISOString();
        }
      }
    });
    runnerAuditRecord('runtime.reconciliation_failed', {
      instanceId,
      operation,
      failureCode,
    });
  }

  async startInstance(
    instanceId: string,
    context: RunnerOperationContext,
  ): Promise<RunnerInstanceSnapshot> {
    return this.operate(instanceId, context, 'START', async (instance, definition) => {
      if (new Date(instance.expiresAt) <= this.now()) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      if (instance.status === 'RUNNING' && instance.ready) {
        return instance;
      }
      if (!['CREATED', 'STOPPED', 'STARTING'].includes(instance.status)) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      if (new Date(instance.expiresAt) <= this.now() || !instance.resourceReference) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      const resourceReference = instance.resourceReference;
      const startingAt = this.now();
      await this.updateInstance(instanceId, (current) => ({
        ...current,
        status: 'STARTING',
        ready: false,
        failureCode: null,
      }));
      const evidence = await withTimeout(
        definition.startupTimeoutMs,
        new RunnerServiceError('OPERATION_FAILED'),
        (signal) => this.executor.start(
          definition,
          executorIdentity(instance),
          resourceReference,
          context.idempotencyKey,
          signal,
        ),
      );
      assertReadiness(evidence, startingAt, definition.startupTimeoutMs, this.now());
      return this.updateInstance(instanceId, (current) => ({
        ...current,
        status: 'RUNNING',
        ready: true,
        startedAt: evidence.checkedAt.toISOString(),
        failureCode: null,
      }));
    });
  }

  async stopInstance(
    instanceId: string,
    context: RunnerOperationContext,
  ): Promise<RunnerInstanceSnapshot> {
    return this.operate(instanceId, context, 'STOP', async (instance, definition) => {
      const expired = instance.status === 'EXPIRED'
        || new Date(instance.expiresAt) <= this.now();
      if (instance.status === 'STOPPED') {
        return expired
          ? this.updateInstance(instanceId, (current) => ({
            ...current,
            status: 'EXPIRED',
            ready: false,
          }))
          : instance;
      }
      if (!['STARTING', 'RUNNING', 'STOPPING', 'EXPIRED'].includes(instance.status)
        || !instance.resourceReference) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      const resourceReference = instance.resourceReference;
      if (expired) {
        await this.updateInstance(instanceId, (current) => ({
          ...current,
          status: 'EXPIRED',
          ready: false,
        }));
      } else {
        await this.updateInstance(instanceId, (current) => ({
          ...current,
          status: 'STOPPING',
          ready: false,
        }));
      }
      const result = await withTimeout(
        30_000,
        new RunnerServiceError('OPERATION_UNKNOWN', true),
        (signal) => this.executor.stop(
          definition,
          executorIdentity(instance),
          resourceReference,
          context.idempotencyKey,
          signal,
        ),
      );
      if (!result.stopped) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      return this.updateInstance(instanceId, (current) => ({
        ...current,
        status: expired || new Date(current.expiresAt) <= this.now() ? 'EXPIRED' : 'STOPPED',
        ready: false,
        stoppedAt: this.now().toISOString(),
      }));
    });
  }

  async resetInstance(
    instanceId: string,
    context: RunnerOperationContext,
  ): Promise<RunnerInstanceSnapshot> {
    return this.operate(instanceId, context, 'RESET', async (instance, definition) => {
      if (!['RUNNING', 'STOPPED', 'STOPPING', 'STARTING'].includes(instance.status)
        || !instance.resourceReference
        || new Date(instance.expiresAt) <= this.now()) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      const resourceReference = instance.resourceReference;
      await this.updateInstance(instanceId, (current) => ({
        ...current,
        status: 'STOPPING',
        ready: false,
      }));
      const startingAt = this.now();
      const result = await withTimeout(
        definition.startupTimeoutMs,
        new RunnerServiceError('OPERATION_UNKNOWN', true),
        (signal) => this.executor.reset(
          definition,
          executorIdentity(instance),
          resourceReference,
          context.idempotencyKey,
          signal,
        ),
      );
      if (!result || typeof result !== 'object' || result.previousResourceRemoved !== true) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      let resetInstance = await this.updateInstance(instanceId, (current) => ({
        ...current,
        generation: current.generation + 1,
        resourceReference: typeof result.resourceReference === 'string'
          && result.resourceReference.length > 0
          && result.resourceReference.length <= 200
          ? result.resourceReference
          : null,
        status: 'STARTING',
        ready: false,
        startedAt: null,
        stoppedAt: null,
        failureCode: null,
      }));
      if (!resetInstance.resourceReference) {
        await this.updateInstance(instanceId, (current) => ({
          ...current,
          status: 'STOPPING',
          failureCode: 'RESET_RESOURCE_REFERENCE_INVALID',
        }));
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      assertReadiness(result.readiness, startingAt, definition.startupTimeoutMs, this.now());
      resetInstance = await this.updateInstance(instanceId, (current) => ({
        ...current,
        status: 'RUNNING',
        ready: true,
        startedAt: result.readiness.checkedAt.toISOString(),
      }));
      return resetInstance;
    });
  }

  async destroyInstance(
    instanceId: string,
    context: RunnerOperationContext,
  ): Promise<RunnerInstanceSnapshot> {
    return this.operate(instanceId, context, 'DESTROY', async (instance, definition) => {
      if (instance.status === 'DESTROYED') {
        return instance;
      }
      if (!instance.resourceReference) {
        throw new RunnerServiceError('INVALID_STATE');
      }
      const resourceReference = instance.resourceReference;
      const expired = instance.status === 'EXPIRED'
        || new Date(instance.expiresAt) <= this.now();
      await this.updateInstance(instanceId, (current) => ({
        ...current,
        status: expired ? 'EXPIRED' : 'STOPPING',
        ready: false,
      }));
      const result = await withTimeout(
        30_000,
        new RunnerServiceError('OPERATION_UNKNOWN', true),
        (signal) => this.executor.destroy(
          definition,
          executorIdentity(instance),
          resourceReference,
          context.idempotencyKey,
          signal,
        ),
      );
      if (!result.removed) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      return this.updateInstance(instanceId, (current) => ({
        ...current,
        status: 'DESTROYED',
        ready: false,
        stoppedAt: this.now().toISOString(),
        resourceReference: null,
      }));
    });
  }

  private async operate(
    instanceId: string,
    context: RunnerOperationContext,
    operation: 'START' | 'STOP' | 'RESET' | 'DESTROY',
    action: (
      instance: RunnerInstanceRecord,
      definition: ApprovedChallengeDefinition,
    ) => Promise<RunnerInstanceRecord>,
  ): Promise<RunnerInstanceSnapshot> {
    validateContext(context);
    if (!this.executionEnabled) {
      throw new RunnerServiceError('RUNTIME_DISABLED');
    }
    await this.getStoredInstance(instanceId, context.actorUserId);
    return this.runIdempotently(context, operation, { instanceId, actorUserId: context.actorUserId }, async (existingOperation) => {
      if (existingOperation?.status === 'COMPLETED') {
        return snapshot(await this.getStoredInstance(instanceId, context.actorUserId));
      }
      if (existingOperation?.status === 'FAILED') {
        throw new RunnerServiceError('OPERATION_FAILED');
      }
      return this.withInstanceLock(instanceId, async () => {
        const instance = await this.getStoredInstance(instanceId, context.actorUserId);
        const definition = requireDefinition(this.definitions, instance.challengeId);
        await this.writeOperationIntent(context, operation, instanceId, {
          instanceId,
          actorUserId: context.actorUserId,
        });
        try {
          const result = await action(instance, definition);
          await this.completeOperation(context, operation, result);
          return snapshot(result);
        } catch (error) {
          await this.failOperation(context, operation, instanceId, error);
          if (!isUnknownOutcome(error)
            && error instanceof RunnerServiceError
            && error.code !== 'INVALID_STATE'
            && error.code !== 'CONFLICT') {
            await this.markFailed(instanceId, error);
          }
          throw error;
        }
      });
    });
  }

  private async runIdempotently(
    context: RunnerOperationContext,
    operation: RunnerOperationRecord['operation'],
    body: unknown,
    action: (existingOperation: RunnerOperationRecord | null) => Promise<RunnerInstanceSnapshot>,
  ): Promise<RunnerInstanceSnapshot> {
    const key = operationKey(context.actorUserId, context.idempotencyKey);
    const hash = requestHash({ operation, body });
    const currentFlight = this.inFlight.get(key);
    if (currentFlight) {
      if (currentFlight.requestHash !== hash) {
        throw new RunnerServiceError('CONFLICT');
      }
      return currentFlight.task;
    }
    const task = (async () => {
      const state = await this.store.read();
      const previous = state.operations[key] ?? null;
      if (previous && (previous.operation !== operation || previous.requestHash !== hash)) {
        throw new RunnerServiceError('CONFLICT');
      }
      if (previous?.status === 'COMPLETED') {
        if (!previous.resultSnapshot) {
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
        return snapshotFromStoredResult(previous.resultSnapshot);
      }
      if (previous?.status === 'FAILED') {
        throw new RunnerServiceError('OPERATION_FAILED');
      }
      return action(previous);
    })();
    this.inFlight.set(key, { requestHash: hash, task });
    try {
      return await task;
    } finally {
      if (this.inFlight.get(key)?.task === task) {
        this.inFlight.delete(key);
      }
    }
  }

  private async withInstanceLock<T>(instanceId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.instanceLocks.get(instanceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.instanceLocks.set(instanceId, queued);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.instanceLocks.get(instanceId) === queued) {
        this.instanceLocks.delete(instanceId);
      }
    }
  }

  private async createIntent(
    input: {
      platformInstanceId: string;
      creationRequestId: string;
      challengeId: string;
      attemptId: string;
    },
    context: RunnerOperationContext,
    expiresAt: Date,
    now: Date,
  ): Promise<RunnerInstanceRecord> {
    const key = operationKey(context.actorUserId, context.idempotencyKey);
    const body = {
      ...input,
      expiresAt: expiresAt.toISOString(),
      actorUserId: context.actorUserId,
    };
    const hash = requestHash({ operation: 'CREATE', body });
    const instanceId = randomUUID();
    return this.store.update((state) => {
      const priorOperation = state.operations[key];
      if (priorOperation) {
        if (priorOperation.requestHash !== hash || priorOperation.operation !== 'CREATE') {
          throw new RunnerServiceError('CONFLICT');
        }
        const priorInstance = state.instances[priorOperation.instanceId];
        if (!priorInstance) {
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
        return priorInstance;
      }
      const priorInstance = Object.values(state.instances).find(
        (candidate) => candidate.creationRequestId === input.creationRequestId
          || candidate.platformInstanceId === input.platformInstanceId,
      );
      if (priorInstance) {
        throw new RunnerServiceError('CONFLICT');
      }
      const instance: RunnerInstanceRecord = {
        instanceId,
        platformInstanceId: input.platformInstanceId,
        creationRequestId: input.creationRequestId,
        ownerUserId: context.actorUserId,
        challengeId: input.challengeId,
        attemptId: input.attemptId,
        status: 'CREATED',
        createdAt: now.toISOString(),
        startedAt: null,
        stoppedAt: null,
        expiresAt: expiresAt.toISOString(),
        generation: 0,
        ready: false,
        failureCode: null,
        resourceReference: null,
      };
      state.instances[instanceId] = instance;
      state.operations[key] = {
        idempotencyKey: context.idempotencyKey,
        requestHash: hash,
        operation: 'CREATE',
        instanceId,
        actorUserId: context.actorUserId,
        requestId: context.requestId,
        status: 'PENDING',
        failureCode: null,
        resultSnapshot: null,
        updatedAt: now.toISOString(),
      };
      return instance;
    });
  }

  private async writeOperationIntent(
    context: RunnerOperationContext,
    operation: RunnerOperationRecord['operation'],
    instanceId: string,
    body: unknown,
  ): Promise<void> {
    const key = operationKey(context.actorUserId, context.idempotencyKey);
    const hash = requestHash({ operation, body });
    await this.store.update((state) => {
      const previous = state.operations[key];
      if (previous) {
        if (previous.operation !== operation || previous.requestHash !== hash) {
          throw new RunnerServiceError('CONFLICT');
        }
        previous.requestId = context.requestId;
        if (previous.status === 'UNKNOWN' || previous.status === 'PENDING') {
          previous.status = 'PENDING';
        }
        previous.updatedAt = this.now().toISOString();
        return;
      }
      const competingOperation = Object.entries(state.operations).find(([operationId, record]) => (
        operationId !== key
        && record.instanceId === instanceId
        && ['PENDING', 'UNKNOWN'].includes(record.status)
      ));
      if (competingOperation) {
        throw new RunnerServiceError('CONFLICT');
      }
      state.operations[key] = {
        idempotencyKey: context.idempotencyKey,
        requestHash: hash,
        operation,
        instanceId,
        actorUserId: context.actorUserId,
        requestId: context.requestId,
        status: 'PENDING',
        failureCode: null,
        resultSnapshot: null,
        updatedAt: this.now().toISOString(),
      };
    });
  }

  private async completeOperation(
    context: RunnerOperationContext,
    operation: RunnerOperationRecord['operation'],
    instance: RunnerInstanceRecord,
  ): Promise<void> {
    const key = operationKey(context.actorUserId, context.idempotencyKey);
    await this.store.update((state) => {
      const record = state.operations[key];
      if (!record || record.operation !== operation || record.instanceId !== instance.instanceId) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      record.status = 'COMPLETED';
      record.failureCode = null;
      record.resultSnapshot = storedResult(instance);
      record.updatedAt = this.now().toISOString();
    });
  }

  private async failOperation(
    context: RunnerOperationContext,
    operation: RunnerOperationRecord['operation'],
    instanceId: string,
    error: unknown,
  ): Promise<void> {
    const unknown = isUnknownOutcome(error);
    const failureCode = error instanceof RunnerServiceError
      ? error.code
      : 'EXECUTOR_FAILURE';
    const key = operationKey(context.actorUserId, context.idempotencyKey);
    await this.store.update((state) => {
      const record = state.operations[key];
      if (record && record.operation === operation && record.instanceId === instanceId) {
        record.status = unknown ? 'UNKNOWN' : 'FAILED';
        record.failureCode = failureCodePattern.test(failureCode) ? failureCode : 'EXECUTOR_FAILURE';
        record.updatedAt = this.now().toISOString();
      }
    });
  }

  private async markFailed(instanceId: string, error: unknown): Promise<void> {
    const failureCode = error instanceof RunnerServiceError ? error.code : 'EXECUTOR_FAILURE';
    await this.updateInstance(instanceId, (current) => ({
      ...current,
      status: 'FAILED',
      ready: false,
      failureCode: failureCodePattern.test(failureCode) ? failureCode : 'EXECUTOR_FAILURE',
    }));
  }

  private async getStoredInstance(instanceId: string, actorUserId: string): Promise<RunnerInstanceRecord> {
    if (!uuidPattern.test(instanceId)) {
      throw new RunnerServiceError('NOT_FOUND');
    }
    const state = await this.store.read();
    const instance = state.instances[instanceId];
    if (!instance || instance.ownerUserId !== actorUserId) {
      throw new RunnerServiceError('NOT_FOUND');
    }
    return instance;
  }

  private async updateInstance(
    instanceId: string,
    change: (instance: RunnerInstanceRecord) => RunnerInstanceRecord,
  ): Promise<RunnerInstanceRecord> {
    const result = await this.store.update((state) => {
      const instance = state.instances[instanceId];
      if (!instance) {
        throw new RunnerServiceError('NOT_FOUND');
      }
      const updated = change(instance);
      state.instances[instanceId] = updated;
      return {
        previousStatus: instance.status,
        instance: updated,
      };
    });
    if (result.previousStatus !== result.instance.status) {
      runnerAuditRecord('runtime.state_transition', {
        instanceId,
        fromStatus: result.previousStatus,
        toStatus: result.instance.status,
        generation: result.instance.generation,
        failureCode: result.instance.failureCode,
      });
    }
    return result.instance;
  }
}
