import { z } from 'zod';
import type { ChallengeInstanceState } from './challenge-lifecycle.js';

const uuidSchema = z.string().uuid();
const requestMetadataSchema = z.object({
  requestId: uuidSchema,
  idempotencyKey: uuidSchema,
  actorUserId: uuidSchema,
}).strict();

const createInstanceRequestSchema = requestMetadataSchema.extend({
  creationRequestId: uuidSchema,
  platformInstanceId: uuidSchema,
  challengeId: uuidSchema,
  attemptId: uuidSchema,
  expiresAt: z.string().datetime(),
}).strict();

const runnerSnapshotSchema = z.object({
  instanceId: uuidSchema,
  challengeId: uuidSchema,
  status: z.enum([
    'CREATED',
    'STARTING',
    'RUNNING',
    'STOPPING',
    'STOPPED',
    'EXPIRED',
    'FAILED',
    'DESTROYED',
  ]),
  createdAt: z.string().datetime(),
  startedAt: z.string().datetime().nullable(),
  stoppedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime(),
  generation: z.number().int().nonnegative(),
  ready: z.boolean(),
  failureCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
}).strict().superRefine((snapshot, context) => {
  if (snapshot.status === 'RUNNING' && !snapshot.ready) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ready'],
      message: 'A running instance must have passed readiness checks.',
    });
  }
  if (snapshot.status === 'RUNNING' && snapshot.startedAt === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['startedAt'],
      message: 'A running instance must include its startup timestamp.',
    });
  }
  if (snapshot.status === 'FAILED' && snapshot.failureCode === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['failureCode'],
      message: 'A failed instance must include a safe failure code.',
    });
  }
});

export type RuntimeOperationMetadata = z.infer<typeof requestMetadataSchema>;
export type CreateRunnerInstanceRequest = z.infer<typeof createInstanceRequestSchema>;
export type RunnerInstanceSnapshot = {
  instanceId: string;
  challengeId: string;
  status: ChallengeInstanceState;
  createdAt: Date;
  startedAt: Date | null;
  stoppedAt: Date | null;
  expiresAt: Date;
  generation: number;
  ready: boolean;
  failureCode: string | null;
};

export type RunnerAuthenticationContext = RuntimeOperationMetadata & {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body: string | null;
  signal: AbortSignal;
};

export type RunnerAuthenticationProvider = (
  context: RunnerAuthenticationContext,
) => Promise<Readonly<Record<string, string>>>;

