import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { runnerAuditRecord } from './audit.js';
import type { RunnerServiceKey } from './service-auth.js';
import { verifyRunnerRequestSignature } from './service-auth.js';
import { RunnerRuntimeService, RunnerServiceError } from './runtime-service.js';
import type { RunnerStore } from './store.js';

const uuidSchema = z.string().uuid();
const runnerStatuses = [
  'CREATED',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'STOPPED',
  'EXPIRED',
  'FAILED',
  'DESTROYED',
] as const;
const createRequestSchema = z.object({
  creationRequestId: uuidSchema,
  platformInstanceId: uuidSchema,
  challengeId: uuidSchema,
  attemptId: uuidSchema,
  expiresAt: z.string().datetime(),
}).strict();
const snapshotSchema = z.object({
  instanceId: uuidSchema,
  challengeId: uuidSchema,
  status: z.enum(runnerStatuses),
  createdAt: z.date(),
  startedAt: z.date().nullable(),
  stoppedAt: z.date().nullable(),
  expiresAt: z.date(),
  generation: z.number().int().nonnegative(),
  ready: z.boolean(),
  failureCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
}).strict().superRefine((snapshot, context) => {
  if (snapshot.status === 'RUNNING' && (!snapshot.ready || !snapshot.startedAt)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ready'],
      message: 'A running runner snapshot requires readiness evidence.',
    });
  }
  if (snapshot.status === 'FAILED' && !snapshot.failureCode) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['failureCode'],
      message: 'A failed runner snapshot requires a safe failure code.',
    });
  }
});

export type RunnerHttpOptions = {
  serviceKey: RunnerServiceKey;
  runtime: RunnerRuntimeService;
  store: RunnerStore;
};

function header(request: Request, name: string): string {
  const value = request.get(name);
  return value ?? '';
}

function rawBody(request: Request): string | null {
  if (!Buffer.isBuffer(request.body)) {
    return null;
  }
  return request.body.length === 0 ? null : request.body.toString('utf8');
}

function auditOperationFailure(
  response: Response,
  operation: string,
  error: unknown,
  instanceId?: string,
): void {
  const failureCode = error instanceof RunnerServiceError ? error.code : 'INTERNAL_ERROR';
  runnerAuditRecord('runtime.operation_failed', {
    requestId: response.locals.requestId ?? 'unavailable',
    ...(instanceId ? { instanceId } : {}),
    operation,
    failureCode,
  });
}

function parseJsonBody(request: Request): unknown {
  const body = rawBody(request);
  if (body === null) {
    return undefined;
  }
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function respondError(response: Response, error: unknown): void {
  if (error instanceof RunnerServiceError) {
    runnerAuditRecord('runner.request_failed', {
      requestId: response.locals.requestId ?? 'unavailable',
      code: error.code,
    });
    const status = {
      NOT_FOUND: 404,
      CONFLICT: 409,
      INVALID_STATE: 409,
      RUNTIME_DISABLED: 503,
      DEFINITION_UNAVAILABLE: 404,
      EXECUTOR_UNAVAILABLE: 503,
      OPERATION_UNKNOWN: 503,
      OPERATION_FAILED: 503,
    }[error.code];
    response.status(status).json({ error: { code: error.code } });
    return;
  }
  runnerAuditRecord('runner.request_failed', {
    requestId: response.locals.requestId ?? 'unavailable',
    code: 'INTERNAL_ERROR',
  });
  response.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
}

function sendSnapshot(
  response: Response,
  value: unknown,
  statusCode = 200,
  operation = 'STATUS',
): void {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) {
    runnerAuditRecord('runtime.snapshot_rejected', {
      requestId: response.locals.requestId ?? 'unavailable',
      code: 'INVALID_INTERNAL_SNAPSHOT',
    });
    response.status(500).json({ error: { code: 'INVALID_INTERNAL_SNAPSHOT' } });
    return;
  }
  runnerAuditRecord('runtime.operation_completed', {
    requestId: response.locals.requestId ?? 'unavailable',
    operation,
    instanceId: parsed.data.instanceId,
    status: parsed.data.status,
    generation: parsed.data.generation,
    ready: parsed.data.ready,
  });
  response.status(statusCode).json({
    instanceId: parsed.data.instanceId,
    challengeId: parsed.data.challengeId,
    status: parsed.data.status,
    createdAt: parsed.data.createdAt.toISOString(),
    startedAt: parsed.data.startedAt?.toISOString() ?? null,
    stoppedAt: parsed.data.stoppedAt?.toISOString() ?? null,
    expiresAt: parsed.data.expiresAt.toISOString(),
    generation: parsed.data.generation,
    ready: parsed.data.ready,
    failureCode: parsed.data.failureCode,
  });
}

