import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

export type RunnerOperationStatus = 'PENDING' | 'UNKNOWN' | 'COMPLETED' | 'FAILED';

export type RunnerInstanceRecord = {
  instanceId: string;
  platformInstanceId: string;
  creationRequestId: string;
  ownerUserId: string;
  challengeId: string;
  attemptId: string;
  status: 'CREATED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'STOPPED' | 'EXPIRED' | 'FAILED' | 'DESTROYED';
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  expiresAt: string;
  generation: number;
  ready: boolean;
  failureCode: string | null;
  resourceReference: string | null;
};

export type RunnerOperationResult = {
  instanceId: string;
  challengeId: string;
  status: RunnerInstanceRecord['status'];
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  expiresAt: string;
  generation: number;
  ready: boolean;
  failureCode: string | null;
};

export type RunnerOperationRecord = {
  idempotencyKey: string;
  requestHash: string;
  operation: 'CREATE' | 'START' | 'STATUS' | 'STOP' | 'RESET' | 'DESTROY';
  instanceId: string;
  actorUserId: string;
  requestId: string;
  status: RunnerOperationStatus;
  failureCode: string | null;
  resultSnapshot: RunnerOperationResult | null;
  updatedAt: string;
};

export type RunnerStoreState = {
  schemaVersion: 1;
  instances: Record<string, RunnerInstanceRecord>;
  operations: Record<string, RunnerOperationRecord>;
  acceptedRequestIds: Record<string, number>;
};

export interface RunnerStore {
  read(): Promise<RunnerStoreState>;
  update<T>(change: (state: RunnerStoreState) => T): Promise<T>;
}

export function emptyRunnerStoreState(): RunnerStoreState {
  return {
    schemaVersion: 1,
    instances: {},
    operations: {},
    acceptedRequestIds: {},
  };
}

const runtimeStatusSchema = z.enum([
  'CREATED',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'STOPPED',
  'EXPIRED',
  'FAILED',
  'DESTROYED',
]);
const instanceRecordSchema = z.object({
  instanceId: z.string().uuid(),
  platformInstanceId: z.string().uuid(),
  creationRequestId: z.string().uuid(),
  ownerUserId: z.string().uuid(),
  challengeId: z.string().uuid(),
  attemptId: z.string().uuid(),
  status: runtimeStatusSchema,
  createdAt: z.string().datetime(),
  startedAt: z.string().datetime().nullable(),
  stoppedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime(),
  generation: z.number().int().nonnegative(),
  ready: z.boolean(),
  failureCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
  resourceReference: z.string().min(1).max(200).nullable(),
}).strict();
const operationRecordSchema = z.object({
  idempotencyKey: z.string().uuid(),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  operation: z.enum(['CREATE', 'START', 'STATUS', 'STOP', 'RESET', 'DESTROY']),
  instanceId: z.string().uuid(),
  actorUserId: z.string().uuid(),
  requestId: z.string().uuid(),
  status: z.enum(['PENDING', 'UNKNOWN', 'COMPLETED', 'FAILED']),
  failureCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
  resultSnapshot: z.object({
    instanceId: z.string().uuid(),
    challengeId: z.string().uuid(),
    status: runtimeStatusSchema,
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    stoppedAt: z.string().datetime().nullable(),
    expiresAt: z.string().datetime(),
    generation: z.number().int().nonnegative(),
    ready: z.boolean(),
    failureCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
  }).strict().nullable(),
  updatedAt: z.string().datetime(),
}).strict();
const runnerStoreStateSchema = z.object({
  schemaVersion: z.literal(1),
  instances: z.record(z.string(), instanceRecordSchema),
  operations: z.record(z.string(), operationRecordSchema),
  acceptedRequestIds: z.record(z.string(), z.number().int().nonnegative()),
}).strict();

export class MemoryRunnerStore implements RunnerStore {
  private state = emptyRunnerStoreState();
  private tail: Promise<void> = Promise.resolve();

  async read(): Promise<RunnerStoreState> {
    await this.tail;
    return structuredClone(this.state);
  }

  update<T>(change: (state: RunnerStoreState) => T): Promise<T> {
    const operation = this.tail.then(() => {
      const next = structuredClone(this.state);
      const result = change(next);
      this.state = next;
      return structuredClone(result);
    });
    this.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export class FileRunnerStore implements RunnerStore {
  private state: RunnerStoreState;
  private tail: Promise<void> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    initialState: RunnerStoreState,
  ) {
    this.state = initialState;
  }

  static async open(filePath: string): Promise<FileRunnerStore> {
    const absolutePath = resolve(filePath);
    await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
    let initialState = emptyRunnerStoreState();
    try {
      const serialized = await readFile(absolutePath, 'utf8');
      const decoded: unknown = JSON.parse(serialized);
      const parsed = runnerStoreStateSchema.safeParse(decoded);
      if (!parsed.success) {
        throw new Error('Runner state file has an unsupported structure.');
      }
      initialState = parsed.data;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
    const store = new FileRunnerStore(absolutePath, initialState);
    await store.persist(initialState);
    return store;
  }

  async read(): Promise<RunnerStoreState> {
    await this.tail;
    return structuredClone(this.state);
  }

  update<T>(change: (state: RunnerStoreState) => T): Promise<T> {
    const operation = this.tail.then(async () => {
      const next = structuredClone(this.state);
      const result = change(next);
      await this.persist(next);
      this.state = next;
      return structuredClone(result);
    });
    this.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async persist(state: RunnerStoreState): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, this.filePath);
  }
}