export interface ChallengeRunnerClient {
  isConfigured(): boolean;
  createInstance(input: CreateRunnerInstanceRequest): Promise<RunnerInstanceSnapshot>;
  startInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot>;
  getInstanceStatus(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot>;
  stopInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot>;
  resetInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot>;
  destroyInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot>;
}

export type ChallengeRunnerErrorCode =
  | 'NOT_CONFIGURED'
  | 'AUTHENTICATION_FAILURE'
  | 'TIMEOUT'
  | 'NETWORK_FAILURE'
  | 'INVALID_RESPONSE'
  | 'REMOTE_REJECTED'
  | 'REMOTE_FAILURE';

export class ChallengeRunnerError extends Error {
  constructor(
    readonly code: ChallengeRunnerErrorCode,
    readonly outcomeUnknown: boolean,
  ) {
    super(code);
    this.name = 'ChallengeRunnerError';
  }
}

type FetchLike = typeof fetch;

export type HttpChallengeRunnerClientOptions = {
  baseUrl?: string;
  timeoutMs: number;
  authenticate?: RunnerAuthenticationProvider;
  fetchImpl?: FetchLike;
  allowInsecureLocalhost?: boolean;
};

const maximumResponseBytes = 64 * 1024;

async function readBoundedResponse(response: Response, outcomeUnknown: boolean): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    totalBytes += chunk.value.byteLength;
    if (totalBytes > maximumResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ChallengeRunnerError('INVALID_RESPONSE', outcomeUnknown);
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpChallengeRunnerClient implements ChallengeRunnerClient {
  private readonly baseUrl: URL | null;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: HttpChallengeRunnerClientOptions) {
    this.baseUrl = options.baseUrl ? new URL(options.baseUrl) : null;
    const secureOrigin = this.baseUrl?.protocol === 'https:';
    const allowedLocalOrigin = options.allowInsecureLocalhost === true
      && this.baseUrl?.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(this.baseUrl.hostname);
    if (this.baseUrl && (
      (!secureOrigin && !allowedLocalOrigin)
      || this.baseUrl.username
      || this.baseUrl.password
      || this.baseUrl.pathname !== '/'
      || this.baseUrl.search
      || this.baseUrl.hash
    )) {
      throw new Error('Challenge runner URL must be HTTPS, or loopback HTTP in development, without credentials or a path.');
    }
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 30_000) {
      throw new Error('Challenge runner timeout must be between 100 and 30000 milliseconds.');
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return this.baseUrl !== null && this.options.authenticate !== undefined;
  }

  async createInstance(input: CreateRunnerInstanceRequest): Promise<RunnerInstanceSnapshot> {
    const validated = createInstanceRequestSchema.parse(input);
    const body = JSON.stringify({
      creationRequestId: validated.creationRequestId,
      platformInstanceId: validated.platformInstanceId,
      challengeId: validated.challengeId,
      attemptId: validated.attemptId,
      expiresAt: validated.expiresAt,
    });
    return this.request('POST', '/v1/instances', body, validated);
  }

  startInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot> {
    return this.instanceAction('POST', instanceId, 'start', metadata);
  }

  getInstanceStatus(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot> {
    return this.instanceAction('GET', instanceId, '', metadata);
  }

  stopInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot> {
    return this.instanceAction('POST', instanceId, 'stop', metadata);
  }

  resetInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot> {
    return this.instanceAction('POST', instanceId, 'reset', metadata);
  }

  destroyInstance(instanceId: string, metadata: RuntimeOperationMetadata): Promise<RunnerInstanceSnapshot> {
    return this.instanceAction('DELETE', instanceId, '', metadata);
  }

  private instanceAction(
    method: 'GET' | 'POST' | 'DELETE',
    instanceId: string,
    action: string,
    metadata: RuntimeOperationMetadata,
  ): Promise<RunnerInstanceSnapshot> {
    const parsedId = uuidSchema.parse(instanceId);
    const parsedMetadata = requestMetadataSchema.parse(metadata);
    const path = `/v1/instances/${encodeURIComponent(parsedId)}${action ? `/${action}` : ''}`;
    return this.request(method, path, method === 'POST' ? '{}' : null, parsedMetadata);
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: string | null,
    metadata: RuntimeOperationMetadata,
  ): Promise<RunnerInstanceSnapshot> {
    if (!this.baseUrl || !this.options.authenticate) {
      throw new ChallengeRunnerError('NOT_CONFIGURED', false);
    }

    const url = new URL(path, this.baseUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      let authHeaders: Readonly<Record<string, string>>;
      try {
        const authenticationTimeout = new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(new ChallengeRunnerError('TIMEOUT', false)),
            { once: true },
          );
        });
        authHeaders = await Promise.race([
          this.options.authenticate({
            ...metadata,
            method,
            path,
            body,
            signal: controller.signal,
          }),
          authenticationTimeout,
        ]);
      } catch (error) {
        if (error instanceof ChallengeRunnerError) {
          throw error;
        }
        throw new ChallengeRunnerError('AUTHENTICATION_FAILURE', false);
      }
      let headers: Headers;
      try {
        headers = new Headers(authHeaders);
      } catch {
        throw new ChallengeRunnerError('AUTHENTICATION_FAILURE', false);
      }
      headers.set('Accept', 'application/json');
      headers.set('X-Request-Id', metadata.requestId);
      if (method !== 'GET') {
        headers.set('Idempotency-Key', metadata.idempotencyKey);
      }
      if (body !== null) {
        headers.set('Content-Type', 'application/json');
      }

      const response = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== null ? { body } : {}),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      const contentLength = Number(response.headers.get('content-length') ?? 0);
      if (contentLength > maximumResponseBytes) {
        await response.body?.cancel();
        throw new ChallengeRunnerError('INVALID_RESPONSE', method !== 'GET');
      }
      const responseText = await readBoundedResponse(response, method !== 'GET');

      if (!response.ok) {
        throw new ChallengeRunnerError(
          response.status >= 500 ? 'REMOTE_FAILURE' : 'REMOTE_REJECTED',
          response.status >= 500 && method !== 'GET',
        );
      }

      let payload: unknown;
      try {
        payload = JSON.parse(responseText);
      } catch {
        throw new ChallengeRunnerError('INVALID_RESPONSE', method !== 'GET');
      }
      const parsed = runnerSnapshotSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ChallengeRunnerError('INVALID_RESPONSE', method !== 'GET');
      }
      return {
        instanceId: parsed.data.instanceId,
        challengeId: parsed.data.challengeId,
        status: parsed.data.status,
        createdAt: new Date(parsed.data.createdAt),
        startedAt: parsed.data.startedAt ? new Date(parsed.data.startedAt) : null,
        stoppedAt: parsed.data.stoppedAt ? new Date(parsed.data.stoppedAt) : null,
        expiresAt: new Date(parsed.data.expiresAt),
        generation: parsed.data.generation,
        ready: parsed.data.ready,
        failureCode: parsed.data.failureCode,
      };
    } catch (error) {
      if (error instanceof ChallengeRunnerError) {
        throw error;
      }
      if (controller.signal.aborted) {
        throw new ChallengeRunnerError('TIMEOUT', method !== 'GET');
      }
      throw new ChallengeRunnerError('NETWORK_FAILURE', method !== 'GET');
    } finally {
      clearTimeout(timeout);
    }
  }
}