export function createRunnerHttpApp(options: RunnerHttpOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.raw({ type: 'application/json', limit: '64kb' }));
  app.get('/healthz', (_request, response) => response.status(200).json({ status: 'ok' }));
  app.get('/readyz', (_request, response) => response.status(200).json({
    status: 'ready',
    runtimeExecutionEnabled: options.runtime.runtimeExecutionEnabled,
  }));

  app.use('/v1', async (request, response, next) => {
    const requestId = header(request, 'X-Request-Id');
    const actorUserId = header(request, 'X-VF-Actor-Id');
    const idempotencyKey = request.method === 'GET' ? '' : header(request, 'Idempotency-Key');
    const path = request.originalUrl;
    const body = rawBody(request);
    const valid = verifyRunnerRequestSignature({
        method: request.method,
        path,
        requestId,
        actorUserId,
        idempotencyKey,
        body,
        keyId: header(request, 'X-VF-Key-Id'),
        timestamp: header(request, 'X-VF-Timestamp'),
        signature: header(request, 'X-VF-Signature'),
        key: options.serviceKey,
      });
    if (!valid) {
      runnerAuditRecord('runner.request_rejected', {
        requestId: uuidSchema.safeParse(requestId).success ? requestId : 'unavailable',
        method: request.method,
        reason: 'invalid_authentication',
      });
      response.status(401).json({ error: { code: 'UNAUTHORIZED' } });
      return;
    }

    try {
      await options.store.update((state) => {
        const now = Math.floor(Date.now() / 1000);
        for (const [acceptedId, timestamp] of Object.entries(state.acceptedRequestIds)) {
          if (now - timestamp > 120) {
            delete state.acceptedRequestIds[acceptedId];
          }
        }
        if (state.acceptedRequestIds[requestId] !== undefined) {
          throw new RunnerServiceError('CONFLICT');
        }
        state.acceptedRequestIds[requestId] = now;
      });
    } catch (error) {
      if (error instanceof RunnerServiceError) {
        runnerAuditRecord('runner.request_rejected', {
          requestId,
          method: request.method,
          reason: 'replayed_request',
        });
        response.status(409).json({ error: { code: 'REPLAYED_REQUEST' } });
        return;
      }
      next(error);
      return;
    }
    response.locals.runnerOperationContext = {
      actorUserId,
      requestId,
      idempotencyKey,
    };
    response.locals.requestId = requestId;
    response.setHeader('X-Request-Id', requestId);
    runnerAuditRecord('runner.request_authenticated', {
      requestId,
      method: request.method,
    });
    next();
  });

  app.post('/v1/instances', async (request, response) => {
    const parsed = createRequestSchema.safeParse(parseJsonBody(request));
    if (!parsed.success || !response.locals.runnerOperationContext) {
      runnerAuditRecord('runner.request_rejected', {
        requestId: response.locals.requestId ?? 'unavailable',
        reason: 'invalid_create_request',
      });
      response.status(400).json({ error: { code: 'INVALID_REQUEST' } });
      return;
    }
    runnerAuditRecord('runtime.operation_started', {
      requestId: response.locals.requestId,
      operation: 'CREATE',
    });
    try {
      const result = await options.runtime.createInstance(
        parsed.data,
        response.locals.runnerOperationContext,
      );
      sendSnapshot(response, result, 201, 'CREATE');
    } catch (error) {
      auditOperationFailure(response, 'CREATE', error);
      respondError(response, error);
    }
  });

  app.get('/v1/instances/:instanceId', async (request, response) => {
    const instanceId = uuidSchema.safeParse(request.params.instanceId);
    if (!instanceId.success) {
      runnerAuditRecord('runner.request_rejected', {
        requestId: response.locals.requestId ?? 'unavailable',
        reason: 'invalid_instance_id',
      });
      response.status(404).json({ error: { code: 'NOT_FOUND' } });
      return;
    }
    try {
      runnerAuditRecord('runtime.operation_started', {
        requestId: response.locals.requestId,
        instanceId: instanceId.data,
        operation: 'STATUS',
      });
      const result = await options.runtime.getInstanceStatus(
        instanceId.data,
        header(request, 'X-VF-Actor-Id'),
      );
      sendSnapshot(response, result, 200, 'STATUS');
    } catch (error) {
      auditOperationFailure(response, 'STATUS', error, instanceId.data);
      respondError(response, error);
    }
  });

  const operations = {
    start: options.runtime.startInstance.bind(options.runtime),
    stop: options.runtime.stopInstance.bind(options.runtime),
    reset: options.runtime.resetInstance.bind(options.runtime),
  } as const;
  for (const [action, invoke] of Object.entries(operations)) {
    app.post(`/v1/instances/:instanceId/${action}`, async (request, response) => {
      const instanceId = uuidSchema.safeParse(request.params.instanceId);
      const body = parseJsonBody(request);
      if (!instanceId.success
        || !response.locals.runnerOperationContext
        || !body
        || typeof body !== 'object'
        || Array.isArray(body)
        || Object.keys(body).length > 0) {
        runnerAuditRecord('runner.request_rejected', {
          requestId: response.locals.requestId ?? 'unavailable',
          reason: 'invalid_lifecycle_request',
          operation: action.toUpperCase(),
        });
        response.status(400).json({ error: { code: 'INVALID_REQUEST' } });
        return;
      }
      try {
        runnerAuditRecord('runtime.operation_started', {
          requestId: response.locals.requestId,
          instanceId: instanceId.data,
          operation: action.toUpperCase(),
        });
        const result = await invoke(
          instanceId.data,
          response.locals.runnerOperationContext,
        );
        sendSnapshot(response, result, 200, action.toUpperCase());
      } catch (error) {
        auditOperationFailure(response, action.toUpperCase(), error, instanceId.data);
        respondError(response, error);
      }
    });
  }

  app.delete('/v1/instances/:instanceId', async (request, response) => {
    const instanceId = uuidSchema.safeParse(request.params.instanceId);
    if (!instanceId.success
      || rawBody(request) !== null
      || !response.locals.runnerOperationContext) {
      runnerAuditRecord('runner.request_rejected', {
        requestId: response.locals.requestId ?? 'unavailable',
        reason: 'invalid_destroy_request',
      });
      response.status(400).json({ error: { code: 'INVALID_REQUEST' } });
      return;
    }
    try {
      runnerAuditRecord('runtime.operation_started', {
        requestId: response.locals.requestId,
        instanceId: instanceId.data,
        operation: 'DESTROY',
      });
      const result = await options.runtime.destroyInstance(
        instanceId.data,
        response.locals.runnerOperationContext,
      );
      sendSnapshot(response, result, 200, 'DESTROY');
    } catch (error) {
      auditOperationFailure(response, 'DESTROY', error, instanceId.data);
      respondError(response, error);
    }
  });

  app.use((_request, response) => {
    response.status(404).json({ error: { code: 'NOT_FOUND' } });
  });
  app.use((error: unknown, _request: Request, response: Response, _next: (error?: unknown) => void) => {
    if (typeof error === 'object'
      && error !== null
      && 'type' in error
      && error.type === 'entity.too.large') {
      response.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE' } });
      return;
    }
    runnerAuditRecord('runner.request_failed', {
      requestId: response.locals.requestId ?? 'unavailable',
      code: 'INTERNAL_ERROR',
    });
    response.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
  });
  return app;
}
