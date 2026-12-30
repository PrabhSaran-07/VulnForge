import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ChallengeRunnerError } from '../lib/challenge-runner.js';
import {
  createChallengeRuntimeInstance,
  getOwnedChallengeRuntimeStatus,
  operateChallengeRuntimeInstance,
  RuntimeOperationFailedError,
  RuntimeUnavailableError,
} from '../lib/challenge-runtime.js';
import { RuntimeOperationStoreError } from '../lib/runtime-operations.js';

const router = Router();
const instanceIdSchema = z.string().uuid();
const createRequestSchema = z.object({
  challengeId: z.string().uuid(),
  attemptId: z.string().uuid(),
}).strict();
const idempotencyKeySchema = z.string().uuid();

router.use(requireAuth, requireRole(['STUDENT']));

function respondError(res: Response, error: unknown) {
  if (error instanceof RuntimeUnavailableError) {
    return res.status(503).json({
      error: 'Challenge runtime unavailable',
      message: 'Challenge runtime services are not available.',
    });
  }
  if (error instanceof RuntimeOperationStoreError) {
    const status = {
      INVALID: 400,
      NOT_FOUND: 404,
      CONFLICT: 409,
      INVALID_STATE: 409,
      TERMINAL: 409,
    }[error.code];
    return res.status(status).json({
      error: status === 404 ? 'Not found' : 'Challenge runtime request rejected',
      message: status === 404
        ? 'The requested runtime instance does not exist.'
        : 'The runtime operation could not be accepted.',
    });
  }
  if (error instanceof RuntimeOperationFailedError) {
    return res.status(503).json({
      error: 'Challenge runtime unavailable',
      message: 'The runtime operation could not be completed.',
    });
  }
  if (error instanceof ChallengeRunnerError) {
    return res.status(503).json({
      error: 'Challenge runtime unavailable',
      message: 'Runtime status could not be confirmed.',
    });
  }
  return res.status(500).json({
    error: 'Internal server error',
    message: 'Unable to complete the runtime request.',
  });
}

function getIdempotencyKey(req: Request): string | null {
  const parsed = idempotencyKeySchema.safeParse(req.get('Idempotency-Key'));
  return parsed.success ? parsed.data : null;
}

function hasNoRequestBody(body: unknown): boolean {
  return body === undefined
    || (typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0);
}

router.post('/instances', async (req, res) => {
  const parsed = createRequestSchema.safeParse(req.body);
  const idempotencyKey = getIdempotencyKey(req);
  if (!parsed.success || !idempotencyKey) {
    return res.status(400).json({
      error: 'Invalid request',
      message: 'Provide a challenge, active attempt, and valid Idempotency-Key.',
    });
  }

  try {
    const intent = await createChallengeRuntimeInstance({
      userId: req.user!.id,
      ...parsed.data,
      clientIdempotencyKey: idempotencyKey,
    });
    if (intent.instance.status === 'FAILED') {
      return respondError(res, new RuntimeOperationFailedError(
        intent.instance.failureCode ?? 'RUNTIME_FAILED',
      ));
    }
    return res.status(202).json({
      instanceId: intent.instance.id,
      status: intent.instance.status,
    });
  } catch (error) {
    return respondError(res, error);
  }
});

router.get('/instances/:instanceId/status', async (req, res) => {
  const instanceId = instanceIdSchema.safeParse(req.params.instanceId);
  if (!instanceId.success) {
    return res.status(404).json({
      error: 'Not found',
      message: 'The requested runtime instance does not exist.',
    });
  }
  try {
    const status = await getOwnedChallengeRuntimeStatus(instanceId.data, req.user!.id);
    return res.status(200).json(status);
  } catch (error) {
    return respondError(res, error);
  }
});

function operationHandler(operation: 'START' | 'STOP' | 'RESET' | 'DESTROY') {
  return async (req: Request, res: Response) => {
    const instanceId = instanceIdSchema.safeParse(req.params.instanceId);
    const idempotencyKey = getIdempotencyKey(req);
    if (!instanceId.success || !idempotencyKey || !hasNoRequestBody(req.body)) {
      return res.status(400).json({
        error: 'Invalid request',
        message: 'Provide a valid runtime instance ID and Idempotency-Key.',
      });
    }

    try {
      const intent = await operateChallengeRuntimeInstance({
        instanceId: instanceId.data,
        userId: req.user!.id,
        operation,
        clientIdempotencyKey: idempotencyKey,
      });
      if (intent.instance.status === 'FAILED') {
        return respondError(res, new RuntimeOperationFailedError(
          intent.instance.failureCode ?? 'RUNTIME_FAILED',
        ));
      }
      return res.status(202).json({
        instanceId: intent.instance.id,
        status: intent.instance.status,
      });
    } catch (error) {
      return respondError(res, error);
    }
  };
}

router.post('/instances/:instanceId/start', operationHandler('START'));
router.post('/instances/:instanceId/stop', operationHandler('STOP'));
router.post('/instances/:instanceId/reset', operationHandler('RESET'));
router.delete('/instances/:instanceId', operationHandler('DESTROY'));

export default router;
